import { Router, type Request, type RequestHandler, type Response } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { requireAuth, requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { objectId } from '../lib/validation.js';
import { University } from '../models/education.js';
import { Partnership, PartnershipActivity } from '../models/outreach.js';
import { User } from '../models/user.js';
import { addDays, FOLLOW_UP_DAYS, followUpEmail, partnershipEmail } from './emails.js';

/* =====================================================================
   Email Automation API (/api/v1/outreach), super admins only.
   Nothing is ever sent automatically: staff review each draft, send it
   from their own mailbox, then mark it as sent here.
   ===================================================================== */

type Id = Types.ObjectId;
interface UniversityLean {
  _id: Id;
  name: string;
  countryId?: { name?: string } | null;
  location?: { city?: string };
  contact?: { email?: string; agentEmail?: string };
}

const wrap = (handler: (request: Request, response: Response) => Promise<void>): RequestHandler =>
  (request, response, next) => { handler(request, response).catch(next); };
const param = (request: Request, name: string) => objectId.parse(request.params[name]);
const optionalText = (max: number) => z.string().trim().max(max).optional().transform((value) => value || undefined);

async function actorName(request: Request): Promise<string> {
  const userId = request.auth?.userId;
  if (userId && Types.ObjectId.isValid(userId)) {
    const user = await User.findById(userId).select('firstName lastName').lean<{ firstName: string; lastName: string } | null>();
    if (user) return `${user.firstName} ${user.lastName}`.trim();
  }
  return request.auth?.email ?? 'Staff';
}

const draftInput = z.object({
  universityId: objectId,
  kind: z.enum(['INITIAL', 'FOLLOW_UP']),
  to: z.union([z.string().trim().toLowerCase().email(), z.literal('')]).optional().transform((value) => value || undefined),
  contactName: optionalText(120),
  requestedPartnership: optionalText(300),
  expectedStudentVolume: z.union([z.literal(''), z.coerce.number().int().min(0).max(100000)]).optional().transform((value) => (value === '' ? undefined : value)),
});

export function createOutreachRouter(config: AppConfig): Router {
  const router = Router();
  router.use(requireAuth(config));
  const read = requirePermission('outreach.read');
  const manage = requirePermission('outreach.manage');

  router.get('/emails', read, wrap(async (_request, response) => {
    const now = new Date();
    const [universities, drafts, followUps, sent, sentCount, replies, followUpsDue, contacted] = await Promise.all([
      University.find({ isActive: true }).select('name countryId location.city contact.email contact.agentEmail').populate('countryId', 'name').sort({ name: 1 }).lean<UniversityLean[]>(),
      PartnershipActivity.find({ status: 'DRAFT' }).sort({ createdAt: -1 }).populate('universityId', 'name').lean(),
      Partnership.find({ stage: 'CONTACTED', nextFollowUpAt: { $lte: addDays(now, 2) } }).sort({ nextFollowUpAt: 1 }).populate('universityId', 'name').lean(),
      PartnershipActivity.find({ status: 'SENT' }).sort({ sentAt: -1 }).limit(50).populate('universityId', 'name').lean(),
      PartnershipActivity.countDocuments({ status: 'SENT' }),
      PartnershipActivity.countDocuments({ type: 'REPLY' }),
      Partnership.countDocuments({ stage: 'CONTACTED', nextFollowUpAt: { $lte: now } }),
      Partnership.countDocuments({ lastContactAt: { $exists: true } }),
    ]);
    const stageOf = new Map((await Partnership.find().select('universityId stage').lean<{ universityId: Id; stage: string }[]>()).map((item) => [String(item.universityId), item.stage]));
    response.json({
      universities: universities.map((item) => ({
        _id: item._id,
        name: item.name,
        country: item.countryId?.name ?? '',
        agentEmail: item.contact?.agentEmail ?? null,
        generalEmail: item.contact?.email ?? null,
        stage: stageOf.get(String(item._id)) ?? null,
      })),
      drafts,
      followUps,
      sent: sent.map((item) => ({ ...item, stage: stageOf.get(String((item.universityId as { _id?: Id } | null)?._id ?? item.universityId)) ?? null })),
      stats: { sent: sentCount, replies, followUpsDue, contacted },
    });
  }));

  router.post('/drafts', manage, wrap(async (request, response) => {
    const input = draftInput.parse(request.body);
    const university = await University.findById(input.universityId).select('name location.city countryId contact.agentEmail contact.email').populate('countryId', 'name').lean<UniversityLean | null>();
    if (!university) throw new AppError('University was not found.', 404);
    const updates: Record<string, unknown> = {};
    if (input.to) updates['contactEmail'] = input.to;
    if (input.contactName) updates['contactName'] = input.contactName;
    if (input.requestedPartnership) updates['requestedPartnership'] = input.requestedPartnership;
    if (input.expectedStudentVolume !== undefined) updates['expectedStudentVolume'] = input.expectedStudentVolume;
    const partnership = await Partnership.findOneAndUpdate(
      { universityId: input.universityId },
      { $setOnInsert: { universityId: input.universityId, stage: 'NEW' }, $set: updates },
      { upsert: true, new: true },
    );
    const to = input.to ?? partnership.contactEmail ?? university.contact?.agentEmail ?? undefined;
    const lastSent = await PartnershipActivity.findOne({ partnershipId: partnership._id, status: 'SENT' }).sort({ sentAt: -1 }).lean<{ sentAt?: Date } | null>();
    if (input.kind === 'FOLLOW_UP' && !lastSent) throw new AppError('Send the first partnership email before a follow-up.', 400);
    const senderName = await actorName(request);
    const context = {
      universityName: university.name,
      location: [university.location?.city, university.countryId?.name].filter(Boolean).join(', ') || undefined,
      contactName: partnership.contactName ?? undefined,
      requestedPartnership: partnership.requestedPartnership ?? undefined,
      expectedStudentVolume: partnership.expectedStudentVolume ?? undefined,
      senderName,
      previousEmailDate: lastSent?.sentAt,
    };
    const email = input.kind === 'INITIAL' ? partnershipEmail(context) : followUpEmail(context, (partnership.followUpCount ?? 0) + 1);
    const draft = await PartnershipActivity.create({
      partnershipId: partnership._id,
      universityId: input.universityId,
      type: input.kind === 'INITIAL' ? 'EMAIL' : 'FOLLOW_UP',
      status: 'DRAFT',
      to,
      subject: email.subject,
      body: email.body,
      createdBy: senderName,
    });
    response.status(201).json({ draft, warning: to ? null : 'No email address yet. Add the recipient before marking this as sent.' });
  }));

  router.patch('/activities/:id', manage, wrap(async (request, response) => {
    const input = z.object({ to: optionalText(300), cc: optionalText(300), subject: optionalText(300), body: z.string().max(20000).optional() }).parse(request.body);
    const activity = await PartnershipActivity.findOneAndUpdate({ _id: param(request, 'id'), status: 'DRAFT' }, input, { new: true });
    if (!activity) throw new AppError('Only drafts can be edited.', 404);
    response.json(activity);
  }));

  // Staff send the reviewed email from their own mailbox, then mark it sent here.
  router.post('/activities/:id/sent', manage, wrap(async (request, response) => {
    const activity = await PartnershipActivity.findOne({ _id: param(request, 'id'), status: 'DRAFT' });
    if (!activity) throw new AppError('Draft was not found.', 404);
    if (!activity.to) throw new AppError('Add a recipient email before marking this as sent.', 400);
    const now = new Date();
    activity.status = 'SENT';
    activity.sentAt = now;
    activity.occurredAt = now;
    await activity.save();
    const partnership = await Partnership.findById(activity.partnershipId);
    if (partnership) {
      partnership.lastContactAt = now;
      partnership.nextFollowUpAt = addDays(now, FOLLOW_UP_DAYS);
      if (activity.type === 'FOLLOW_UP') partnership.followUpCount = (partnership.followUpCount ?? 0) + 1;
      if (partnership.stage === 'NEW') partnership.stage = 'CONTACTED';
      if (!partnership.contactEmail) partnership.contactEmail = activity.to;
      await partnership.save();
    }
    response.json({ activity, partnership });
  }));

  router.delete('/activities/:id', manage, wrap(async (request, response) => {
    const result = await PartnershipActivity.deleteOne({ _id: param(request, 'id'), status: 'DRAFT' });
    if (!result.deletedCount) throw new AppError('Only drafts can be deleted.', 404);
    response.status(204).end();
  }));

  // The university answered: stop follow-up reminders.
  router.post('/partnerships/:universityId/reply', manage, wrap(async (request, response) => {
    const universityId = param(request, 'universityId');
    const { summary } = z.object({ summary: optionalText(2000) }).parse(request.body ?? {});
    const partnership = await Partnership.findOne({ universityId });
    if (!partnership) throw new AppError('No partnership email has been sent to this university yet.', 404);
    const now = new Date();
    await PartnershipActivity.create({ partnershipId: partnership._id, universityId, type: 'REPLY', status: 'LOGGED', summary: summary ?? 'Reply received', occurredAt: now, createdBy: await actorName(request) });
    partnership.lastContactAt = now;
    partnership.set('nextFollowUpAt', undefined);
    if (['NEW', 'CONTACTED'].includes(partnership.stage)) partnership.stage = 'REPLIED';
    await partnership.save();
    response.json(partnership);
  }));

  return router;
}
