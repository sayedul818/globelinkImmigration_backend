import { Router, type Request } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { hasPermission, requireAuth, requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { isOwnLeadsOnly } from '../crm/shared.js';
import { Consultation, FollowUp } from '../models/crm.js';
import { Conversation } from '../models/inbox.js';
import { MARKETING_CHANNELS, MARKETING_EVENT_STATUSES, MARKETING_EVENT_TYPES, MarketingEvent } from '../models/marketing.js';
import { User } from '../models/user.js';

/* =====================================================================
   Marketing calendar and the "Today in Marketing" feed for the
   workspace home. Everyone in marketing sees the team calendar; people
   change their own items (managers change any). Follow-ups and
   consultations are shown read-only, scoped like the CRM.
   ===================================================================== */

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid identifier.');
const text = (max: number) => z.string().trim().max(max);
const link = z.union([z.literal(''), z.string().trim().max(2000).refine((value) => /^https?:\/\/\S+$/i.test(value), 'Use a full link starting with https://')]).optional();
const DAY = 86_400_000;
const PEOPLE = 'firstName lastName role';
const MARKETING_ROLES = ['SUPER_ADMIN', 'CEO', 'MANAGING_DIRECTOR', 'MARKETING_MANAGER', 'MARKETING_EXECUTIVE', 'MARKETING_INTERN'];

const eventInput = z.object({
  title: text(200).min(1, 'Give it a title.'),
  type: z.enum(MARKETING_EVENT_TYPES).default('SOCIAL_POST'),
  channels: z.array(z.enum(MARKETING_CHANNELS)).max(MARKETING_CHANNELS.length).default([]),
  status: z.enum(MARKETING_EVENT_STATUSES).default('PLANNED'),
  startAt: z.coerce.date({ message: 'Choose the date.' }),
  endAt: z.union([z.literal(''), z.null(), z.coerce.date()]).optional().transform((value) => (value === '' || value === null ? undefined : value)),
  allDay: z.boolean().default(false),
  description: text(4000).optional(),
  location: text(300).optional(),
  link,
  ownerId: objectId.optional(),
  assigneeIds: z.array(objectId).max(20).default([]),
}).refine((value) => !value.endAt || value.endAt >= value.startAt, { message: 'The end must be after the start.', path: ['endAt'] });

/** Managers (lead.assign) change any item; everyone else their own or ones they are assigned to. */
const managesAll = (request: Request) => hasPermission(request.auth!.role, 'lead.assign');
const me = (request: Request) => request.auth!.userId;

async function checkPeople(ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const found = await User.countDocuments({ _id: { $in: unique }, isActive: true });
  if (found !== unique.length) throw new AppError('Choose people from the team list.', 400);
}

async function eventFor(request: Request, id: unknown) {
  const event = await MarketingEvent.findById(objectId.parse(id));
  if (!event) throw new AppError('This calendar item was not found.', 404);
  const mine = [event.createdBy, event.ownerId, ...event.assigneeIds].some((person) => String(person) === me(request));
  if (!managesAll(request) && !mine) throw new AppError('Only the people on this item or a marketing manager can change it.', 403);
  return event;
}

/** Follow-ups this person should see: their own, or the whole team's for managers. */
const followUpScope = (request: Request) => (managesAll(request) ? {} : { assignedTo: new Types.ObjectId(me(request)) });
/** Consultations: everyone's for people who manage them, otherwise their own. */
const consultationScope = (request: Request) =>
  managesAll(request) || hasPermission(request.auth!.role, 'consultation.manage') ? {} : { counsellorId: new Types.ObjectId(me(request)) };

type Person = { _id?: unknown; firstName?: string | null; lastName?: string | null } | null;
const name = (person: Person) => (person ? `${person.firstName ?? ''} ${person.lastName ?? ''}`.trim() : '');
const leadOf = (value: unknown) => {
  const lead = value as { _id: unknown; firstName?: string; lastName?: string; phone?: string; status?: string } | null;
  return lead ? { _id: lead._id, name: name(lead), phone: lead.phone ?? '', status: lead.status ?? '' } : null;
};

export function createMarketingRouter(config: AppConfig): Router {
  const router = Router();
  router.use(requireAuth(config), requirePermission('marketing.calendar'));

  /** People who can own or be assigned to calendar items. */
  router.get('/team', async (_request, response, next) => {
    try {
      const people = await User.find({ role: { $in: MARKETING_ROLES }, isActive: true }).select(PEOPLE).sort({ firstName: 1 }).lean();
      response.json(people);
    } catch (error) { next(error); }
  });

  /** Everything on the calendar between from and to (at most ~3 months at a time). */
  router.get('/calendar', async (request, response, next) => {
    try {
      const query = z.object({
        from: z.coerce.date(),
        to: z.coerce.date(),
        mine: z.enum(['true', 'false']).default('false'),
      }).parse(request.query);
      if (query.to <= query.from || query.to.getTime() - query.from.getTime() > 100 * DAY) throw new AppError('Choose a range of up to three months.', 400);
      const mineOnly = query.mine === 'true';
      const user = new Types.ObjectId(me(request));
      const people = mineOnly ? { $or: [{ ownerId: user }, { assigneeIds: user }, { createdBy: user }] } : {};
      const [events, followUps, consultations] = await Promise.all([
        MarketingEvent.find({
          ...people,
          startAt: { $lt: query.to },
          $or: [{ endAt: { $gte: query.from } }, { endAt: null, startAt: { $gte: query.from } }],
        })
          .populate('ownerId', PEOPLE)
          .populate('assigneeIds', PEOPLE)
          .sort({ startAt: 1 })
          .lean(),
        hasPermission(request.auth!.role, 'followup.manage')
          ? FollowUp.find({ ...(mineOnly ? { assignedTo: user } : followUpScope(request)), dueAt: { $gte: query.from, $lt: query.to } })
            .populate('leadId', 'firstName lastName phone status')
            .populate('assignedTo', PEOPLE)
            .sort({ dueAt: 1 })
            .limit(500)
            .lean()
          : Promise.resolve([]),
        Consultation.find({ ...(mineOnly ? { counsellorId: user } : consultationScope(request)), scheduledAt: { $gte: query.from, $lt: query.to }, status: { $in: ['SCHEDULED', 'COMPLETED'] } })
          .populate('leadId', 'firstName lastName phone status')
          .populate('counsellorId', PEOPLE)
          .sort({ scheduledAt: 1 })
          .limit(300)
          .lean(),
      ]);
      response.json({
        canManageAll: managesAll(request),
        events,
        followUps: followUps.filter((item) => item.leadId).map((item) => ({
          _id: item._id,
          dueAt: item.dueAt,
          channel: item.channel,
          note: item.note,
          done: Boolean(item.completedAt),
          lead: leadOf(item.leadId),
          assignedTo: name(item.assignedTo as unknown as Person),
        })),
        consultations: consultations.filter((item) => item.leadId).map((item) => ({
          _id: item._id,
          scheduledAt: item.scheduledAt,
          status: item.status,
          notes: item.notes ?? '',
          lead: leadOf(item.leadId),
          counsellor: name(item.counsellorId as unknown as Person),
        })),
      });
    } catch (error) { next(error); }
  });

  router.post('/events', async (request, response, next) => {
    try {
      const input = eventInput.parse(request.body);
      const ownerId = input.ownerId ?? me(request);
      await checkPeople([ownerId, ...input.assigneeIds]);
      const event = await MarketingEvent.create({
        ...input,
        ownerId,
        ...(input.status === 'DONE' ? { completedAt: new Date() } : {}),
        createdBy: me(request),
        updatedBy: me(request),
      });
      await event.populate([{ path: 'ownerId', select: PEOPLE }, { path: 'assigneeIds', select: PEOPLE }]);
      response.status(201).json(event);
    } catch (error) { next(error); }
  });

  router.patch('/events/:id', async (request, response, next) => {
    try {
      const event = await eventFor(request, request.params['id']);
      const input = eventInput.parse(request.body);
      await checkPeople([input.ownerId ?? String(event.ownerId), ...input.assigneeIds]);
      const done = input.status === 'DONE';
      event.set({
        ...input,
        ownerId: input.ownerId ?? event.ownerId,
        endAt: input.endAt ?? undefined,
        completedAt: done ? (event.completedAt ?? new Date()) : undefined,
        updatedBy: me(request),
      });
      await event.save();
      await event.populate([{ path: 'ownerId', select: PEOPLE }, { path: 'assigneeIds', select: PEOPLE }]);
      response.json(event);
    } catch (error) { next(error); }
  });

  /** Quick status change (e.g. "Mark done" from the dashboard). */
  router.patch('/events/:id/status', async (request, response, next) => {
    try {
      const { status } = z.object({ status: z.enum(MARKETING_EVENT_STATUSES) }).parse(request.body);
      const event = await eventFor(request, request.params['id']);
      event.set({ status, completedAt: status === 'DONE' ? (event.completedAt ?? new Date()) : undefined, updatedBy: me(request) });
      await event.save();
      response.json({ status: event.status });
    } catch (error) { next(error); }
  });

  router.delete('/events/:id', async (request, response, next) => {
    try {
      const event = await eventFor(request, request.params['id']);
      await event.deleteOne();
      response.status(204).end();
    } catch (error) { next(error); }
  });

  /**
   * "Today in Marketing": unread inbox conversations, follow-ups to approach
   * (overdue and due today) and calendar items for today and the next 7 days.
   * dayStart is the viewer's local midnight, so "today" matches their clock.
   */
  router.get('/today', async (request, response, next) => {
    try {
      const { dayStart } = z.object({ dayStart: z.coerce.date().optional() }).parse(request.query);
      const now = new Date();
      const today = dayStart && Math.abs(dayStart.getTime() - now.getTime()) < 2 * DAY ? dayStart : new Date(new Date(now).setHours(0, 0, 0, 0));
      const tomorrow = new Date(today.getTime() + DAY);
      const weekEnd = new Date(today.getTime() + 8 * DAY);
      const user = new Types.ObjectId(me(request));
      const role = request.auth!.role;

      // Inbox: only for people who can open it (lead.update).
      const inboxAllowed = hasPermission(role, 'lead.update');
      const inboxScope = isOwnLeadsOnly(request) ? { assignedTo: user } : {};
      // Follow-ups: needs followup.manage.
      const followAllowed = hasPermission(role, 'followup.manage');
      const followScope = followUpScope(request);

      const [unread, unassigned, mineOpen, conversations, overdue, dueToday, upcoming, followItems, events, lateEvents, assignedNew, consultations] = await Promise.all([
        inboxAllowed ? Conversation.countDocuments({ ...inboxScope, status: 'OPEN', unreadCount: { $gt: 0 } }) : 0,
        inboxAllowed && !isOwnLeadsOnly(request) ? Conversation.countDocuments({ status: 'OPEN', assignedTo: null }) : 0,
        inboxAllowed ? Conversation.countDocuments({ status: 'OPEN', assignedTo: user }) : 0,
        inboxAllowed
          ? Conversation.find({ ...inboxScope, status: 'OPEN', unreadCount: { $gt: 0 } })
            .select('platform contact unreadCount lastMessageText lastMessageAt assignedTo leadId')
            .populate('assignedTo', PEOPLE)
            .sort({ lastMessageAt: -1 })
            .limit(6)
            .lean()
          : [],
        followAllowed ? FollowUp.countDocuments({ ...followScope, completedAt: { $exists: false }, dueAt: { $lt: today } }) : 0,
        followAllowed ? FollowUp.countDocuments({ ...followScope, completedAt: { $exists: false }, dueAt: { $gte: today, $lt: tomorrow } }) : 0,
        followAllowed ? FollowUp.countDocuments({ ...followScope, completedAt: { $exists: false }, dueAt: { $gte: tomorrow, $lt: weekEnd } }) : 0,
        followAllowed
          ? FollowUp.find({ ...followScope, completedAt: { $exists: false }, dueAt: { $lt: tomorrow } })
            .populate('leadId', 'firstName lastName phone status')
            .populate('assignedTo', PEOPLE)
            .sort({ dueAt: 1 })
            .limit(8)
            .lean()
          : [],
        MarketingEvent.find({
          status: { $ne: 'CANCELLED' },
          startAt: { $lt: weekEnd },
          $or: [{ endAt: { $gte: today } }, { endAt: null, startAt: { $gte: today } }],
        })
          .populate('ownerId', PEOPLE)
          .sort({ startAt: 1 })
          .limit(12)
          .lean(),
        // Planned items whose day has passed but were never marked done.
        MarketingEvent.find({
          status: { $in: ['PLANNED', 'IN_PROGRESS'] },
          $or: [{ endAt: { $lt: today } }, { endAt: null, startAt: { $lt: today } }],
          ...(managesAll(request) ? {} : { $and: [{ $or: [{ ownerId: user }, { assigneeIds: user }, { createdBy: user }] }] }),
        })
          .populate('ownerId', PEOPLE)
          .sort({ startAt: -1 })
          .limit(5)
          .lean(),
        // Put on your plate by someone else in the last 7 days.
        MarketingEvent.countDocuments({
          $or: [{ ownerId: user }, { assigneeIds: user }],
          createdBy: { $ne: user },
          createdAt: { $gte: new Date(now.getTime() - 7 * DAY) },
          status: { $in: ['PLANNED', 'IN_PROGRESS'] },
        }),
        Consultation.find({ ...consultationScope(request), status: 'SCHEDULED', scheduledAt: { $gte: today, $lt: tomorrow } })
          .populate('leadId', 'firstName lastName phone status')
          .populate('counsellorId', PEOPLE)
          .sort({ scheduledAt: 1 })
          .limit(6)
          .lean(),
      ]);

      const shapeEvent = (event: (typeof events)[number]) => ({
        _id: event._id,
        title: event.title,
        type: event.type,
        status: event.status,
        channels: event.channels,
        startAt: event.startAt,
        endAt: event.endAt ?? null,
        allDay: event.allDay,
        owner: name(event.ownerId as unknown as Person),
        mine: [(event.ownerId as unknown as Person)?._id, ...event.assigneeIds, event.createdBy].some((id) => String(id) === me(request)),
      });

      response.json({
        inbox: inboxAllowed
          ? {
              unread,
              unassigned,
              mine: mineOpen,
              items: conversations.map((conversation) => ({
                _id: conversation._id,
                platform: conversation.platform,
                contact: conversation.contact?.name || conversation.contact?.username || conversation.contact?.phone || 'Unknown',
                pictureUrl: conversation.contact?.pictureUrl ?? '',
                lastMessageText: conversation.lastMessageText ?? '',
                lastMessageAt: conversation.lastMessageAt ?? null,
                unreadCount: conversation.unreadCount ?? 0,
                assignedTo: name(conversation.assignedTo as unknown as Person),
              })),
            }
          : null,
        followUps: followAllowed
          ? {
              scope: managesAll(request) ? 'team' : 'mine',
              overdue,
              today: dueToday,
              upcoming,
              items: followItems.filter((item) => item.leadId).map((item) => ({
                _id: item._id,
                dueAt: item.dueAt,
                channel: item.channel,
                note: item.note,
                overdue: item.dueAt < today,
                lead: leadOf(item.leadId),
                assignedTo: name(item.assignedTo as unknown as Person),
              })),
            }
          : null,
        calendar: {
          today: events.filter((event) => event.startAt < tomorrow).length + consultations.length,
          week: events.length,
          late: lateEvents.length,
          assignedToYou: assignedNew,
          items: events.map(shapeEvent),
          lateItems: lateEvents.map(shapeEvent),
          consultations: consultations.filter((item) => item.leadId).map((item) => ({
            _id: item._id,
            scheduledAt: item.scheduledAt,
            lead: leadOf(item.leadId),
            counsellor: name(item.counsellorId as unknown as Person),
          })),
        },
      });
    } catch (error) { next(error); }
  });

  return router;
}

