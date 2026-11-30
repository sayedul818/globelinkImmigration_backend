import type { Request, Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { objectId } from '../lib/validation.js';
import { SupportTicket } from '../models/communication.js';
import { Student } from '../models/education.js';
import { User } from '../models/user.js';
import { notifyStudent } from './notify.js';

/* =====================================================================
   Portal messages between students and their counsellor.

   Who sees what:
   - A student sees only their own conversations.
   - Each student has one assigned counsellor (set by an admin or
     manager). New messages go to that counsellor.
   - Counsellors see and answer only conversations assigned to them.
   - Admins and managers (lead.assign) see every conversation, can pick
     up unassigned ones and can reassign them.
   ===================================================================== */

export const COUNSELLOR_ROLES = ['EDUCATION_COUNSELLOR', 'SENIOR_EDUCATION_COUNSELLOR'];
/** Staff who can be assigned to students. */
export const ASSIGNABLE_ROLES = ['EDUCATION_COUNSELLOR', 'SENIOR_EDUCATION_COUNSELLOR', 'EDUCATION_MANAGER', 'SUPER_ADMIN'];
const MANAGER_ROLES = ['SUPER_ADMIN', 'CEO', 'MANAGING_DIRECTOR', 'EDUCATION_MANAGER'];

const isCounsellor = (request: Request) => COUNSELLOR_ROLES.includes(request.auth!.role);
export const isManager = (request: Request) => MANAGER_ROLES.includes(request.auth!.role);

const PEOPLE = 'firstName lastName role';

/** Populates who wrote each message and who the conversation is assigned to. */
function withPeople<T>(query: T): T {
  return (query as unknown as { populate: (path: string | object, select?: string) => unknown })
    .populate('assignedTo', PEOPLE) as unknown as T;
}

async function loadTicket(id: string) {
  return SupportTicket.findById(id)
    .populate('assignedTo', PEOPLE)
    .populate('messages.authorUserId', PEOPLE)
    .populate('studentId', 'firstName lastName clientId email mobile counsellorId');
}

async function studentFor(userId: string) {
  const user = await User.findById(userId).select('studentId').lean();
  if (!user?.studentId) throw new AppError('Messages are available once your counsellor links your student file.', 403);
  const student = await Student.findById(user.studentId).select('counsellorId firstName lastName');
  if (!student) throw new AppError('Student profile was not found.', 404);
  return student;
}

const ticketSchema = z.object({
  subject: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(5000),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).default('NORMAL'),
});
const messageSchema = z.object({ body: z.string().trim().min(1).max(5000) });

export function registerMessagingRoutes(router: Router): void {
  /* ---------- Student ---------- */

  router.get('/tickets', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const student = await studentFor(request.auth!.userId);
      const tickets = await withPeople(SupportTicket.find({ studentId: student._id }))
        .populate('messages.authorUserId', PEOPLE)
        .sort({ updatedAt: -1 });
      response.json(tickets);
    } catch (error) { next(error); }
  });

  router.post('/tickets', requirePermission('portal.ticket.create'), async (request, response, next) => {
    try {
      const student = await studentFor(request.auth!.userId);
      const input = ticketSchema.parse(request.body);
      const ticket = await SupportTicket.create({ ...input, studentId: student._id, assignedTo: student.counsellorId ?? undefined });
      response.status(201).json(await loadTicket(String(ticket._id)));
    } catch (error) { next(error); }
  });

  router.post('/tickets/:id/messages', requirePermission('portal.ticket.create'), async (request, response, next) => {
    try {
      const student = await studentFor(request.auth!.userId);
      const input = messageSchema.parse(request.body);
      const ticket = await SupportTicket.findOne({ _id: objectId.parse(request.params['id']), studentId: student._id });
      if (!ticket) throw new AppError('Conversation was not found.', 404);
      if (['RESOLVED', 'CLOSED'].includes(ticket.status)) throw new AppError('This conversation is closed. Start a new message instead.', 409);
      ticket.messages.push({ authorStudentId: student._id, body: input.body, createdAt: new Date() });
      if (ticket.status === 'WAITING_ON_STUDENT') ticket.status = 'IN_PROGRESS';
      // A reply to an unassigned conversation goes to the student's counsellor.
      if (!ticket.assignedTo && student.counsellorId) ticket.assignedTo = student.counsellorId;
      await ticket.save();
      response.json(await loadTicket(String(ticket._id)));
    } catch (error) { next(error); }
  });

  /* ---------- Staff inbox ---------- */

  const inboxQuery = z.object({
    scope: z.enum(['mine', 'unassigned', 'all']).default('mine'),
    status: z.enum(['OPEN', 'IN_PROGRESS', 'WAITING_ON_STUDENT', 'RESOLVED', 'CLOSED', 'ACTIVE']).optional(),
  });

  router.get('/staff/tickets', requirePermission('support.ticket.manage'), async (request, response, next) => {
    try {
      const query = inboxQuery.parse(request.query);
      const me = new Types.ObjectId(request.auth!.userId);
      // Counsellors only ever see conversations assigned to them.
      const scope = isCounsellor(request) ? 'mine' : query.scope;
      const filter: Record<string, unknown> = {};
      if (scope === 'mine') filter['assignedTo'] = me;
      if (scope === 'unassigned') filter['assignedTo'] = { $exists: false };
      if (query.status === 'ACTIVE') filter['status'] = { $in: ['OPEN', 'IN_PROGRESS', 'WAITING_ON_STUDENT'] };
      else if (query.status) filter['status'] = query.status;
      const [tickets, counts] = await Promise.all([
        withPeople(SupportTicket.find(filter))
          .populate('messages.authorUserId', PEOPLE)
          .populate('studentId', 'firstName lastName clientId email mobile counsellorId')
          .sort({ updatedAt: -1 })
          .limit(200),
        Promise.all([
          SupportTicket.countDocuments({ assignedTo: me, status: { $in: ['OPEN', 'IN_PROGRESS'] } }),
          isCounsellor(request) ? 0 : SupportTicket.countDocuments({ assignedTo: { $exists: false }, status: { $nin: ['RESOLVED', 'CLOSED'] } }),
        ]),
      ]);
      response.json({ data: tickets, scope, canManage: isManager(request), counts: { mineWaiting: counts[0], unassigned: counts[1] } });
    } catch (error) { next(error); }
  });

  /** Counsellors may only work on their own conversations. */
  async function staffTicket(request: Request) {
    const ticket = await SupportTicket.findById(objectId.parse(request.params['id']));
    if (!ticket) throw new AppError('Conversation was not found.', 404);
    if (isCounsellor(request) && String(ticket.assignedTo ?? '') !== request.auth!.userId) {
      throw new AppError('This conversation is assigned to another counsellor.', 403);
    }
    return ticket;
  }

  const updateSchema = z.object({
    status: z.enum(['OPEN', 'IN_PROGRESS', 'WAITING_ON_STUDENT', 'RESOLVED', 'CLOSED']).optional(),
    priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).optional(),
    assignedTo: z.union([objectId, z.null()]).optional(),
  });

  router.patch('/staff/tickets/:id', requirePermission('support.ticket.manage'), async (request, response, next) => {
    try {
      const input = updateSchema.parse(request.body);
      const ticket = await staffTicket(request);
      if (input.assignedTo !== undefined) {
        if (!isManager(request)) throw new AppError('Only an admin or manager can reassign conversations.', 403);
        if (input.assignedTo) {
          const staff = await User.exists({ _id: input.assignedTo, role: { $in: ASSIGNABLE_ROLES }, isActive: true });
          if (!staff) throw new AppError('Choose an active counsellor.', 400);
          ticket.assignedTo = new Types.ObjectId(input.assignedTo);
        } else {
          ticket.set('assignedTo', undefined);
        }
      }
      if (input.status) ticket.status = input.status;
      if (input.priority) ticket.priority = input.priority;
      await ticket.save();
      response.json(await loadTicket(String(ticket._id)));
    } catch (error) { next(error); }
  });

  router.post('/staff/tickets/:id/messages', requirePermission('support.ticket.manage'), async (request, response, next) => {
    try {
      const input = messageSchema.parse(request.body);
      const ticket = await staffTicket(request);
      ticket.messages.push({ authorUserId: new Types.ObjectId(request.auth!.userId), body: input.body, createdAt: new Date() });
      // Whoever answers an unassigned conversation takes it.
      if (!ticket.assignedTo) ticket.assignedTo = new Types.ObjectId(request.auth!.userId);
      if (ticket.status === 'OPEN') ticket.status = 'IN_PROGRESS';
      await ticket.save();
      const author = await User.findById(request.auth!.userId).select('firstName lastName').lean();
      await notifyStudent(ticket.studentId, 'SYSTEM', `New reply from ${author ? `${author.firstName} ${author.lastName}` : 'your counsellor'}`, `Re: ${ticket.subject}`);
      response.json(await loadTicket(String(ticket._id)));
    } catch (error) { next(error); }
  });

  /* ---------- Counsellor assignment ---------- */

  router.get('/staff/counsellors', requirePermission('student.read'), async (_request, response, next) => {
    try {
      const staff = await User.find({ role: { $in: ASSIGNABLE_ROLES }, isActive: true }).select('firstName lastName role email').sort({ firstName: 1 }).lean();
      response.json({ data: staff });
    } catch (error) { next(error); }
  });

  router.patch('/staff/students/:id/counsellor', requirePermission('lead.assign'), async (request, response, next) => {
    try {
      const input = z.object({ counsellorId: z.union([objectId, z.null()]) }).parse(request.body);
      const student = await Student.findById(objectId.parse(request.params['id']));
      if (!student) throw new AppError('Student was not found.', 404);
      let counsellor: { firstName: string; lastName: string } | null = null;
      if (input.counsellorId) {
        counsellor = await User.findOne({ _id: input.counsellorId, role: { $in: ASSIGNABLE_ROLES }, isActive: true }).select('firstName lastName').lean();
        if (!counsellor) throw new AppError('Choose an active counsellor.', 400);
      }
      const previous = student.counsellorId ? String(student.counsellorId) : '';
      student.set('counsellorId', input.counsellorId ? new Types.ObjectId(input.counsellorId) : undefined);
      await student.save({ validateBeforeSave: false });
      // Open conversations move to the new counsellor.
      const open = { studentId: student._id, status: { $nin: ['RESOLVED', 'CLOSED'] } };
      if (input.counsellorId) await SupportTicket.updateMany(open, { $set: { assignedTo: new Types.ObjectId(input.counsellorId) } });
      else await SupportTicket.updateMany(open, { $unset: { assignedTo: 1 } });
      if (counsellor && previous !== input.counsellorId) {
        await notifyStudent(student._id, 'SYSTEM', 'Your counsellor', `${counsellor.firstName} ${counsellor.lastName} is now your counsellor. Send them a message any time.`);
      }
      response.json({ counsellorId: input.counsellorId, counsellor });
    } catch (error) { next(error); }
  });
}
