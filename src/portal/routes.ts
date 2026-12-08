import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { requireAuth, requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { Application, StudentDocument } from '../models/application.js';
import { CustomerProfile } from '../models/crm.js';
import { Expense, Invoice, Payment } from '../models/finance.js';
import { Student } from '../models/education.js';
import { Notification } from '../models/communication.js';
import { User } from '../models/user.js';
import { RefreshToken } from '../models/refresh-token.js';
import { StudentWorkflow } from '../models/student-workflow.js';
import { VisaCase } from '../models/visa.js';
import { JOURNEY_STAGES } from './journey.js';
import { findStudentForUser, grantPortalAccess, portalTypeOf, portalTypeSchema } from './access.js';
import { buildDocumentChecklist, pendingUploadCounts, registerPortalDocumentRoutes } from './documents.js';
import { notifyStudent } from './notify.js';
import { registerMessagingRoutes } from './messaging.js';
import { registerIeltsPortalRoutes } from '../ielts/portal.js';
import { registerIeltsPracticeRoutes } from '../ielts/practice-portal.js';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid identifier.');
const pageSchema = z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) });

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function studentForUser(userId: string) {
  const user = await User.findById(userId);
  if (!user) throw new AppError('User account was not found.', 404);
  if (user.studentId) {
    const linked = await Student.findById(user.studentId);
    if (!linked) throw new AppError('Student profile was not found.', 404);
    return linked;
  }
  const customer = await CustomerProfile.findOne({ email: user.email });
  if (!customer) throw new AppError('Student profile was not found.', 404);
  const student = await Student.findOne({ customerId: customer._id });
  if (!student) throw new AppError('Student profile was not found.', 404);
  return student;
}

export function createPortalRouter(config: AppConfig): Router {
  const router = Router();
  router.use(requireAuth(config));

  router.get('/me', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const student = await studentForUser(request.auth!.userId);
      const customer = await CustomerProfile.findById(student.customerId);
      response.json({ student, customer });
    } catch (error) { next(error); }
  });

  router.get('/dashboard', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const student = await studentForUser(request.auth!.userId);
      const [applications, documents, invoices, payments, notifications] = await Promise.all([
        Application.find({ studentId: student._id }).select('universityId programId status deadline').sort({ deadline: 1 }),
        StudentDocument.find({ studentId: student._id }).select('documentType originalName status createdAt').sort({ createdAt: -1 }),
        Invoice.find({ customerId: student.customerId }).select('invoiceNumber currency totalMinor paidMinor status dueAt').sort({ dueAt: 1 }),
        Invoice.find({ customerId: student.customerId }).distinct('_id').then((ids) => Payment.find({ invoiceId: { $in: ids } }).sort({ receivedAt: -1 }).limit(10)),
        Notification.find({ userId: request.auth!.userId }).sort({ createdAt: -1 }).limit(10),
      ]);
      response.json({ student, applications, documents, invoices, payments, notifications });
    } catch (error) { next(error); }
  });

  /* ---------- Applicant portal: everything this login may see ---------- */

  router.get('/overview', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const userId = request.auth!.userId;
      const user = await User.findById(userId).lean();
      if (!user) throw new AppError('User account was not found.', 404);
      const student = await findStudentForUser(userId);
      const [workflow, visaCases, uploads, notifications] = await Promise.all([
        student ? StudentWorkflow.findOne({ studentId: student._id }).lean() : null,
        student ? VisaCase.find({ studentId: student._id }).populate('countryId', 'name').sort({ updatedAt: -1 }).lean() : [],
        student
          ? StudentDocument.find({ studentId: student._id, uploadedVia: 'PORTAL' })
              .select('checklistItem originalName status reviewNote createdAt sizeBytes')
              .sort({ createdAt: -1 })
              .lean()
          : [],
        Notification.find({ userId: user._id }).select('type title message createdAt readAt').sort({ createdAt: -1 }).limit(8).lean(),
      ]);
      const checklist = student ? buildDocumentChecklist(workflow?.documentChecklist ?? [], uploads) : { items: [], usingSuggestions: false };
      if (student) await student.populate('preferredCountries', 'name');
      const counsellor = student?.counsellorId
        ? await User.findById(student.counsellorId).select('firstName lastName email role').lean()
        : null;
      const receipt = workflow?.moneyReceipt;
      const invoice = workflow?.officialInvoice;
      response.json({
        user: {
          firstName: user.firstName,
          lastName: user.lastName,
          email: user.email,
          mustChangePassword: Boolean(user.mustChangePassword),
        },
        student: student
          ? {
              clientId: student.clientId,
              firstName: student.firstName,
              lastName: student.lastName,
              intendedProgram: student.intendedProgram,
              preferredIntake: student.preferredIntake,
              preferredCountries: (student.preferredCountries as unknown as ({ name?: string } | null)[])
                .map((country) => country?.name)
                .filter(Boolean),
              journey: {
                stage: student.journey?.stage || JOURNEY_STAGES[0],
                note: student.journey?.note ?? '',
                actionRequired: Boolean(student.journey?.actionRequired),
                updatedAt: student.journey?.updatedAt ?? null,
                history: (student.journey?.history ?? [])
                  .map((item) => ({ stage: item.stage, note: item.note, changedAt: item.changedAt }))
                  .reverse(),
              },
            }
          : null,
        // Staff notes on visa cases are internal, so only statuses and dates are shared.
        visaCases: visaCases.map((visa) => ({
          id: String(visa._id),
          country: (visa.countryId as unknown as { name?: string } | null)?.name ?? '',
          status: visa.status,
          referenceNumber: visa.referenceNumber ?? '',
          updatedAt: visa.updatedAt,
          history: (visa.statusHistory ?? []).map((item) => ({ status: item.status, changedAt: item.changedAt })).reverse(),
        })),
        documents: checklist.items,
        documentsSuggested: checklist.usingSuggestions,
        notifications: notifications.map((item) => ({ type: item.type, title: item.title, message: item.message, createdAt: item.createdAt })),
        payments: {
          receipt:
            receipt && (receipt.receiptNumber || receipt.amount)
              ? {
                  receiptNumber: receipt.receiptNumber ?? '',
                  date: receipt.date ?? receipt.receivedAt ?? null,
                  amount: receipt.amount ?? receipt.thisPayment ?? null,
                  currency: receipt.currency || 'BDT',
                  paymentMode: receipt.paymentMode ?? '',
                  paymentReceivedFor: receipt.paymentReceivedFor ?? [],
                  totalFee: receipt.totalFee ?? null,
                  paidToDate: receipt.paidToDate ?? null,
                  balanceDue: receipt.balanceDue ?? null,
                }
              : null,
          invoice:
            invoice && (invoice.invoiceNumber || invoice.total)
              ? {
                  invoiceNumber: invoice.invoiceNumber ?? '',
                  issuedAt: invoice.issuedAt ?? null,
                  dueAt: invoice.dueAt ?? null,
                  currency: invoice.currency || 'BDT',
                  serviceType: invoice.serviceType ?? '',
                  items: (invoice.items ?? []).map((item) => ({ description: item.description ?? '', amount: item.amount ?? null })),
                  total: invoice.total ?? invoice.amount ?? null,
                  amountPaid: invoice.amountPaid ?? null,
                  balanceDue: invoice.balanceDue ?? null,
                }
              : null,
        },
        canMessage: Boolean(student),
        portalType: student ? portalTypeOf(student) : 'VISA',
        counsellor: counsellor ? { firstName: counsellor.firstName, lastName: counsellor.lastName, email: counsellor.email } : null,
      });
    } catch (error) { next(error); }
  });

  router.get('/notifications', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const query = pageSchema.parse(request.query);
      const filter = { userId: request.auth!.userId };
      const skip = (query.page - 1) * query.pageSize;
      const [data, total] = await Promise.all([
        Notification.find(filter).sort({ createdAt: -1 }).skip(skip).limit(query.pageSize),
        Notification.countDocuments(filter),
      ]);
      response.json({ data, pagination: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) } });
    } catch (error) { next(error); }
  });

  router.patch('/notifications/:id/read', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const notification = await Notification.findOneAndUpdate({ _id: request.params['id'], userId: request.auth!.userId }, { readAt: new Date() }, { new: true });
      if (!notification) throw new AppError('Notification was not found.', 404);
      response.json(notification);
    } catch (error) { next(error); }
  });

  registerMessagingRoutes(router);

  registerIeltsPortalRoutes(router);
  registerIeltsPracticeRoutes(router, config);

  registerPortalDocumentRoutes(router, config);

  /* ---------- Staff: student journey and portal access ---------- */

  const staffStudentQuery = z.object({
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    mine: z.enum(['true', 'false']).optional(),
  });

  router.get('/staff/students', requirePermission('student.read'), async (request, response, next) => {
    try {
      const query = staffStudentQuery.parse(request.query);
      const filter: Record<string, unknown> = {};
      if (query.mine === 'true') filter['counsellorId'] = new Types.ObjectId(request.auth!.userId);
      if (query.search) {
        const search = new RegExp(escapeRegex(query.search), 'i');
        filter['$or'] = [{ firstName: search }, { lastName: search }, { email: search }, { mobile: search }, { clientId: search }];
      }
      const pageSize = 25;
      const [students, total] = await Promise.all([
        Student.find(filter).select('clientId firstName lastName email mobile journey counsellorId portalType').populate('counsellorId', 'firstName lastName').sort({ updatedAt: -1 }).skip((query.page - 1) * pageSize).limit(pageSize).lean(),
        Student.countDocuments(filter),
      ]);
      const logins = await User.find({ studentId: { $in: students.map((student) => student._id) }, role: 'CUSTOMER' })
        .select('studentId email isActive mustChangePassword')
        .lean();
      const loginByStudent = new Map(logins.map((login) => [String(login.studentId), login]));
      const pending = await pendingUploadCounts(students.map((student) => student._id));
      response.json({
        data: students.map((student) => {
          const login = loginByStudent.get(String(student._id));
          return {
            ...student,
            portalType: portalTypeOf(student),
            portal: login ? { email: login.email, active: login.isActive, waitingForFirstLogin: Boolean(login.mustChangePassword) } : null,
            pendingUploads: pending.get(String(student._id)) ?? 0,
          };
        }),
        pagination: { page: query.page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
      });
    } catch (error) { next(error); }
  });

  const journeySchema = z.object({
    stage: z.enum(JOURNEY_STAGES),
    note: z.string().trim().max(1000).optional().default(''),
    actionRequired: z.boolean().optional().default(false),
  });

  router.patch('/staff/students/:id/journey', requirePermission('student.update'), async (request, response, next) => {
    try {
      const input = journeySchema.parse(request.body);
      const student = await Student.findById(objectId.parse(request.params['id']));
      if (!student) throw new AppError('Student was not found.', 404);
      const changedAt = new Date();
      const previous = student.journey;
      const history = (previous?.history ?? []).map((item) => ({ stage: item.stage, note: item.note, changedAt: item.changedAt, changedBy: item.changedBy }));
      if (previous?.stage !== input.stage || (previous?.note ?? '') !== input.note) {
        history.push({ stage: input.stage, note: input.note, changedAt, changedBy: new Types.ObjectId(request.auth!.userId) });
      }
      student.set('journey', {
        stage: input.stage,
        note: input.note,
        actionRequired: input.actionRequired,
        updatedAt: changedAt,
        updatedBy: request.auth!.userId,
        history: history.slice(-50),
      });
      await student.save({ validateBeforeSave: false });
      if (previous?.stage !== input.stage) {
        const label = input.stage.replaceAll('_', ' ').toLowerCase();
        await notifyStudent(student._id, 'APPLICATION_UPDATE', 'Your journey moved forward', `You are now at: ${label}.${input.note ? ` ${input.note}` : ''}`);
      } else if (input.actionRequired && input.note) {
        await notifyStudent(student._id, 'APPLICATION_UPDATE', 'Action needed', input.note);
      }
      response.json({ journey: student.journey });
    } catch (error) { next(error); }
  });

  const accessSchema = z.object({ portalType: portalTypeSchema.optional() }).default({});

  /** Creates the student's portal login (or a new temporary password) and sets what their portal shows. */
  router.post('/staff/students/:id/access', requirePermission('student.update'), async (request, response, next) => {
    try {
      const { portalType } = accessSchema.parse(request.body ?? {});
      const student = await Student.findById(objectId.parse(request.params['id']));
      if (!student) throw new AppError('Student was not found.', 404);
      const credentials = await grantPortalAccess(student);
      if (portalType && portalType !== student.portalType) await Student.updateOne({ _id: student._id }, { $set: { portalType } });
      response.status(201).json({ ...credentials, portalType: portalType ?? portalTypeOf(student) });
    } catch (error) { next(error); }
  });

  /** Changes what the student's portal shows, without touching their password. */
  router.patch('/staff/students/:id/portal-type', requirePermission('student.update'), async (request, response, next) => {
    try {
      const portalType = portalTypeSchema.parse(request.body?.portalType);
      const student = await Student.findByIdAndUpdate(objectId.parse(request.params['id']), { $set: { portalType } }, { new: true }).select('portalType');
      if (!student) throw new AppError('Student was not found.', 404);
      response.json({ portalType });
    } catch (error) { next(error); }
  });

  router.delete('/staff/students/:id/access', requirePermission('student.update'), async (request, response, next) => {
    try {
      const login = await User.findOne({ studentId: objectId.parse(request.params['id']), role: 'CUSTOMER' });
      if (!login) throw new AppError('This student does not have portal access.', 404);
      login.isActive = false;
      await login.save();
      await RefreshToken.updateMany({ userId: login._id, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
      response.status(204).end();
    } catch (error) { next(error); }
  });

  return router;
}
