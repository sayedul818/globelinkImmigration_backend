import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { hasPermission, requireAuth, requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { Consultation, CrmActivity, CustomerProfile, FollowUp, Lead, LEAD_PIPELINES, LEAD_STATUSES, PIPELINE_STAGES, type LeadPipeline, type LeadStatus } from '../models/crm.js';
import { Conversation } from '../models/inbox.js';
import { MetaConnection } from '../models/meta.js';
import { User } from '../models/user.js';
import { Student } from '../models/education.js';
import { Notification } from '../models/communication.js';
import { RefreshToken } from '../models/refresh-token.js';
import { removeClerkAccounts } from '../auth/clerk.js';
import { rateLimit } from '../lib/rate-limit.js';
import { activity, wordSearch, escapeRegex, findOwnLead, OWN_LEADS_ONLY, ownFilter, ownMatch, sourceFilter, startOfDay, STATUS_LABELS, WEBSITE_CONSULTATION_SOURCE } from './shared.js';
import { registerWorkspaceRoutes } from './workspace.js';

export { WEBSITE_CONSULTATION_SOURCE } from './shared.js';

const optionalText = (max: number) => z.string().trim().max(max).optional().transform((value) => value || undefined);

/** Public consultation request. Validated strictly because it is unauthenticated input. */
export const consultationRequestSchema = z.object({
  firstName: z.string().trim().min(1, 'Please enter your first name.').max(80),
  lastName: z.string().trim().min(1, 'Please enter your last name.').max(80),
  email: z.string().trim().email('Please enter a valid email address.').max(200),
  phone: z.string().trim().min(6, 'Please enter a phone number.').max(40).regex(/^[+\d\s()-]+$/, 'Use digits, spaces, +, - or brackets.'),
  destination: optionalText(80),
  studyLevel: optionalText(80),
  currentEducation: optionalText(80),
  intake: optionalText(80),
  consultationMethod: optionalText(60),
  preferredContact: z.enum(['PHONE', 'WHATSAPP', 'EMAIL']).optional(),
  preferredDate: z.coerce.date().optional(),
  message: optionalText(2000),
  consent: z.literal(true, { message: 'Please agree to the privacy policy.' }),
  pagePath: optionalText(300),
  /** Honeypot: must stay empty. Real visitors never see this field. */
  website: z.string().max(0).optional(),
});

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid ID.');
const blankToUndefined = (max: number) => z.string().trim().max(max).optional().transform((value) => value || undefined);

/** Fields staff can set on a lead. Email or phone is required when creating one. */
const leadFields = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().max(80).optional().default(''),
  email: z.union([z.string().trim().toLowerCase().email().max(200), z.literal('')]).optional().transform((value) => value || undefined),
  phone: blankToUndefined(40),
  source: z.string().trim().min(1).max(80),
  pipeline: z.enum(LEAD_PIPELINES).optional(),
  interestedService: blankToUndefined(120),
  budget: blankToUndefined(120),
  notes: z.string().max(5000).optional(),
  nextFollowUpAt: z.coerce.date().optional(),
  destination: blankToUndefined(80),
  currentEducation: blankToUndefined(120),
  studyLevel: blankToUndefined(120),
  intake: blankToUndefined(80),
});
export const leadCreateSchema = leadFields.refine((value) => value.email || value.phone, { message: 'Add an email address or a phone number.', path: ['email'] });
export const leadUpdateSchema = leadFields
  .partial()
  .extend({ lastName: z.string().trim().max(80).optional(), status: z.enum(LEAD_STATUSES).optional(), lostReason: blankToUndefined(300) })
  .strict();

const assignmentSchema = z.object({ assignedTo: objectId.nullable() });
const consultationSchema = z.object({ scheduledAt: z.coerce.date(), status: z.enum(['SCHEDULED', 'COMPLETED', 'CANCELLED', 'NO_SHOW']).default('SCHEDULED'), notes: z.string().max(5000).optional() });
export const followUpSchema = z.object({
  dueAt: z.coerce.date(),
  channel: z.enum(['PHONE', 'EMAIL', 'WHATSAPP', 'MEETING']),
  note: z.string().trim().min(1).max(5000),
  assignedTo: objectId.optional(),
});
const followUpUpdateSchema = z.object({ completed: z.boolean().optional(), outcome: blankToUndefined(2000), dueAt: z.coerce.date().optional() });
const noteSchema = z.object({ note: z.string().trim().min(1).max(5000) });
const listSchema = z.object({
  source: z.enum(['website', 'meta', 'social', 'manual']).optional(),
  pipeline: z.enum(LEAD_PIPELINES).optional(),
  status: z.enum(LEAD_STATUSES).optional(),
  assignedTo: z.union([objectId, z.literal('me'), z.literal('none')]).optional(),
  campaign: z.string().max(200).optional(),
  followUp: z.enum(['overdue', 'today', 'upcoming']).optional(),
  search: z.string().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
const followUpListSchema = z.object({
  scope: z.enum(['mine', 'all']).default('mine'),
  state: z.enum(['open', 'overdue', 'today', 'upcoming', 'done']).default('open'),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export function createCrmRouter(config: AppConfig): Router {
  const router = Router();

  /* ---------------- Public: website consultation requests ---------------- */

  const consultationLimiter = rateLimit({
    windowMs: 15 * 60_000,
    max: 5,
    message: 'Too many requests. Please wait a few minutes and try again.',
  });

  router.post('/public/consultations', consultationLimiter, async (request, response, next) => {
    try {
      // Bots that fill the hidden field get a normal-looking reply but nothing is stored.
      if (typeof request.body?.website === 'string' && request.body.website.length > 0) {
        response.status(202).json({ received: true });
        return;
      }
      const input = consultationRequestSchema.parse(request.body);
      const { firstName, lastName, email, phone, consent, website, ...details } = input;
      void consent, void website;
      const lead = await Lead.create({
        firstName,
        lastName,
        email,
        phone,
        source: WEBSITE_CONSULTATION_SOURCE,
        status: 'NEW',
        notes: details.message,
        inquiry: { ...details, consentAt: new Date() },
      });
      await activity(lead._id, undefined, 'WEBSITE_CONSULTATION_REQUESTED', { destination: details.destination });
      response.status(201).json({ received: true, reference: lead._id.toString().slice(-6).toUpperCase() });
    } catch (error) { next(error); }
  });

  /* ---------------- Staff ---------------- */

  router.use(requireAuth(config));

  /** Dashboard numbers: totals, pipeline, sources, campaigns and follow-ups. */
  router.get('/overview', requirePermission('lead.read'), async (request, response, next) => {
    try {
      const own = ownFilter(request);
      const ownFollowUps = OWN_LEADS_ONLY.includes(request.auth!.role) ? { assignedTo: new Types.ObjectId(request.auth!.userId) } : {};
      const match = ownMatch(request);
      const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
      const [total, converted, newLeads, thisMonth, unassigned, byStage, bySource, campaigns, pendingFollowUps, overdueFollowUps, todayFollowUps, meta] = await Promise.all([
        Lead.countDocuments(own),
        Lead.countDocuments({ ...own, status: 'CONVERTED' }),
        Lead.countDocuments({ ...own, status: 'NEW' }),
        Lead.countDocuments({ ...own, createdAt: { $gte: monthStart } }),
        Lead.countDocuments({ ...own, assignedTo: { $exists: false } }),
        Lead.aggregate<{ _id: { pipeline?: string; status: string }; count: number }>([{ $match: match }, { $group: { _id: { pipeline: '$pipeline', status: '$status' }, count: { $sum: 1 } } }]),
        Lead.aggregate<{ _id: string; count: number; converted: number }>([{ $match: match }, { $group: { _id: '$source', count: { $sum: 1 }, converted: { $sum: { $cond: [{ $eq: ['$status', 'CONVERTED'] }, 1, 0] } } } }, { $sort: { count: -1 } }, { $limit: 8 }]),
        Lead.aggregate<{ _id: string; count: number; converted: number }>([
          { $match: { ...match, 'meta.campaignName': { $type: 'string' } } },
          { $group: { _id: '$meta.campaignName', count: { $sum: 1 }, converted: { $sum: { $cond: [{ $eq: ['$status', 'CONVERTED'] }, 1, 0] } } } },
          { $sort: { count: -1 } },
          { $limit: 6 },
        ]),
        FollowUp.countDocuments({ ...ownFollowUps, completedAt: { $exists: false } }),
        FollowUp.countDocuments({ ...ownFollowUps, completedAt: { $exists: false }, dueAt: { $lt: new Date() } }),
        FollowUp.countDocuments({ ...ownFollowUps, completedAt: { $exists: false }, dueAt: { $gte: startOfDay(), $lt: startOfDay(1) } }),
        MetaConnection.findOne({ key: 'default' }).select('status lastWebhookAt lastSyncAt').lean(),
      ]);
      const pipelines = Object.fromEntries(
        LEAD_PIPELINES.map((pipeline) => [
          pipeline,
          PIPELINE_STAGES[pipeline].map((status) => ({
            status,
            label: STATUS_LABELS[status],
            // Older leads have no pipeline: they count as student leads.
            count: byStage.filter((row) => (row._id.pipeline ?? 'STUDENT') === pipeline && row._id.status === status).reduce((sum, row) => sum + row.count, 0),
          })),
        ]),
      );
      response.json({
        total,
        converted,
        newLeads,
        thisMonth,
        unassigned,
        conversionRate: total ? Math.round((converted / total) * 1000) / 10 : 0,
        followUps: { pending: pendingFollowUps, overdue: overdueFollowUps, today: todayFollowUps },
        pipelines,
        sources: bySource.map((row) => ({ source: row._id, count: row.count, converted: row.converted })),
        campaigns: campaigns.map((row) => ({ campaign: row._id, count: row.count, converted: row.converted })),
        meta: { connected: meta?.status === 'CONNECTED', status: meta?.status ?? 'NOT_CONNECTED', lastWebhookAt: meta?.lastWebhookAt, lastSyncAt: meta?.lastSyncAt },
      });
    } catch (error) { next(error); }
  });

  /** Staff who can be given leads. */
  router.get('/staff', requirePermission('lead.read'), async (_request, response, next) => {
    try {
      const users = await User.find({ isActive: true, role: { $ne: 'CUSTOMER' } }).select('firstName lastName role').sort({ firstName: 1 }).lean();
      response.json(users.filter((user) => hasPermission(user.role, 'lead.read')));
    } catch (error) { next(error); }
  });

  router.get('/leads', requirePermission('lead.read'), async (request, response, next) => {
    try {
      const query = listSchema.parse(request.query);
      const and: Record<string, unknown>[] = [];
      const own = ownFilter(request);
      if (own['$or']) and.push(own);
      if (query.status) and.push({ status: query.status });
      if (query.pipeline) and.push(query.pipeline === 'STUDENT' ? { pipeline: { $ne: 'TOURIST' } } : { pipeline: query.pipeline });
      if (query.source) and.push(sourceFilter(query.source));
      if (query.assignedTo === 'me') and.push({ assignedTo: request.auth!.userId });
      else if (query.assignedTo === 'none') and.push({ assignedTo: { $exists: false } });
      else if (query.assignedTo) and.push({ assignedTo: query.assignedTo });
      if (query.campaign) and.push({ 'meta.campaignName': query.campaign });
      if (query.followUp === 'overdue') and.push({ nextFollowUpAt: { $lt: new Date() }, status: { $nin: ['CONVERTED', 'LOST'] } });
      if (query.followUp === 'today') and.push({ nextFollowUpAt: { $gte: startOfDay(), $lt: startOfDay(1) } });
      if (query.followUp === 'upcoming') and.push({ nextFollowUpAt: { $gte: new Date() } });
      if (query.search) {
        and.push(wordSearch(query.search, ['email', 'firstName', 'lastName', 'phone', 'meta.campaignName']));
      }
      const filter = and.length ? { $and: and } : {};
      const skip = (query.page - 1) * query.pageSize;
      const [leads, total] = await Promise.all([
        Lead.find(filter).select('-meta.answers').populate('assignedTo', 'firstName lastName email').sort({ createdAt: -1 }).skip(skip).limit(query.pageSize),
        Lead.countDocuments(filter),
      ]);
      response.json({ data: leads, pagination: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) } });
    } catch (error) { next(error); }
  });

  router.post('/leads', requirePermission('lead.create'), async (request, response, next) => {
    try {
      const { destination, currentEducation, studyLevel, intake, ...input } = leadCreateSchema.parse(request.body);
      const lead = await Lead.create({ ...input, inquiry: { destination, currentEducation, studyLevel, intake }, createdBy: request.auth!.userId });
      await activity(lead._id, request.auth!.userId, 'LEAD_CREATED');
      response.status(201).json(lead);
    } catch (error) { next(error); }
  });

  /** One lead with its follow-ups and history. */
  router.get('/leads/:id', requirePermission('lead.read'), async (request, response, next) => {
    try {
      const lead = await findOwnLead(request);
      await lead.populate([{ path: 'assignedTo', select: 'firstName lastName email role' }, { path: 'createdBy', select: 'firstName lastName' }]);
      const [followUps, activities] = await Promise.all([
        FollowUp.find({ leadId: lead._id }).populate('assignedTo', 'firstName lastName').populate('completedBy', 'firstName lastName').sort({ completedAt: 1, dueAt: 1 }).limit(100).lean(),
        CrmActivity.find({ leadId: lead._id }).populate('actorId', 'firstName lastName').sort({ createdAt: -1 }).limit(100).lean(),
      ]);
      response.json({ lead, followUps, activities, stages: PIPELINE_STAGES[(lead.pipeline as LeadPipeline | undefined) ?? 'STUDENT'] });
    } catch (error) { next(error); }
  });

  router.patch('/leads/:id', requirePermission('lead.update'), async (request, response, next) => {
    try {
      const input = leadUpdateSchema.parse(request.body);
      const lead = await findOwnLead(request);
      const before = { status: lead.status, pipeline: lead.pipeline ?? 'STUDENT' };
      if (input.status === 'CONVERTED' && lead.status !== 'CONVERTED') throw new AppError('Use "Convert to customer" to mark a lead as converted.', 400);
      const { destination, currentEducation, studyLevel, intake, ...fields } = input;
      lead.set(fields);
      if (destination !== undefined) lead.set('inquiry.destination', destination);
      if (currentEducation !== undefined) lead.set('inquiry.currentEducation', currentEducation);
      if (studyLevel !== undefined) lead.set('inquiry.studyLevel', studyLevel);
      if (intake !== undefined) lead.set('inquiry.intake', intake);
      const pipeline = ((lead.pipeline as LeadPipeline | undefined) ?? 'STUDENT');
      // Switching pipeline can leave a stage the new pipeline doesn't have.
      if (!PIPELINE_STAGES[pipeline].includes(lead.status as LeadStatus)) {
        if (input.status) throw new AppError(`"${STATUS_LABELS[lead.status as LeadStatus]}" is not a stage in the ${pipeline.toLowerCase()} pipeline.`, 400);
        lead.status = 'CONTACTED';
      }
      if (lead.status !== 'LOST') lead.set('lostReason', undefined);
      await lead.save();
      if (before.status !== lead.status) await activity(lead._id, request.auth!.userId, 'STATUS_CHANGED', { from: before.status, to: lead.status, ...(lead.lostReason ? { reason: lead.lostReason } : {}) });
      if (before.pipeline !== pipeline) await activity(lead._id, request.auth!.userId, 'PIPELINE_CHANGED', { from: before.pipeline, to: pipeline });
      const otherFields = Object.keys(input).filter((key) => !['status', 'pipeline', 'lostReason'].includes(key));
      if (otherFields.length) await activity(lead._id, request.auth!.userId, 'LEAD_UPDATED', { fields: otherFields });
      response.json(lead);
    } catch (error) { next(error); }
  });

  router.post('/leads/:id/assign', requirePermission('lead.assign'), async (request, response, next) => {
    try {
      const input = assignmentSchema.parse(request.body);
      const lead = await findOwnLead(request);
      let assignee: { firstName: string; lastName?: string | null } | null = null;
      if (input.assignedTo) {
        const user = await User.findOne({ _id: input.assignedTo, isActive: true }).select('firstName lastName role').lean();
        if (!user || !hasPermission(user.role, 'lead.read')) throw new AppError('Choose an active staff member who works with leads.', 400);
        assignee = user;
      }
      const from = lead.assignedTo ? String(lead.assignedTo) : undefined;
      if (input.assignedTo) lead.set('assignedTo', input.assignedTo);
      else lead.set('assignedTo', undefined);
      await lead.save();
      // Open follow-ups move with the lead.
      if (input.assignedTo) await FollowUp.updateMany({ leadId: lead._id, completedAt: { $exists: false } }, { assignedTo: input.assignedTo });
      // So do its Messenger / Instagram conversations.
      if (input.assignedTo) await Conversation.updateMany({ leadId: lead._id }, { assignedTo: input.assignedTo });
      await activity(lead._id, request.auth!.userId, input.assignedTo ? 'LEAD_ASSIGNED' : 'LEAD_UNASSIGNED', { from, to: input.assignedTo ?? undefined, name: assignee ? `${assignee.firstName} ${assignee.lastName ?? ''}`.trim() : undefined });
      await lead.populate('assignedTo', 'firstName lastName email role');
      response.json(lead);
    } catch (error) { next(error); }
  });

  router.post('/leads/:id/convert', requirePermission('lead.convert'), async (request, response, next) => {
    try {
      const lead = await findOwnLead(request);
      if (lead.status === 'CONVERTED' && lead.convertedCustomerId) throw new AppError('Lead has already been converted.', 409);
      if (!lead.email) throw new AppError('Add the lead’s email address before converting them to a customer.', 400);
      const customer = await CustomerProfile.create({ leadId: lead._id, firstName: lead.firstName, lastName: lead.lastName ?? '', email: lead.email, phone: lead.phone, assignedCounsellorId: lead.assignedTo });
      const from = lead.status;
      lead.status = 'CONVERTED';
      lead.convertedCustomerId = customer._id;
      lead.convertedAt = new Date();
      await lead.save();
      await FollowUp.updateMany({ leadId: lead._id, completedAt: { $exists: false } }, { completedAt: new Date(), completedBy: request.auth!.userId, outcome: 'Closed: lead converted.' });
      await activity(lead._id, request.auth!.userId, 'LEAD_CONVERTED', { customerId: customer._id, from });
      response.status(201).json(customer);
    } catch (error) { next(error); }
  });

  /**
   * Deletes a lead and everything about it: its history, follow-ups and consultations,
   * plus the student portal account (and Clerk sign-in) for its email, so the person
   * can create a fresh account with the same email. Leads that already have a student
   * file are kept: student files hold applications, payments and visa records.
   */
  router.delete('/leads/:id', requirePermission('lead.delete'), async (request, response, next) => {
    try {
      const lead = await findOwnLead(request);
      const customer = await CustomerProfile.findOne({ leadId: lead._id }).select('_id').lean();
      const student = lead.studentId
        ? await Student.exists({ _id: lead.studentId })
        : customer ? await Student.exists({ customerId: customer._id }) : null;
      if (student) {
        throw new AppError('This lead already has a student file, so it cannot be deleted here. To stop their portal access, use Students → Portal & Progress.', 409);
      }
      const email = lead.email?.trim().toLowerCase();
      const account = email ? await User.findOne({ email }).select('role studentId clerkUserId').lean() : null;
      if (account && account.role !== 'CUSTOMER') {
        throw new AppError('This email belongs to a staff account, so the lead cannot be deleted with it. Change the lead’s email first.', 409);
      }
      if (account?.studentId && (await Student.exists({ _id: account.studentId }))) {
        throw new AppError('This person’s portal account is linked to a student file, so it cannot be deleted here. Use Students → Portal & Progress.', 409);
      }

      await Promise.all([
        CrmActivity.deleteMany({ leadId: lead._id }),
        FollowUp.deleteMany({ leadId: lead._id }),
        Consultation.deleteMany({ leadId: lead._id }),
        CustomerProfile.deleteMany({ leadId: lead._id }),
        // Chats stay in the inbox (they belong to the Page), just no longer linked.
        Conversation.updateMany({ leadId: lead._id }, { $unset: { leadId: 1 } }),
      ]);
      await lead.deleteOne();

      let portalAccountRemoved = false;
      let clerkAccountRemoved = true;
      if (account) {
        await Promise.all([RefreshToken.deleteMany({ userId: account._id }), Notification.deleteMany({ userId: account._id })]);
        await User.deleteOne({ _id: account._id, role: 'CUSTOMER' });
        portalAccountRemoved = true;
      }
      if (email) clerkAccountRemoved = await removeClerkAccounts(config, email, account?.clerkUserId);
      response.json({ deleted: true, portalAccountRemoved, clerkAccountRemoved });
    } catch (error) { next(error); }
  });

  router.get('/customers', requirePermission('student.create'), async (_request, response, next) => {
    try {
      response.json(await CustomerProfile.find({ lifecycle: { $ne: 'INACTIVE' } }).sort({ createdAt: -1 }).select('firstName lastName email phone lifecycle'));
    } catch (error) { next(error); }
  });

  router.get('/leads/:id/activities', requirePermission('lead.read'), async (request, response, next) => {
    try {
      const lead = await findOwnLead(request);
      response.json(await CrmActivity.find({ leadId: lead._id }).populate('actorId', 'firstName lastName').sort({ createdAt: -1 }));
    } catch (error) { next(error); }
  });

  /** A call note or comment on the lead's history. */
  router.post('/leads/:id/notes', requirePermission('lead.read'), async (request, response, next) => {
    try {
      const input = noteSchema.parse(request.body);
      const lead = await findOwnLead(request);
      const entry = await CrmActivity.create({ leadId: lead._id, actorId: request.auth!.userId, action: 'NOTE_ADDED', details: { note: input.note } });
      await entry.populate('actorId', 'firstName lastName');
      response.status(201).json(entry);
    } catch (error) { next(error); }
  });

  router.post('/leads/:id/consultations', requirePermission('consultation.manage'), async (request, response, next) => {
    try {
      const input = consultationSchema.parse(request.body);
      const lead = await findOwnLead(request);
      const consultation = await Consultation.create({ ...input, leadId: lead._id, counsellorId: request.auth!.userId });
      await activity(lead._id, request.auth!.userId, 'CONSULTATION_CREATED', { consultationId: consultation._id });
      response.status(201).json(consultation);
    } catch (error) { next(error); }
  });

  async function refreshNextFollowUp(leadId: unknown) {
    const next = await FollowUp.findOne({ leadId, completedAt: { $exists: false } }).sort({ dueAt: 1 }).select('dueAt').lean();
    await Lead.updateOne({ _id: leadId }, next ? { nextFollowUpAt: next.dueAt } : { $unset: { nextFollowUpAt: 1 } });
  }

  router.post('/leads/:id/follow-ups', requirePermission('followup.manage'), async (request, response, next) => {
    try {
      const input = followUpSchema.parse(request.body);
      const lead = await findOwnLead(request);
      if (input.assignedTo && !(await User.exists({ _id: input.assignedTo, isActive: true }))) throw new AppError('Choose an active staff member.', 400);
      const followUp = await FollowUp.create({
        dueAt: input.dueAt,
        channel: input.channel,
        note: input.note,
        leadId: lead._id,
        assignedTo: input.assignedTo ?? lead.assignedTo ?? request.auth!.userId,
        createdBy: request.auth!.userId,
      });
      await refreshNextFollowUp(lead._id);
      await activity(lead._id, request.auth!.userId, 'FOLLOW_UP_CREATED', { followUpId: followUp._id, dueAt: input.dueAt, channel: input.channel });
      await followUp.populate('assignedTo', 'firstName lastName');
      response.status(201).json(followUp);
    } catch (error) { next(error); }
  });

  /** Follow-up reminders: mine (or everyone's for managers), by due state. */
  router.get('/follow-ups', requirePermission('followup.manage'), async (request, response, next) => {
    try {
      const query = followUpListSchema.parse(request.query);
      const filter: Record<string, unknown> = {};
      if (query.scope === 'mine' || !hasPermission(request.auth!.role, 'lead.assign')) filter['assignedTo'] = request.auth!.userId;
      if (query.state === 'done') filter['completedAt'] = { $exists: true };
      else {
        filter['completedAt'] = { $exists: false };
        if (query.state === 'overdue') filter['dueAt'] = { $lt: new Date() };
        if (query.state === 'today') filter['dueAt'] = { $gte: startOfDay(), $lt: startOfDay(1) };
        if (query.state === 'upcoming') filter['dueAt'] = { $gte: startOfDay(1) };
      }
      const items = await FollowUp.find(filter)
        .populate('leadId', 'firstName lastName phone email status pipeline source')
        .populate('assignedTo', 'firstName lastName')
        .populate('completedBy', 'firstName lastName')
        .sort(query.state === 'done' ? { completedAt: -1 } : { dueAt: 1 })
        .limit(query.limit)
        .lean();
      response.json(items.filter((item) => item.leadId));
    } catch (error) { next(error); }
  });

  router.patch('/follow-ups/:id', requirePermission('followup.manage'), async (request, response, next) => {
    try {
      const input = followUpUpdateSchema.parse(request.body);
      const id = String(request.params['id']);
      if (!Types.ObjectId.isValid(id)) throw new AppError('Follow-up was not found.', 404);
      const followUp = await FollowUp.findById(id);
      if (!followUp) throw new AppError('Follow-up was not found.', 404);
      // Without lead.assign, people may only update their own follow-ups.
      if (!hasPermission(request.auth!.role, 'lead.assign') && String(followUp.assignedTo) !== request.auth!.userId) throw new AppError('Follow-up was not found.', 404);
      if (input.dueAt) followUp.dueAt = input.dueAt;
      if (input.outcome !== undefined) followUp.outcome = input.outcome;
      if (input.completed === true && !followUp.completedAt) {
        followUp.completedAt = new Date();
        followUp.set('completedBy', request.auth!.userId);
      } else if (input.completed === false) {
        followUp.set('completedAt', undefined);
        followUp.set('completedBy', undefined);
      }
      await followUp.save();
      await refreshNextFollowUp(followUp.leadId);
      if (input.completed !== undefined || input.dueAt) {
        await activity(followUp.leadId, request.auth!.userId, input.completed === true ? 'FOLLOW_UP_DONE' : input.completed === false ? 'FOLLOW_UP_REOPENED' : 'FOLLOW_UP_RESCHEDULED', { followUpId: followUp._id, outcome: followUp.outcome, dueAt: followUp.dueAt });
      }
      await followUp.populate([{ path: 'assignedTo', select: 'firstName lastName' }, { path: 'completedBy', select: 'firstName lastName' }]);
      response.json(followUp);
    } catch (error) { next(error); }
  });

  registerWorkspaceRoutes(router);

  return router;
}
