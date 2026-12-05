import type { Request, Response, Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { hasPermission, requirePermission } from '../auth/middleware.js';
import { allocateClientId } from '../education/routes.js';
import { AppError } from '../middleware/error-handler.js';
import { Application } from '../models/application.js';
import { Assessment } from '../models/assessment.js';
import { CrmActivity, FollowUp, Lead, LEAD_PIPELINES, PIPELINE_STAGES, assessmentSuitability, type LeadPipeline, type LeadStatus } from '../models/crm.js';
import { Conversation } from '../models/inbox.js';
import { Student } from '../models/education.js';
import { MetaConnection } from '../models/meta.js';
import { User } from '../models/user.js';
import { VisaCase } from '../models/visa.js';
import { activity, wordSearch, escapeRegex, findOwnLead, objectIdPattern, ownFilter, ownMatch, sourceFilter, STATUS_LABELS } from './shared.js';

/* =====================================================================
   CRM management (phase 2): profile assessment, pipeline board,
   counsellor workload, reports and the link to the student file.
   ===================================================================== */

const objectId = z.string().regex(objectIdPattern, 'Invalid ID.');
const text = (max: number) => z.string().trim().max(max).optional().transform((value) => value || undefined);
const score = z.coerce.number().int().min(1, 'Scores go from 1 to 5.').max(5, 'Scores go from 1 to 5.');

export const leadAssessmentSchema = z
  .object({
    scores: z.object({
      academicProfile: score,
      englishProficiency: score,
      financialCapacity: score,
      travelVisaHistory: score,
      documentReadiness: score,
    }),
    highestQualification: text(120),
    result: text(60),
    englishTest: text(80),
    studyGapYears: z.coerce.number().int().min(0).max(60).optional(),
    budget: text(120),
    previousRefusal: z.boolean().optional(),
    recommendedCountry: text(80),
    recommendedProgram: text(160),
    notes: text(3000),
    /** Move a lead that is still at New / Contacted / Interested to "Profile assessment". */
    advanceStage: z.boolean().optional(),
  })
  .strict();

const boardSchema = z.object({
  pipeline: z.enum(LEAD_PIPELINES).default('STUDENT'),
  assignedTo: z.union([objectId, z.literal('me'), z.literal('none')]).optional(),
  source: z.enum(['website', 'meta', 'social', 'manual']).optional(),
  search: z.string().max(100).optional(),
});

/** Date range used by reports and the team page. Defaults to the last 30 days. */
const rangeSchema = z
  .object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  })
  .transform(({ from, to }) => {
    const end = to ? new Date(to) : new Date();
    // A plain date ("2026-12-04") means the whole of that day.
    if (to && end.getUTCHours() === 0 && end.getUTCMinutes() === 0) end.setUTCHours(23, 59, 59, 999);
    const start = from ?? new Date(end.getTime() - 29 * 86_400_000);
    if (!from) start.setHours(0, 0, 0, 0);
    return { from: start, to: end };
  })
  .refine((range) => range.from <= range.to, { message: 'The start date must be before the end date.', path: ['from'] })
  .refine((range) => range.to.getTime() - range.from.getTime() <= 3 * 366 * 86_400_000, { message: 'Choose a range of three years or less.', path: ['from'] });

const reportSchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  pipeline: z.enum(LEAD_PIPELINES).optional(),
  source: z.enum(['website', 'meta', 'social', 'manual']).optional(),
  /** The viewer's UTC offset, so days and months are counted in their time zone. */
  tz: z.string().regex(/^[+-]\d{2}:\d{2}$/).default('+00:00'),
});

export const reassignSchema = z
  .object({
    from: objectId,
    to: objectId.nullable(),
    /** Open leads only (default), or every lead including converted and lost ones. */
    include: z.enum(['open', 'all']).default('open'),
  })
  .refine((value) => value.from !== value.to, { message: 'Choose a different person to move the leads to.', path: ['to'] });

const CLOSED: LeadStatus[] = ['CONVERTED', 'LOST'];
const BOARD_CARDS_PER_STAGE = 40;
const EXPORT_LIMIT = 5000;
const DAY = 86_400_000;

function name(person: { firstName?: string | null; lastName?: string | null } | null | undefined): string {
  return person ? `${person.firstName ?? ''} ${person.lastName ?? ''}`.trim() : '';
}

function pipelineFilter(pipeline: LeadPipeline): Record<string, unknown> {
  // Older leads have no pipeline: they count as student leads.
  return pipeline === 'STUDENT' ? { pipeline: { $ne: 'TOURIST' } } : { pipeline };
}

/** Parses ?from&to, failing with a message people can act on (not the generic "invalid data"). */
function parseDateRange(input: unknown) {
  const result = rangeSchema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new AppError(issue?.code === 'custom' ? issue.message : 'Choose a valid start and end date.', 400);
  }
  return result.data;
}

function parseRange(request: Request) {
  const query = reportSchema.parse(request.query);
  return { ...query, ...parseDateRange({ from: query.from, to: query.to }) };
}

/** Filter for leads created in the range, limited to the person's own leads where needed. */
function reportMatch(request: Request, range: ReturnType<typeof parseRange>): Record<string, unknown> {
  const and: Record<string, unknown>[] = [{ createdAt: { $gte: range.from, $lte: range.to } }];
  const own = ownMatch(request);
  if (own['$or']) and.push(own);
  if (range.pipeline) and.push(pipelineFilter(range.pipeline));
  if (range.source) and.push(sourceFilter(range.source));
  return { $and: and };
}

const convertedCount = { $sum: { $cond: [{ $eq: ['$status', 'CONVERTED'] }, 1, 0] } };
const lostCount = { $sum: { $cond: [{ $eq: ['$status', 'LOST'] }, 1, 0] } };

/** Quote a CSV cell; cells that a spreadsheet would run as a formula get a leading apostrophe. */
export function csvCell(value: unknown): string {
  let cell = value === undefined || value === null ? '' : value instanceof Date ? value.toISOString() : String(value);
  const phoneLike = /^[+-][\d\s()-]+$/.test(cell);
  if (/^[=+\-@\t\r]/.test(cell) && !phoneLike) cell = `'${cell}`;
  return /[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

async function activeLeadStaff(id: string) {
  const user = await User.findOne({ _id: id, isActive: true }).select('firstName lastName role').lean();
  if (!user || !hasPermission(user.role, 'lead.read')) throw new AppError('Choose an active staff member who works with leads.', 400);
  return user;
}

export function registerWorkspaceRoutes(router: Router): void {
  /* ---------------- Profile assessment on the lead ---------------- */

  router.put('/leads/:id/assessment', requirePermission('lead.update'), async (request, response, next) => {
    try {
      const { advanceStage, ...input } = leadAssessmentSchema.parse(request.body);
      const lead = await findOwnLead(request);
      const totalScore = Object.values(input.scores).reduce((sum, value) => sum + value, 0);
      const suitability = assessmentSuitability(totalScore);
      const first = !lead.assessment;
      lead.set('assessment', { ...input, totalScore, suitability, assessedBy: request.auth!.userId, assessedAt: new Date() });
      const from = lead.status as LeadStatus;
      const pipeline = (lead.pipeline as LeadPipeline | undefined) ?? 'STUDENT';
      if (advanceStage && pipeline === 'STUDENT' && ['NEW', 'CONTACTED', 'QUALIFIED'].includes(from)) lead.status = 'PROFILE_ASSESSMENT';
      await lead.save();
      await activity(lead._id, request.auth!.userId, first ? 'ASSESSMENT_SAVED' : 'ASSESSMENT_UPDATED', { totalScore, suitability });
      if (lead.status !== from) await activity(lead._id, request.auth!.userId, 'STATUS_CHANGED', { from, to: lead.status });
      await lead.populate([{ path: 'assignedTo', select: 'firstName lastName email role' }, { path: 'assessment.assessedBy', select: 'firstName lastName' }]);
      response.json(lead);
    } catch (error) { next(error); }
  });

  /* ---------------- Sales pipeline board ---------------- */

  router.get('/board', requirePermission('lead.read'), async (request, response, next) => {
    try {
      const query = boardSchema.parse(request.query);
      const and: Record<string, unknown>[] = [pipelineFilter(query.pipeline)];
      const own = ownFilter(request);
      if (own['$or']) and.push(own);
      if (query.source) and.push(sourceFilter(query.source));
      if (query.assignedTo === 'me') and.push({ assignedTo: request.auth!.userId });
      else if (query.assignedTo === 'none') and.push({ assignedTo: { $exists: false } });
      else if (query.assignedTo) and.push({ assignedTo: query.assignedTo });
      if (query.search?.trim()) {
        and.push(wordSearch(query.search, ['firstName', 'lastName', 'phone', 'email', 'meta.campaignName', 'inquiry.destination']));
      }
      const columns = await Promise.all(
        PIPELINE_STAGES[query.pipeline].map(async (status) => {
          const filter = { $and: [...and, { status }] };
          const [count, leads] = await Promise.all([
            Lead.countDocuments(filter),
            Lead.find(filter)
              .select('firstName lastName phone email source pipeline status interestedService inquiry.destination meta.platform meta.campaignName assignedTo nextFollowUpAt assessment.totalScore assessment.suitability lostReason createdAt updatedAt')
              .populate('assignedTo', 'firstName lastName')
              .sort({ updatedAt: -1 })
              .limit(BOARD_CARDS_PER_STAGE)
              .lean(),
          ]);
          return { status, label: STATUS_LABELS[status], count, leads };
        }),
      );
      response.json({ pipeline: query.pipeline, columns, limit: BOARD_CARDS_PER_STAGE });
    } catch (error) { next(error); }
  });

  /* ---------------- Counsellor workload ---------------- */

  router.get('/team', requirePermission('lead.assign'), async (request, response, next) => {
    try {
      const range = parseDateRange(request.query);
      const now = new Date();
      const inRange = (field: unknown) => ({ $and: [{ $gte: [field, range.from] }, { $lte: [field, range.to] }] });
      const [users, leadRows, followUpRows, doneRows, lastSeenRows, unassignedOpen, connection] = await Promise.all([
        User.find({ isActive: true, role: { $ne: 'CUSTOMER' } }).select('firstName lastName role email').sort({ firstName: 1 }).lean(),
        Lead.aggregate<{ _id: { user: Types.ObjectId; status: LeadStatus }; count: number; created: number; converted: number; lost: number }>([
          { $match: { assignedTo: { $exists: true } } },
          {
            $group: {
              _id: { user: '$assignedTo', status: '$status' },
              count: { $sum: 1 },
              created: { $sum: { $cond: [inRange('$createdAt'), 1, 0] } },
              converted: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'CONVERTED'] }, inRange({ $ifNull: ['$convertedAt', '$updatedAt'] })] }, 1, 0] } },
              lost: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'LOST'] }, inRange('$updatedAt')] }, 1, 0] } },
            },
          },
        ]),
        FollowUp.aggregate<{ _id: Types.ObjectId; open: number; overdue: number }>([
          { $match: { completedAt: { $exists: false } } },
          { $group: { _id: '$assignedTo', open: { $sum: 1 }, overdue: { $sum: { $cond: [{ $lt: ['$dueAt', now] }, 1, 0] } } } },
        ]),
        FollowUp.aggregate<{ _id: Types.ObjectId; done: number }>([
          { $match: { completedAt: { $gte: range.from, $lte: range.to } } },
          { $group: { _id: '$completedBy', done: { $sum: 1 } } },
        ]),
        CrmActivity.aggregate<{ _id: Types.ObjectId; last: Date; actions: number }>([
          { $match: { actorId: { $exists: true }, createdAt: { $gte: new Date(Math.min(range.from.getTime(), now.getTime() - 90 * DAY)) } } },
          { $group: { _id: '$actorId', last: { $max: '$createdAt' }, actions: { $sum: { $cond: [inRange('$createdAt'), 1, 0] } } } },
        ]),
        Lead.countDocuments({ assignedTo: { $exists: false }, status: { $nin: CLOSED } }),
        MetaConnection.findOne({ key: 'default' }).select('autoAssign assignees').lean(),
      ]);
      const rotation = new Set((connection?.autoAssign ? connection.assignees ?? [] : []).map(String));
      const members = users
        .filter((user) => hasPermission(user.role, 'lead.read'))
        .map((user) => {
          const id = String(user._id);
          const rows = leadRows.filter((row) => String(row._id.user) === id);
          const stages = Object.fromEntries(rows.map((row) => [row._id.status, row.count])) as Partial<Record<LeadStatus, number>>;
          const total = rows.reduce((sum, row) => sum + row.count, 0);
          const convertedTotal = stages.CONVERTED ?? 0;
          const followUps = followUpRows.find((row) => String(row._id) === id);
          const seen = lastSeenRows.find((row) => String(row._id) === id);
          return {
            _id: id,
            firstName: user.firstName,
            lastName: user.lastName,
            role: user.role,
            inRotation: rotation.has(id),
            total,
            open: total - convertedTotal - (stages.LOST ?? 0),
            stages,
            convertedTotal,
            conversionRate: total ? Math.round((convertedTotal / total) * 1000) / 10 : 0,
            period: {
              newLeads: rows.reduce((sum, row) => sum + row.created, 0),
              converted: rows.reduce((sum, row) => sum + row.converted, 0),
              lost: rows.reduce((sum, row) => sum + row.lost, 0),
              followUpsDone: doneRows.find((row) => String(row._id) === id)?.done ?? 0,
              actions: seen?.actions ?? 0,
            },
            followUps: { open: followUps?.open ?? 0, overdue: followUps?.overdue ?? 0 },
            lastActivityAt: seen?.last,
          };
        })
        // People who have never had a lead and aren't in the rotation are noise.
        .filter((member) => member.total > 0 || member.inRotation || ['EDUCATION_COUNSELLOR', 'SENIOR_EDUCATION_COUNSELLOR'].includes(member.role))
        .sort((a, b) => b.open - a.open || a.firstName.localeCompare(b.firstName));
      response.json({ from: range.from, to: range.to, unassignedOpen, autoAssign: Boolean(connection?.autoAssign), members });
    } catch (error) { next(error); }
  });

  /** Move one person's leads (and their open follow-ups) to someone else, e.g. when they leave. */
  router.post('/team/reassign', requirePermission('lead.assign'), async (request, response, next) => {
    try {
      const input = reassignSchema.parse(request.body);
      const target = input.to ? await activeLeadStaff(input.to) : null;
      const filter: Record<string, unknown> = { assignedTo: new Types.ObjectId(input.from) };
      if (input.include === 'open') filter['status'] = { $nin: CLOSED };
      const leads = await Lead.find(filter).select('_id').lean();
      if (!leads.length) {
        response.json({ moved: 0 });
        return;
      }
      const ids = leads.map((lead) => lead._id);
      await Lead.updateMany({ _id: { $in: ids } }, input.to ? { $set: { assignedTo: input.to } } : { $unset: { assignedTo: 1 } });
      if (input.to) await FollowUp.updateMany({ leadId: { $in: ids }, completedAt: { $exists: false } }, { assignedTo: input.to });
      // Conversations go with their leads, and so do the person's other open conversations.
      await Conversation.updateMany({ $or: [{ leadId: { $in: ids } }, { assignedTo: input.from, status: 'OPEN' }] }, input.to ? { $set: { assignedTo: input.to } } : { $unset: { assignedTo: 1 } });
      await CrmActivity.insertMany(
        ids.map((leadId) => ({
          leadId,
          actorId: request.auth!.userId,
          action: input.to ? 'LEAD_ASSIGNED' : 'LEAD_UNASSIGNED',
          details: { from: input.from, to: input.to ?? undefined, name: target ? name(target) : undefined, bulk: true },
        })),
      );
      response.json({ moved: ids.length });
    } catch (error) { next(error); }
  });

  /* ---------------- Reports ---------------- */

  router.get('/reports', requirePermission('lead.read'), requirePermission('report.view'), async (request, response, next) => {
    try {
      const range = parseRange(request);
      const match = reportMatch(request, range);
      const funnelPipeline = range.pipeline ?? 'STUDENT';
      const days = (range.to.getTime() - range.from.getTime()) / DAY;
      const unit = days <= 62 ? 'day' : 'month';
      const format = unit === 'day' ? '%Y-%m-%d' : '%Y-%m';
      const timezone = range.tz;
      const offsetMs = (range.tz.startsWith('-') ? -1 : 1) * (Number(range.tz.slice(1, 3)) * 60 + Number(range.tz.slice(4, 6))) * 60_000;
      const own = ownMatch(request);
      const conversionMatch: Record<string, unknown> = { status: 'CONVERTED', convertedAt: { $gte: range.from, $lte: range.to }, ...(own['$or'] ? own : {}) };
      if (range.pipeline) Object.assign(conversionMatch, pipelineFilter(range.pipeline));
      if (range.source) Object.assign(conversionMatch, sourceFilter(range.source));
      const group = (key: unknown) => ({ $group: { _id: key, total: { $sum: 1 }, converted: convertedCount, lost: lostCount } });

      const [summary, bySource, byCampaign, byCounsellor, byDestination, byStage, lostReasons, suitability, createdTrend, convertedTrend, convertTimes, responseTimes] = await Promise.all([
        Lead.aggregate<{ total: number; converted: number; lost: number; assessed: number; unassigned: number }>([
          { $match: match },
          { $group: { _id: null, total: { $sum: 1 }, converted: convertedCount, lost: lostCount, assessed: { $sum: { $cond: [{ $ifNull: ['$assessment.totalScore', false] }, 1, 0] } }, unassigned: { $sum: { $cond: [{ $ifNull: ['$assignedTo', false] }, 0, 1] } } } },
        ]),
        Lead.aggregate([{ $match: match }, group('$source'), { $sort: { total: -1 } }, { $limit: 12 }]),
        Lead.aggregate([{ $match: { $and: [match, { 'meta.campaignName': { $type: 'string' } }] } }, group('$meta.campaignName'), { $sort: { total: -1 } }, { $limit: 15 }]),
        Lead.aggregate([
          { $match: match },
          group('$assignedTo'),
          { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user', pipeline: [{ $project: { firstName: 1, lastName: 1 } }] } },
          { $sort: { total: -1 } },
          { $limit: 30 },
        ]),
        Lead.aggregate([{ $match: { $and: [match, { 'inquiry.destination': { $type: 'string', $ne: '' } }] } }, group('$inquiry.destination'), { $sort: { total: -1 } }, { $limit: 10 }]),
        Lead.aggregate<{ _id: LeadStatus; count: number }>([{ $match: { $and: [match, pipelineFilter(funnelPipeline)] } }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
        Lead.aggregate<{ _id: string; count: number }>([{ $match: { $and: [match, { status: 'LOST' }] } }, { $group: { _id: { $ifNull: ['$lostReason', 'No reason given'] }, count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 8 }]),
        Lead.aggregate<{ _id: string; count: number }>([{ $match: { $and: [match, { 'assessment.suitability': { $type: 'string' } }] } }, { $group: { _id: '$assessment.suitability', count: { $sum: 1 } } }]),
        Lead.aggregate<{ _id: string; count: number }>([{ $match: match }, { $group: { _id: { $dateToString: { format, date: '$createdAt', timezone } }, count: { $sum: 1 } } }]),
        Lead.aggregate<{ _id: string; count: number }>([{ $match: conversionMatch }, { $group: { _id: { $dateToString: { format, date: '$convertedAt', timezone } }, count: { $sum: 1 } } }]),
        Lead.aggregate<{ days: number }>([
          { $match: { $and: [match, { status: 'CONVERTED', convertedAt: { $type: 'date' } }] } },
          { $project: { _id: 0, days: { $divide: [{ $subtract: ['$convertedAt', '$createdAt'] }, DAY] } } },
        ]),
        // Speed to lead: hours from the enquiry to the first thing a staff member did on it.
        Lead.aggregate<{ hours: number | null }>([
          { $match: match },
          { $limit: 3000 },
          {
            $lookup: {
              from: 'crmactivities',
              let: { lead: '$_id' },
              pipeline: [
                { $match: { $expr: { $eq: ['$leadId', '$$lead'] }, actorId: { $exists: true }, action: { $in: ['STATUS_CHANGED', 'NOTE_ADDED', 'FOLLOW_UP_CREATED', 'FOLLOW_UP_DONE', 'ASSESSMENT_SAVED', 'LEAD_CONVERTED'] } } },
                { $sort: { createdAt: 1 } },
                { $limit: 1 },
                { $project: { createdAt: 1 } },
              ],
              as: 'first',
            },
          },
          { $project: { _id: 0, hours: { $cond: [{ $gt: [{ $size: '$first' }, 0] }, { $divide: [{ $subtract: [{ $first: '$first.createdAt' }, '$createdAt'] }, 3_600_000] }, null] } } },
        ]),
      ]);

      // Fill every day / month in the range so the trend has no gaps.
      const buckets: string[] = [];
      // Walk the range in the viewer's local calendar (UTC fields of a shifted date).
      const cursor = new Date(range.from.getTime() + offsetMs);
      const last = new Date(range.to.getTime() + offsetMs);
      if (unit === 'month') cursor.setUTCDate(1);
      cursor.setUTCHours(0, 0, 0, 0);
      while (cursor <= last && buckets.length < 400) {
        buckets.push(unit === 'day' ? cursor.toISOString().slice(0, 10) : cursor.toISOString().slice(0, 7));
        if (unit === 'day') cursor.setUTCDate(cursor.getUTCDate() + 1);
        else cursor.setUTCMonth(cursor.getUTCMonth() + 1);
      }
      const trend = buckets.map((bucket) => ({
        bucket,
        created: createdTrend.find((row) => row._id === bucket)?.count ?? 0,
        converted: convertedTrend.find((row) => row._id === bucket)?.count ?? 0,
      }));

      // Funnel: leads now at or past each stage (lost leads are reported separately).
      const stages = PIPELINE_STAGES[funnelPipeline].filter((stage) => stage !== 'LOST');
      const countAt = (stage: LeadStatus) => byStage.find((row) => row._id === stage)?.count ?? 0;
      const funnel = stages.map((stage, index) => ({
        status: stage,
        label: STATUS_LABELS[stage],
        now: countAt(stage),
        reached: stages.slice(index).reduce((sum, later) => sum + countAt(later), 0),
      }));

      const totals = summary[0] ?? { total: 0, converted: 0, lost: 0, assessed: 0, unassigned: 0 };
      const responded = responseTimes.map((row) => row.hours).filter((hours): hours is number => hours !== null && hours >= 0);
      const rate = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);
      const shape = (rows: { _id: unknown; total: number; converted: number; lost: number }[], key: string) =>
        rows.map((row) => ({ [key]: row._id ?? 'Unknown', total: row.total, converted: row.converted, lost: row.lost, open: row.total - row.converted - row.lost, conversionRate: rate(row.converted, row.total) }));

      response.json({
        from: range.from,
        to: range.to,
        unit,
        pipeline: range.pipeline ?? null,
        summary: {
          ...totals,
          open: totals.total - totals.converted - totals.lost,
          conversionRate: rate(totals.converted, totals.total),
          conversionsInPeriod: convertedTrend.reduce((sum, row) => sum + row.count, 0),
          avgDaysToConvert: convertTimes.length ? Math.round((convertTimes.reduce((sum, row) => sum + row.days, 0) / convertTimes.length) * 10) / 10 : null,
          medianHoursToFirstResponse: median(responded) === null ? null : Math.round(median(responded)! * 10) / 10,
          respondedRate: rate(responded.length, responseTimes.length),
        },
        trend,
        funnel,
        funnelPipeline,
        lost: countAt('LOST'),
        bySource: shape(bySource, 'source'),
        byCampaign: shape(byCampaign, 'campaign'),
        byCounsellor: (byCounsellor as { _id: unknown; total: number; converted: number; lost: number; user: { firstName: string; lastName?: string }[] }[]).map((row) => ({
          userId: row._id ? String(row._id) : null,
          name: row._id ? name(row.user[0]) || 'Former staff member' : 'Unassigned',
          total: row.total,
          converted: row.converted,
          lost: row.lost,
          open: row.total - row.converted - row.lost,
          conversionRate: rate(row.converted, row.total),
        })),
        byDestination: shape(byDestination, 'destination'),
        lostReasons: lostReasons.map((row) => ({ reason: row._id, count: row.count })),
        suitability: { HIGH: 0, MEDIUM: 0, LOW: 0, ...Object.fromEntries(suitability.map((row) => [row._id, row.count])) },
      });
    } catch (error) { next(error); }
  });

  router.get('/reports/export.csv', requirePermission('lead.read'), requirePermission('report.export'), async (request: Request, response: Response, next) => {
    try {
      const range = parseRange(request);
      const leads = await Lead.find(reportMatch(request, range))
        .select('-meta.answers')
        .populate('assignedTo', 'firstName lastName')
        .sort({ createdAt: -1 })
        .limit(EXPORT_LIMIT)
        .lean();
      const header = ['Received', 'First name', 'Last name', 'Phone', 'Email', 'Pipeline', 'Stage', 'Source', 'Platform', 'Campaign', 'Ad', 'Form', 'Destination', 'Service', 'Study level', 'Budget', 'Assigned to', 'Next follow-up', 'Assessment score', 'Suitability', 'Lost reason', 'Converted at'];
      const rows = leads.map((lead) => [
        lead.createdAt,
        lead.firstName,
        lead.lastName,
        lead.phone,
        lead.email,
        lead.pipeline === 'TOURIST' ? 'Tourist visa' : 'Student counselling',
        STATUS_LABELS[lead.status as LeadStatus] ?? lead.status,
        lead.source,
        lead.meta?.platform === 'ig' ? 'Instagram' : lead.meta?.platform ? 'Facebook' : '',
        lead.meta?.campaignName,
        lead.meta?.adName,
        lead.meta?.formName,
        lead.inquiry?.destination,
        lead.interestedService,
        lead.inquiry?.studyLevel,
        lead.budget,
        name(lead.assignedTo as unknown as { firstName?: string; lastName?: string } | undefined),
        lead.nextFollowUpAt,
        lead.assessment?.totalScore,
        lead.assessment?.suitability,
        lead.lostReason,
        lead.convertedAt,
      ]);
      const csv = [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
      const stamp = (date: Date) => date.toISOString().slice(0, 10);
      response.setHeader('Content-Type', 'text/csv; charset=utf-8');
      response.setHeader('Content-Disposition', `attachment; filename="globelink-leads-${stamp(range.from)}-to-${stamp(range.to)}.csv"`);
      response.setHeader('Cache-Control', 'no-store');
      // The byte-order mark makes Excel read Bangla names and "–" correctly.
      response.send(`﻿${csv}\r\n`);
    } catch (error) { next(error); }
  });

  /* ---------------- Student file and application tracking ---------------- */

  async function linkedStudent(lead: Awaited<ReturnType<typeof findOwnLead>>) {
    if (lead.studentId) {
      const student = await Student.findById(lead.studentId);
      if (student) return student;
    }
    if (!lead.convertedCustomerId) return null;
    const student = await Student.findOne({ customerId: lead.convertedCustomerId }).sort({ createdAt: 1 });
    if (student && String(lead.studentId ?? '') !== String(student._id)) await Lead.updateOne({ _id: lead._id }, { studentId: student._id });
    return student;
  }

  router.get('/leads/:id/journey', requirePermission('lead.read'), async (request, response, next) => {
    try {
      const lead = await findOwnLead(request);
      const student = await linkedStudent(lead);
      const role = request.auth!.role;
      const converted = lead.status === 'CONVERTED' && Boolean(lead.convertedCustomerId);
      if (!student) {
        response.json({ student: null, converted, canCreate: converted && hasPermission(role, 'student.create') });
        return;
      }
      const summary = { _id: String(student._id), clientId: student.clientId, firstName: student.firstName, lastName: student.lastName, journeyStage: student.journey?.stage, journeyUpdatedAt: student.journey?.updatedAt };
      if (!hasPermission(role, 'student.read')) {
        response.json({ student: summary, converted, canCreate: false, restricted: true });
        return;
      }
      const [applications, visaCases, assessment, counsellor] = await Promise.all([
        Application.find({ studentId: student._id }).select('status deadline submittedAt updatedAt universityId programId intakeId').populate('universityId', 'name').populate('programId', 'name').populate('intakeId', 'name').sort({ updatedAt: -1 }).limit(20).lean(),
        VisaCase.find({ studentId: student._id }).select('status updatedAt referenceNumber countryId').populate('countryId', 'name').sort({ updatedAt: -1 }).limit(10).lean(),
        Assessment.findOne({ studentId: student._id }).select('totalScore suitability assessedAt').lean(),
        student.counsellorId ? User.findById(student.counsellorId).select('firstName lastName').lean() : null,
      ]);
      response.json({
        student: { ...summary, counsellor: counsellor ? name(counsellor) : undefined },
        converted,
        canCreate: false,
        applications: applications.map((application) => ({
          _id: String(application._id),
          status: application.status,
          deadline: application.deadline,
          submittedAt: application.submittedAt,
          updatedAt: application.updatedAt,
          university: (application.universityId as unknown as { name?: string } | null)?.name,
          program: (application.programId as unknown as { name?: string } | null)?.name,
          intake: (application.intakeId as unknown as { name?: string } | null)?.name,
        })),
        visaCases: visaCases.map((visa) => ({ _id: String(visa._id), status: visa.status, updatedAt: visa.updatedAt, referenceNumber: visa.referenceNumber, country: (visa.countryId as unknown as { name?: string } | null)?.name })),
        assessment,
      });
    } catch (error) { next(error); }
  });

  /** Opens a student file for a converted lead, carrying over contact details and the assessment. */
  router.post('/leads/:id/student', requirePermission('student.create'), async (request, response, next) => {
    try {
      const lead = await findOwnLead(request);
      if (lead.status !== 'CONVERTED' || !lead.convertedCustomerId) throw new AppError('Convert the lead to a customer before opening a student file.', 400);
      const existing = await linkedStudent(lead);
      if (existing) {
        response.json({ studentId: String(existing._id), clientId: existing.clientId, created: false });
        return;
      }
      if (!lead.lastName?.trim()) throw new AppError('Add the lead’s last name before opening a student file.', 400);
      // Claim the lead first so two clicks can't open two files.
      const studentId = new Types.ObjectId();
      const claim = await Lead.updateOne({ _id: lead._id, studentId: { $exists: false } }, { $set: { studentId } });
      if (!claim.modifiedCount) throw new AppError('A student file is already being opened for this lead. Refresh in a moment.', 409);
      try {
        const assessment = lead.assessment;
        const campaign = lead.meta?.campaignName ? ` (${lead.meta.campaignName})` : '';
        const student = await Student.create({
          _id: studentId,
          customerId: lead.convertedCustomerId,
          clientId: await allocateClientId(),
          firstName: lead.firstName,
          lastName: lead.lastName,
          email: lead.email,
          mobile: lead.phone,
          educationLevel: lead.inquiry?.currentEducation || assessment?.highestQualification,
          intendedProgram: assessment?.recommendedProgram || lead.inquiry?.studyLevel,
          preferredIntake: lead.inquiry?.intake,
          englishTest: assessment?.englishTest,
          studyGapYears: assessment?.studyGapYears,
          referralSource: `${lead.source}${campaign}`,
          serviceRequired: lead.interestedService ? [lead.interestedService] : [],
          counsellorId: lead.assignedTo ?? request.auth!.userId,
          // The student confirms the declaration themselves in the portal.
          declarationAccepted: false,
          journey: { stage: 'PROFILE_ASSESSMENT', updatedAt: new Date(), updatedBy: request.auth!.userId, history: [{ stage: 'PROFILE_ASSESSMENT', note: 'Student file opened from the Lead Center.', changedBy: request.auth!.userId }] },
        });
        if (assessment?.scores) {
          await Assessment.create({
            studentId: student._id,
            scores: assessment.scores,
            totalScore: assessment.totalScore,
            suitability: assessment.suitability,
            highestQualification: assessment.highestQualification,
            studyGapYears: assessment.studyGapYears,
            visaRefusal: assessment.previousRefusal ?? false,
            recommendedCountryProgram: [assessment.recommendedCountry, assessment.recommendedProgram].filter(Boolean).join(' — ') || undefined,
            counsellorNotes: assessment.notes,
            assessedBy: assessment.assessedBy ?? request.auth!.userId,
            assessedAt: assessment.assessedAt ?? new Date(),
          });
        }
        await activity(lead._id, request.auth!.userId, 'STUDENT_FILE_CREATED', { studentId: String(student._id), clientId: student.clientId });
        response.status(201).json({ studentId: String(student._id), clientId: student.clientId, created: true });
      } catch (error) {
        await Lead.updateOne({ _id: lead._id, studentId }, { $unset: { studentId: 1 } });
        await Student.deleteOne({ _id: studentId });
        throw error;
      }
    } catch (error) { next(error); }
  });
}

