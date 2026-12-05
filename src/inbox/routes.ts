import { Router, type Request } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { hasPermission, requireAuth, requirePermission } from '../auth/middleware.js';
import { activity, escapeRegex, isOwnLeadsOnly, objectIdPattern, ownFilter } from '../crm/shared.js';
import { metaConfigured } from '../meta/service.js';
import { MAX_REPLY_LENGTH, replyWindow, sendReply, syncConversations } from '../meta/messaging.js';
import { downloadMedia, MetaApiError } from '../meta/graph.js';
import { listWhatsAppTemplates, markWhatsAppRead, phoneFilter, sendWhatsAppTemplate, sendWhatsAppText, startWhatsAppChat, whatsappToken } from '../meta/whatsapp.js';
import { AppError } from '../middleware/error-handler.js';
import { INSTAGRAM_SOURCE, Lead, LEAD_PIPELINES, MESSENGER_SOURCE, WHATSAPP_SOURCE } from '../models/crm.js';
import { Conversation, InboxMessage, INBOX_PLATFORMS, ReplyTemplate, type InboxPlatform } from '../models/inbox.js';
import { MetaPage, WhatsAppNumber } from '../models/meta.js';
import { User } from '../models/user.js';

/* =====================================================================
   /api/v1/inbox: Messenger, Instagram and WhatsApp conversations for the team.
   Anyone who works on leads can use it; counsellors see the
   conversations assigned to them. Managers assign, edit templates
   and run a sync.
   ===================================================================== */

const MESSAGES_PER_PAGE = 60;

const listSchema = z.object({
  status: z.enum(['open', 'closed', 'all']).default('open'),
  platform: z.enum(INBOX_PLATFORMS).optional(),
  assigned: z.union([z.enum(['me', 'none']), z.string().regex(objectIdPattern)]).optional(),
  unread: z.enum(['true', 'false']).optional(),
  leadId: z.string().regex(objectIdPattern).optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(500).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(30),
});

const replySchema = z.object({ text: z.string().trim().min(1, 'Write a message first.').max(4096) });

/** Meta's WhatsApp phone number IDs (digits today; only ever used for an exact match). */
const phoneNumberIdPattern = /^[A-Za-z0-9_-]{1,40}$/;

export const templateChoiceSchema = z
  .object({
    name: z.string().trim().min(1).max(512),
    language: z.string().trim().min(2).max(15),
    params: z.record(z.string().max(60), z.string().max(1000)).default({}),
  })
  .strict();

export const startChatSchema = z
  .object({
    leadId: z.string().regex(objectIdPattern),
    phoneNumberId: z.string().trim().regex(phoneNumberIdPattern).optional(),
    template: templateChoiceSchema,
  })
  .strict();

const updateSchema = z
  .object({
    status: z.enum(['OPEN', 'CLOSED']).optional(),
    assignedTo: z.string().regex(objectIdPattern).nullable().optional(),
  })
  .strict()
  .refine((value) => value.status !== undefined || value.assignedTo !== undefined, 'Nothing to change.');

const linkSchema = z.union([
  z.object({ leadId: z.string().regex(objectIdPattern) }).strict(),
  z
    .object({
      create: z
        .object({
          firstName: z.string().trim().min(1, 'Enter a first name.').max(80),
          lastName: z.string().trim().max(80).default(''),
          phone: z.string().trim().max(40).optional(),
          email: z.union([z.string().trim().toLowerCase().email('Enter a valid email address.').max(200), z.literal('')]).optional().transform((value) => value || undefined),
          pipeline: z.enum(LEAD_PIPELINES).default('STUDENT'),
          interestedService: z.string().trim().max(120).optional(),
          destination: z.string().trim().max(120).optional(),
        })
        .strict(),
    })
    .strict(),
]);

export const templateSchema = z
  .object({
    title: z.string().trim().min(1, 'Give the template a name.').max(80),
    body: z.string().trim().min(1, 'Write the reply.').max(1000, 'Keep templates under 1,000 characters so they also fit Instagram.'),
  })
  .strict();

/** Counsellors see only the conversations assigned to them. */
function scope(request: Request): Record<string, unknown> {
  return isOwnLeadsOnly(request) ? { assignedTo: request.auth!.userId } : {};
}

async function findConversation(request: Request) {
  const id = String(request.params['id']);
  if (!Types.ObjectId.isValid(id)) throw new AppError('Conversation was not found.', 404);
  const conversation = await Conversation.findOne({ _id: id, ...scope(request) });
  if (!conversation) throw new AppError('Conversation was not found.', 404);
  return conversation;
}

const PEOPLE = 'firstName lastName role';
const LEAD_FIELDS = 'firstName lastName status pipeline phone email assignedTo source';

export function createInboxRouter(config: AppConfig): Router {
  const router = Router();
  router.use(requireAuth(config), requirePermission('lead.update'));

  /** Counts for the tabs and the sidebar badge. */
  router.get('/summary', async (request, response, next) => {
    try {
      const mine = scope(request);
      const me = request.auth!.userId;
      const [open, unread, assignedToMe, unassigned, inboxPages, numbers] = await Promise.all([
        Conversation.countDocuments({ ...mine, status: 'OPEN' }),
        Conversation.countDocuments({ ...mine, unreadCount: { $gt: 0 } }),
        Conversation.countDocuments({ status: 'OPEN', assignedTo: me }),
        isOwnLeadsOnly(request) ? Promise.resolve(0) : Conversation.countDocuments({ status: 'OPEN', assignedTo: null }),
        MetaPage.find({ inbox: true }).select('pageId name instagram').lean(),
        WhatsAppNumber.find({ inbox: true }).select('phoneNumberId displayPhoneNumber verifiedName').lean(),
      ]);
      response.json({
        open,
        unread,
        mine: assignedToMe,
        unassigned,
        configured: metaConfigured(config),
        channels: inboxPages.map((page) => ({ pageId: page.pageId, name: page.name, instagram: page.instagram?.username ?? null })),
        whatsapp: numbers.map((number) => ({ phoneNumberId: number.phoneNumberId, displayPhoneNumber: number.displayPhoneNumber, verifiedName: number.verifiedName })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/conversations', async (request, response, next) => {
    try {
      const query = listSchema.parse(request.query);
      const and: Record<string, unknown>[] = [scope(request)];
      if (query.status !== 'all') and.push({ status: query.status === 'open' ? 'OPEN' : 'CLOSED' });
      if (query.platform) and.push({ platform: query.platform });
      if (query.assigned === 'me') and.push({ assignedTo: request.auth!.userId });
      else if (query.assigned === 'none') and.push({ assignedTo: null });
      else if (query.assigned) and.push({ assignedTo: query.assigned });
      if (query.unread === 'true') and.push({ unreadCount: { $gt: 0 } });
      if (query.leadId) and.push({ leadId: query.leadId });
      if (query.search) {
        const pattern = new RegExp(escapeRegex(query.search), 'i');
        const or: Record<string, unknown>[] = [{ 'contact.name': pattern }, { 'contact.username': pattern }, { lastMessageText: pattern }];
        // A phone number, however it is typed: matches WhatsApp chats by their number.
        const digits = query.search.replace(/\D/g, '').replace(/^0+/, '');
        if (digits.length >= 6) or.push({ participantId: new RegExp(`${escapeRegex(digits)}$`) });
        and.push({ $or: or });
      }
      const filter = { $and: and };
      const [data, total] = await Promise.all([
        Conversation.find(filter)
          .sort({ lastMessageAt: -1, _id: -1 })
          .skip((query.page - 1) * query.pageSize)
          .limit(query.pageSize)
          .populate('assignedTo', PEOPLE)
          .populate('leadId', LEAD_FIELDS)
          .lean(),
        Conversation.countDocuments(filter),
      ]);
      response.json({ data, pagination: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) } });
    } catch (error) {
      next(error);
    }
  });

  /** One conversation with its latest messages (pass ?before= for older ones). */
  router.get('/conversations/:id', async (request, response, next) => {
    try {
      const conversation = await findConversation(request);
      const before = typeof request.query['before'] === 'string' ? new Date(request.query['before']) : null;
      const messageFilter = { conversationId: conversation._id, ...(before && !Number.isNaN(before.getTime()) ? { sentAt: { $lt: before } } : {}) };
      const newest = await InboxMessage.find(messageFilter).sort({ sentAt: -1, _id: -1 }).limit(MESSAGES_PER_PAGE + 1).populate('sentBy', 'firstName lastName').lean();
      await conversation.populate([
        { path: 'assignedTo', select: PEOPLE },
        { path: 'leadId', select: LEAD_FIELDS, populate: { path: 'assignedTo', select: 'firstName lastName' } },
      ]);
      const platform = conversation.platform as InboxPlatform;
      // WhatsApp chats not linked yet: leads with the same phone number, to link in one click.
      const match = platform === 'WHATSAPP' && !conversation.leadId ? phoneFilter(conversation.participantId) : null;
      const suggestedLeads = match ? await Lead.find({ $and: [match, ownFilter(request)] }).sort({ updatedAt: -1 }).limit(3).select('firstName lastName status pipeline phone').lean() : [];
      response.json({
        conversation,
        messages: newest.slice(0, MESSAGES_PER_PAGE).reverse(),
        hasMore: newest.length > MESSAGES_PER_PAGE,
        window: replyWindow(conversation.lastInboundAt, Date.now(), platform),
        maxLength: MAX_REPLY_LENGTH[platform],
        canAssign: hasPermission(request.auth!.role, 'lead.assign'),
        suggestedLeads,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/conversations/:id/messages', async (request, response, next) => {
    try {
      const { text } = replySchema.parse(request.body);
      const conversation = await findConversation(request);
      const platform = conversation.platform as InboxPlatform;
      const message = platform === 'WHATSAPP' ? await sendWhatsAppText(config, conversation._id, text, request.auth!.userId) : await sendReply(config, conversation._id, text, request.auth!.userId);
      const updated = await Conversation.findById(conversation._id).populate('assignedTo', PEOPLE).lean();
      response.status(201).json({ message, conversation: updated, window: replyWindow(updated?.lastInboundAt, Date.now(), platform) });
    } catch (error) {
      next(error instanceof MetaApiError ? new AppError(`Meta: ${error.message}`, 400) : error);
    }
  });

  /** WhatsApp: sends an approved template (the only option after 24 hours). */
  router.post('/conversations/:id/template', async (request, response, next) => {
    try {
      const choice = templateChoiceSchema.parse(request.body);
      const conversation = await findConversation(request);
      if (conversation.platform !== 'WHATSAPP') throw new AppError('Templates are only for WhatsApp chats.', 400);
      const message = await sendWhatsAppTemplate(config, conversation._id, choice, request.auth!.userId);
      const updated = await Conversation.findById(conversation._id).populate('assignedTo', PEOPLE).lean();
      response.status(201).json({ message, conversation: updated, window: replyWindow(updated?.lastInboundAt, Date.now(), 'WHATSAPP') });
    } catch (error) {
      next(error instanceof MetaApiError ? new AppError(`Meta: ${error.message}`, 400) : error);
    }
  });

  router.post('/conversations/:id/read', async (request, response, next) => {
    try {
      const conversation = await findConversation(request);
      if (conversation.unreadCount) {
        await Conversation.updateOne({ _id: conversation._id }, { unreadCount: 0 });
        // Blue ticks on the person's phone; not worth failing over.
        if (conversation.platform === 'WHATSAPP') await markWhatsAppRead(config, conversation._id).catch(() => undefined);
      }
      response.json({ unreadCount: 0 });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/conversations/:id', async (request, response, next) => {
    try {
      const input = updateSchema.parse(request.body);
      const conversation = await findConversation(request);
      const set: Record<string, unknown> = {};
      const unset: Record<string, 1> = {};
      if (input.status) {
        set['status'] = input.status;
        if (input.status === 'CLOSED') Object.assign(set, { closedAt: new Date(), closedBy: request.auth!.userId, unreadCount: 0 });
        else Object.assign(unset, { closedAt: 1, closedBy: 1 });
      }
      if (input.assignedTo !== undefined) {
        if (!hasPermission(request.auth!.role, 'lead.assign')) throw new AppError('Only managers can reassign conversations.', 403);
        if (input.assignedTo) {
          const person = await User.exists({ _id: input.assignedTo, isActive: true, role: { $ne: 'CUSTOMER' } });
          if (!person) throw new AppError('Choose an active staff member.', 400);
          set['assignedTo'] = input.assignedTo;
        } else unset['assignedTo'] = 1;
      }
      await Conversation.updateOne({ _id: conversation._id }, { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) });
      const updated = await Conversation.findById(conversation._id).populate('assignedTo', PEOPLE).populate('leadId', LEAD_FIELDS).lean();
      response.json(updated);
    } catch (error) {
      next(error);
    }
  });

  /** Links the conversation to an existing lead, or starts a new lead from it. */
  router.post('/conversations/:id/lead', async (request, response, next) => {
    try {
      const input = linkSchema.parse(request.body);
      const conversation = await findConversation(request);
      const me = request.auth!.userId;
      const platform = conversation.platform as InboxPlatform;
      let leadId: unknown;
      if ('leadId' in input) {
        const lead = await Lead.findOne({ _id: input.leadId, ...ownFilter(request) });
        if (!lead) throw new AppError('Lead was not found.', 404);
        leadId = lead._id;
        if (!lead.assignedTo && conversation.assignedTo) {
          await Lead.updateOne({ _id: lead._id }, { assignedTo: conversation.assignedTo });
          await activity(lead._id, me, 'LEAD_ASSIGNED', { to: String(conversation.assignedTo), via: 'INBOX' });
        }
        if (!conversation.assignedTo && lead.assignedTo) await Conversation.updateOne({ _id: conversation._id }, { assignedTo: lead.assignedTo });
      } else {
        const { destination, ...details } = input.create;
        const assignedTo = conversation.assignedTo ?? me;
        const lead = await Lead.create({
          ...details,
          // A WhatsApp chat always comes with the person's number.
          ...(platform === 'WHATSAPP' && !details.phone && conversation.contact?.phone ? { phone: conversation.contact.phone } : {}),
          source: platform === 'INSTAGRAM' ? INSTAGRAM_SOURCE : platform === 'WHATSAPP' ? WHATSAPP_SOURCE : MESSENGER_SOURCE,
          social: { platform, participantId: conversation.participantId, ...(conversation.contact?.username ? { username: conversation.contact.username } : {}) },
          ...(destination ? { inquiry: { destination } } : {}),
          createdBy: me,
          assignedTo,
        });
        leadId = lead._id;
        await activity(lead._id, me, 'LEAD_CREATED', { from: platform });
        if (!conversation.assignedTo) await Conversation.updateOne({ _id: conversation._id }, { assignedTo });
      }
      await Conversation.updateOne({ _id: conversation._id }, { leadId });
      await activity(leadId, me, 'CONVERSATION_LINKED', { platform, name: conversation.contact?.name ?? conversation.contact?.username });
      const updated = await Conversation.findById(conversation._id).populate('assignedTo', PEOPLE).populate({ path: 'leadId', select: LEAD_FIELDS, populate: { path: 'assignedTo', select: 'firstName lastName' } }).lean();
      response.status('create' in input ? 201 : 200).json(updated);
    } catch (error) {
      next(error);
    }
  });

  router.delete('/conversations/:id/lead', async (request, response, next) => {
    try {
      const conversation = await findConversation(request);
      if (conversation.leadId) {
        await activity(conversation.leadId, request.auth!.userId, 'CONVERSATION_UNLINKED', { platform: conversation.platform });
        await Conversation.updateOne({ _id: conversation._id }, { $unset: { leadId: 1 } });
      }
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  /* ---------------- WhatsApp ---------------- */

  /** A WhatsApp photo, voice note or file. WhatsApp files are never public, so the API fetches them. */
  router.get('/messages/:messageId/media/:index', async (request, response, next) => {
    try {
      const messageId = String(request.params['messageId']);
      const index = Number(request.params['index']);
      if (!objectIdPattern.test(messageId) || !Number.isInteger(index) || index < 0 || index > 9) throw new AppError('File was not found.', 404);
      const message = await InboxMessage.findById(messageId).select('conversationId attachments').lean();
      const attachment = message?.attachments?.[index];
      if (!message || !attachment?.mediaId) throw new AppError('File was not found.', 404);
      if (!(await Conversation.exists({ _id: message.conversationId, ...scope(request) }))) throw new AppError('File was not found.', 404);
      const { token } = await whatsappToken(config);
      const file = await downloadMedia(config, attachment.mediaId, token).catch((error: unknown) => {
        if (error instanceof MetaApiError) throw new AppError(error.message, error.status === 404 ? 410 : error.status === 413 ? 413 : 502);
        throw error;
      });
      const type = file.mimeType.split(';')[0]!.trim().toLowerCase();
      const viewable = /^(image\/(jpeg|png|webp|gif)|video\/(mp4|3gpp)|audio\/(aac|mp4|mpeg|amr|ogg|opus))$/.test(type);
      // Anything that is not plainly a picture, video or sound is offered as a download, never shown.
      response.setHeader('Content-Type', viewable ? type : 'application/octet-stream');
      response.setHeader('Content-Disposition', `${viewable ? 'inline' : 'attachment'}; filename="${(attachment.title ?? `whatsapp-${attachment.type ?? 'file'}`).replace(/[^\w.\- ]+/g, '_').slice(0, 120)}"`);
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      response.setHeader('Cache-Control', 'private, max-age=3600');
      response.send(file.data);
    } catch (error) {
      next(error);
    }
  });

  /** Approved templates for a WhatsApp number (by number, or by the chat it belongs to). */
  router.get('/whatsapp/templates', async (request, response, next) => {
    try {
      const query = z.object({ phoneNumberId: z.string().regex(phoneNumberIdPattern).optional(), conversationId: z.string().regex(objectIdPattern).optional(), fresh: z.enum(['true']).optional() }).parse(request.query);
      let wabaId: string | undefined;
      if (query.conversationId) {
        const conversation = await Conversation.findOne({ _id: query.conversationId, platform: 'WHATSAPP', ...scope(request) }).select('pageId').lean();
        wabaId = conversation?.pageId;
      } else {
        const number = await WhatsAppNumber.findOne({ inbox: true, ...(query.phoneNumberId ? { phoneNumberId: query.phoneNumberId } : {}) }).select('wabaId').lean();
        wabaId = number?.wabaId;
      }
      if (!wabaId) throw new AppError('No WhatsApp number sends messages to the inbox yet.', 404);
      const result = await listWhatsAppTemplates(config, wabaId, query.fresh === 'true').catch((error: unknown) => {
        if (error instanceof MetaApiError) throw new AppError(`Meta: ${error.message}`, 400);
        throw error;
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  /** Starts a WhatsApp chat with a lead (with an approved template, as WhatsApp requires). */
  router.post('/whatsapp/start', async (request, response, next) => {
    try {
      const input = startChatSchema.parse(request.body);
      const lead = await Lead.findOne({ _id: input.leadId, ...ownFilter(request) }).select('_id').lean();
      if (!lead) throw new AppError('Lead was not found.', 404);
      const result = await startWhatsAppChat(config, { leadId: lead._id, phoneNumberId: input.phoneNumberId, template: input.template }, request.auth!.userId);
      response.status(201).json(result);
    } catch (error) {
      next(error instanceof MetaApiError ? new AppError(`Meta: ${error.message}`, 400) : error);
    }
  });

  /* ---------------- Reply templates ---------------- */

  router.get('/templates', async (_request, response, next) => {
    try {
      response.json(await ReplyTemplate.find().sort({ usageCount: -1, title: 1 }).limit(200).populate('updatedBy', 'firstName lastName').lean());
    } catch (error) {
      next(error);
    }
  });

  router.post('/templates', requirePermission('lead.assign'), async (request, response, next) => {
    try {
      const input = templateSchema.parse(request.body);
      const template = await ReplyTemplate.create({ ...input, createdBy: request.auth!.userId, updatedBy: request.auth!.userId });
      response.status(201).json(template);
    } catch (error) {
      next(error);
    }
  });

  router.patch('/templates/:templateId', requirePermission('lead.assign'), async (request, response, next) => {
    try {
      const input = templateSchema.partial().parse(request.body);
      const id = String(request.params['templateId']);
      if (!objectIdPattern.test(id)) throw new AppError('Template was not found.', 404);
      const template = await ReplyTemplate.findByIdAndUpdate(id, { ...input, updatedBy: request.auth!.userId }, { new: true });
      if (!template) throw new AppError('Template was not found.', 404);
      response.json(template);
    } catch (error) {
      next(error);
    }
  });

  router.delete('/templates/:templateId', requirePermission('lead.assign'), async (request, response, next) => {
    try {
      const id = String(request.params['templateId']);
      if (!objectIdPattern.test(id)) throw new AppError('Template was not found.', 404);
      await ReplyTemplate.deleteOne({ _id: id });
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  /** Counts uses, so the most used templates come first. */
  router.post('/templates/:templateId/used', async (request, response, next) => {
    try {
      const id = String(request.params['templateId']);
      if (objectIdPattern.test(id)) await ReplyTemplate.updateOne({ _id: id }, { $inc: { usageCount: 1 } });
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  /* ---------------- Sync ---------------- */

  router.post('/sync', requirePermission('lead.assign'), async (request, response, next) => {
    try {
      if (!metaConfigured(config)) throw new AppError('Meta is not set up on the server yet.', 400);
      if (!(await MetaPage.exists({ inbox: true }))) {
        if (await WhatsAppNumber.exists({ inbox: true })) throw new AppError('WhatsApp does not share earlier messages; new ones arrive by themselves. Sync loads Messenger and Instagram history.', 400);
        throw new AppError('Switch on the inbox for a Page first (Integrations → Meta Business).', 400);
      }
      const result = await syncConversations(config, request.auth!.userId).catch((error: unknown) => {
        if (error instanceof MetaApiError) throw new AppError(`Meta: ${error.message}`, 400);
        throw error;
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}

