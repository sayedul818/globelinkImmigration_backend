import { Router, type Request, type RequestHandler, type Response } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { requireAuth, requirePermission } from '../auth/middleware.js';
import { hashPassword } from '../auth/security.js';
import { AppError } from '../middleware/error-handler.js';
import { objectId } from '../lib/validation.js';
import { temporaryPassword } from '../portal/journey.js';
import { Counter } from '../models/counter.js';
import { RefreshToken } from '../models/refresh-token.js';
import { EMPLOYMENT_TYPES, USER_ROLES, User } from '../models/user.js';
import { JobApplication, JobPost } from '../models/careers.js';
import { Certificate } from '../models/certificate.js';
import { HrLetter } from '../models/hr-letter.js';
import { Student } from '../models/education.js';
import { Lead } from '../models/crm.js';
import { SupportTicket } from '../models/communication.js';

/* =====================================================================
   HR Management API (/api/v1/hr)
   - GET /overview: the HR dashboard (people, hiring, certificates, letters).
   - /employees: staff directory with HR records, add / edit, deactivate,
     reactivate and reset password.
   Only the super admin can create or change the top roles (super admin,
   CEO, managing director, HR manager); nobody can change their own role
   or deactivate themselves.
   ===================================================================== */

const wrap = (handler: (request: Request, response: Response) => Promise<void>): RequestHandler =>
  (request, response, next) => { handler(request, response).catch(next); };

export const STAFF_ROLES = USER_ROLES.filter((role) => role !== 'CUSTOMER');
export const PROTECTED_ROLES = ['SUPER_ADMIN', 'CEO', 'MANAGING_DIRECTOR', 'HR_MANAGER'];

/** Can this person give an account this role? */
export function canAssignRole(actorRole: string, role: string): boolean {
  if (!(STAFF_ROLES as readonly string[]).includes(role)) return false;
  return actorRole === 'SUPER_ADMIN' || !PROTECTED_ROLES.includes(role);
}

/** Can this person edit or deactivate an account with this role? */
export function canManageAccount(actorRole: string, targetRole: string): boolean {
  if (targetRole === 'CUSTOMER') return false;
  return actorRole === 'SUPER_ADMIN' || !PROTECTED_ROLES.includes(targetRole);
}

const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) => text(max).optional().transform((value) => value || undefined);
const optionalDay = z
  .union([z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid date.'), z.literal(''), z.null()])
  .optional()
  .transform((value) => (value ? new Date(`${value}T00:00:00.000Z`) : undefined));

export const hrProfileSchema = z.object({
  employeeId: optionalText(40),
  designation: optionalText(120),
  department: optionalText(120),
  employmentType: z.union([z.enum(EMPLOYMENT_TYPES), z.literal('')]).optional().transform((value) => value || undefined),
  joiningDate: optionalDay,
  phone: optionalText(40),
  gender: z.union([z.enum(['MALE', 'FEMALE']), z.literal('')]).optional().transform((value) => value || undefined),
  dateOfBirth: optionalDay,
  fatherName: optionalText(120),
  nid: optionalText(40),
  passportNo: optionalText(40),
  salary: optionalText(60),
  address: optionalText(400),
  emergencyContactName: optionalText(120),
  emergencyContactPhone: optionalText(40),
  notes: optionalText(2000),
});

export const employeeInputSchema = z.object({
  firstName: text(80).min(1, 'Enter the first name.'),
  lastName: text(80).min(1, 'Enter the last name.'),
  email: z.string().trim().toLowerCase().email('Enter a valid email address.').max(200),
  role: z.string().trim().min(1),
  password: z.union([z.string().min(8, 'Use at least 8 characters for the password.').max(200), z.literal('')]).optional().transform((value) => value || undefined),
  hrProfile: hrProfileSchema.prefault({}),
});

const EMPLOYEE_FIELDS = 'email firstName lastName role isActive mustChangePassword hrProfile deactivatedAt createdAt updatedAt';
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isDuplicateKey = (error: unknown) => typeof error === 'object' && error !== null && (error as { code?: number }).code === 11000;
const startOfMonth = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
};

/** Next free employee ID like 260013 (two-digit year + four-digit number). */
async function nextEmployeeId(): Promise<string> {
  const year = String(new Date().getUTCFullYear()).slice(-2);
  for (let attempt = 0; attempt < 50; attempt++) {
    const counter = await Counter.findOneAndUpdate({ key: `employee-id-${year}` }, { $inc: { value: 1 } }, { new: true, upsert: true, setDefaultsOnInsert: true });
    const candidate = `${year}${String(counter.value).padStart(4, '0')}`;
    if (!(await User.exists({ 'hrProfile.employeeId': candidate }))) return candidate;
  }
  throw new AppError('Could not create an employee ID. Enter one yourself.', 409);
}

async function assertEmployeeIdFree(employeeId: string | undefined, exceptId?: string) {
  if (!employeeId) return;
  const clash = await User.findOne({ 'hrProfile.employeeId': employeeId, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).select('firstName lastName').lean();
  if (clash) throw new AppError(`Employee ID ${employeeId} is already used by ${clash.firstName} ${clash.lastName}.`, 409);
}

export function createHrRouter(config: AppConfig): Router {
  const router = Router();
  router.use(requireAuth(config));

  /* ---------------- Dashboard ---------------- */

  router.get('/overview', requirePermission('hr.dashboard'), wrap(async (_request, response) => {
    const monthStart = startOfMonth();
    const yearStart = new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1));
    const staff = { role: { $ne: 'CUSTOMER' } };
    const [
      activeStaff,
      inactiveStaff,
      joinedThisMonth,
      byDepartment,
      byRole,
      recentJoiners,
      openJobs,
      applicationsTotal,
      applicationsByStatus,
      applicationsThisMonth,
      recentApplications,
      certificatesValid,
      certificatesRevoked,
      certificatesThisYear,
      recentCertificates,
      nocThisMonth,
      coverThisMonth,
      offerThisMonth,
      lettersTotal,
      recentLetters,
      missingRecords,
    ] = await Promise.all([
      User.countDocuments({ ...staff, isActive: true }),
      User.countDocuments({ ...staff, isActive: false }),
      User.countDocuments({ ...staff, isActive: true, 'hrProfile.joiningDate': { $gte: monthStart } }),
      User.aggregate<{ _id: string | null; count: number }>([
        { $match: { ...staff, isActive: true } },
        { $group: { _id: '$hrProfile.department', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      User.aggregate<{ _id: string; count: number }>([
        { $match: { ...staff, isActive: true } },
        { $group: { _id: '$role', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      User.find({ ...staff, isActive: true }).select('firstName lastName role hrProfile.designation hrProfile.department hrProfile.joiningDate createdAt').sort({ 'hrProfile.joiningDate': -1, createdAt: -1 }).limit(5).lean(),
      JobPost.countDocuments({ status: 'PUBLISHED' }),
      JobApplication.countDocuments({}),
      JobApplication.aggregate<{ _id: string; count: number }>([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      JobApplication.countDocuments({ createdAt: { $gte: monthStart } }),
      JobApplication.find({}).select('firstName lastName jobTitle status createdAt').sort({ createdAt: -1 }).limit(6).lean(),
      Certificate.countDocuments({ status: 'VALID' }),
      Certificate.countDocuments({ status: 'REVOKED' }),
      Certificate.countDocuments({ createdAt: { $gte: yearStart } }),
      Certificate.find({}).select('certificateId studentName position status issueDate createdAt').sort({ createdAt: -1 }).limit(5).lean(),
      HrLetter.countDocuments({ type: 'NOC', createdAt: { $gte: monthStart } }),
      HrLetter.countDocuments({ type: 'COVER_LETTER', createdAt: { $gte: monthStart } }),
      HrLetter.countDocuments({ type: 'OFFER_LETTER', createdAt: { $gte: monthStart } }),
      HrLetter.countDocuments({}),
      HrLetter.find({}).select('type refNumber personName country createdAt').sort({ createdAt: -1 }).limit(5).lean(),
      User.countDocuments({ ...staff, isActive: true, $or: [{ 'hrProfile.designation': { $in: [null, ''] } }, { 'hrProfile.joiningDate': null }] }),
    ]);
    response.json({
      people: {
        active: activeStaff,
        inactive: inactiveStaff,
        joinedThisMonth,
        missingRecords,
        byDepartment: byDepartment.map((item) => ({ department: item._id || 'Not set', count: item.count })),
        byRole: byRole.map((item) => ({ role: item._id, count: item.count })),
        recentJoiners,
      },
      hiring: {
        openJobs,
        applications: applicationsTotal,
        applicationsThisMonth,
        byStatus: Object.fromEntries(applicationsByStatus.map((item) => [item._id, item.count])),
        recentApplications,
      },
      certificates: { valid: certificatesValid, revoked: certificatesRevoked, thisYear: certificatesThisYear, recent: recentCertificates },
      letters: { nocThisMonth, coverThisMonth, offerThisMonth, total: lettersTotal, recent: recentLetters },
    });
  }));

  /* ---------------- Employees ---------------- */

  router.get('/employees', requirePermission('employee.read'), wrap(async (request, response) => {
    const query = z
      .object({
        search: z.string().trim().max(120).optional(),
        role: z.string().trim().max(40).optional(),
        status: z.enum(['active', 'inactive', 'all']).default('all'),
        department: z.string().trim().max(120).optional(),
      })
      .parse(request.query);
    const filter: Record<string, unknown> = { role: query.role && query.role !== 'CUSTOMER' ? query.role : { $ne: 'CUSTOMER' } };
    if (query.status !== 'all') filter['isActive'] = query.status === 'active';
    if (query.department) filter['hrProfile.department'] = query.department;
    if (query.search) {
      const search = new RegExp(escapeRegex(query.search), 'i');
      filter['$or'] = [
        { firstName: search },
        { lastName: search },
        { email: search },
        { 'hrProfile.employeeId': search },
        { 'hrProfile.designation': search },
        { 'hrProfile.phone': search },
      ];
    }
    const [data, departments] = await Promise.all([
      User.find(filter).select(EMPLOYEE_FIELDS).sort({ isActive: -1, firstName: 1 }).lean(),
      User.distinct('hrProfile.department', { role: { $ne: 'CUSTOMER' } }),
    ]);
    response.json({ data, departments: (departments as (string | null)[]).filter(Boolean).sort() });
  }));

  router.get('/employees/:id', requirePermission('employee.read'), wrap(async (request, response) => {
    const employee = await User.findOne({ _id: objectId.parse(request.params['id']), role: { $ne: 'CUSTOMER' } }).select(EMPLOYEE_FIELDS).lean();
    if (!employee) throw new AppError('Employee was not found.', 404);
    response.json(employee);
  }));

  router.post('/employees', requirePermission('employee.create'), wrap(async (request, response) => {
    const input = employeeInputSchema.parse(request.body);
    if (!canAssignRole(request.auth!.role, input.role)) throw new AppError('You cannot give an account this role.', 403);
    const hrProfile = { ...input.hrProfile, employeeId: input.hrProfile.employeeId ?? (await nextEmployeeId()) };
    await assertEmployeeIdFree(hrProfile.employeeId);
    const password = input.password ?? temporaryPassword();
    try {
      const employee = await User.create({
        email: input.email,
        firstName: input.firstName,
        lastName: input.lastName,
        role: input.role,
        hrProfile,
        passwordHash: await hashPassword(password),
        mustChangePassword: !input.password,
      });
      const saved = await User.findById(employee._id).select(EMPLOYEE_FIELDS).lean();
      response.status(201).json({ employee: saved, temporaryPassword: input.password ? undefined : password });
    } catch (error) {
      if (isDuplicateKey(error)) throw new AppError('An account with this email already exists.', 409);
      throw error;
    }
  }));

  router.patch('/employees/:id', requirePermission('employee.update'), wrap(async (request, response) => {
    const id = objectId.parse(request.params['id']);
    const input = employeeInputSchema.omit({ password: true }).partial({ role: true }).parse(request.body);
    const target = await User.findById(id).select('role').lean();
    if (!target || target.role === 'CUSTOMER') throw new AppError('Employee was not found.', 404);
    const actor = request.auth!;
    if (!canManageAccount(actor.role, target.role)) throw new AppError('Only the super admin can edit this account.', 403);
    if (input.role && input.role !== target.role) {
      if (String(id) === actor.userId) throw new AppError('You cannot change your own role.', 403);
      if (!canAssignRole(actor.role, input.role)) throw new AppError('You cannot give an account this role.', 403);
    }
    const withProfile = typeof request.body === 'object' && request.body !== null && 'hrProfile' in request.body;
    if (withProfile) await assertEmployeeIdFree(input.hrProfile.employeeId, id);
    // Empty fields in the HR record are removed.
    const set: Record<string, unknown> = { firstName: input.firstName, lastName: input.lastName, email: input.email, ...(input.role ? { role: input.role } : {}) };
    const unset: Record<string, 1> = {};
    for (const key of withProfile ? Object.keys(hrProfileSchema.shape) : []) {
      const value = (input.hrProfile as Record<string, unknown>)[key];
      if (value === undefined) unset[`hrProfile.${key}`] = 1;
      else set[`hrProfile.${key}`] = value;
    }
    try {
      const employee = await User.findByIdAndUpdate(id, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { new: true, runValidators: true }).select(EMPLOYEE_FIELDS).lean();
      if (input.role && input.role !== target.role) {
        // A new role takes effect at the next sign-in.
        await RefreshToken.updateMany({ userId: id, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
      }
      response.json(employee);
    } catch (error) {
      if (isDuplicateKey(error)) throw new AppError('An account with this email already exists.', 409);
      throw error;
    }
  }));

  async function manageable(request: Request) {
    const id = objectId.parse(request.params['id']);
    const target = await User.findById(id).select('role').lean();
    if (!target || target.role === 'CUSTOMER') throw new AppError('Employee was not found.', 404);
    if (!canManageAccount(request.auth!.role, target.role)) throw new AppError('Only the super admin can change this account.', 403);
    return id;
  }

  router.post('/employees/:id/deactivate', requirePermission('employee.deactivate'), wrap(async (request, response) => {
    const id = await manageable(request);
    if (String(id) === request.auth!.userId) throw new AppError('You cannot deactivate your own account.', 403);
    const employee = await User.findByIdAndUpdate(id, { isActive: false, deactivatedAt: new Date() }, { new: true }).select(EMPLOYEE_FIELDS).lean();
    await RefreshToken.updateMany({ userId: id, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
    response.json(employee);
  }));

  /** Removes an employee for good. Their students, leads and open conversations are released for reassignment. */
  router.delete('/employees/:id', requirePermission('employee.deactivate'), wrap(async (request, response) => {
    const id = await manageable(request);
    if (String(id) === request.auth!.userId) throw new AppError('You cannot delete your own account.', 403);
    const userId = new Types.ObjectId(String(id));
    await Promise.all([
      RefreshToken.deleteMany({ userId }),
      Student.updateMany({ counsellorId: userId }, { $unset: { counsellorId: 1 } }),
      Lead.updateMany({ assignedTo: userId }, { $unset: { assignedTo: 1 } }),
      SupportTicket.updateMany({ assignedTo: userId, status: { $nin: ['RESOLVED', 'CLOSED'] } }, { $unset: { assignedTo: 1 } }),
    ]);
    await User.findByIdAndDelete(userId);
    response.status(204).end();
  }));

  router.post('/employees/:id/reactivate', requirePermission('employee.deactivate'), wrap(async (request, response) => {
    const id = await manageable(request);
    const employee = await User.findByIdAndUpdate(id, { isActive: true, $unset: { deactivatedAt: 1 } }, { new: true }).select(EMPLOYEE_FIELDS).lean();
    response.json(employee);
  }));

  router.post('/employees/:id/reset-password', requirePermission('employee.update'), wrap(async (request, response) => {
    const id = await manageable(request);
    const password = temporaryPassword();
    await User.findByIdAndUpdate(id, { passwordHash: await hashPassword(password), mustChangePassword: true });
    await RefreshToken.updateMany({ userId: new Types.ObjectId(String(id)), revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
    response.json({ temporaryPassword: password });
  }));

  return router;
}
