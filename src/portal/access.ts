import { z } from 'zod';
import { AppError } from '../middleware/error-handler.js';
import { hashPassword } from '../auth/security.js';
import { User } from '../models/user.js';
import { CustomerProfile } from '../models/crm.js';
import { Student } from '../models/education.js';
import { RefreshToken } from '../models/refresh-token.js';
import { temporaryPassword } from './journey.js';

/** What a student's portal shows. A student file without a type is a visa-processing student. */
export const PORTAL_TYPES = ['VISA', 'IELTS', 'BOTH'] as const;
export type PortalType = (typeof PORTAL_TYPES)[number];
export const portalTypeSchema = z.enum(PORTAL_TYPES);

export const portalTypeOf = (student: { portalType?: string | null }): PortalType =>
  (PORTAL_TYPES as readonly string[]).includes(student.portalType ?? '') ? (student.portalType as PortalType) : 'VISA';
export const showsIelts = (type: PortalType) => type === 'IELTS' || type === 'BOTH';
export const showsVisa = (type: PortalType) => type === 'VISA' || type === 'BOTH';

/** Adds IELTS to a portal type (a visa student who joins an IELTS batch sees both). */
export const withIelts = (type: PortalType): PortalType => (type === 'VISA' ? 'BOTH' : type);

/** The student file linked to a portal login, or null if there is none yet. */
export async function findStudentForUser(userId: string) {
  const user = await User.findById(userId);
  if (!user) throw new AppError('User account was not found.', 404);
  if (user.studentId) return Student.findById(user.studentId);
  const customer = await CustomerProfile.findOne({ email: user.email });
  if (!customer) return null;
  return Student.findOne({ customerId: customer._id });
}

type StudentForAccess = { _id: unknown; email?: string | null; firstName: string; lastName: string };

/** Creates the student's portal login, or issues a new temporary password. Staff accounts are never touched. */
export async function grantPortalAccess(student: StudentForAccess) {
  const email = student.email?.trim().toLowerCase();
  if (!email) throw new AppError('Add an email address to this student first. It becomes their portal login.', 400);
  const password = temporaryPassword();
  const passwordHash = await hashPassword(password);
  let login = await User.findOne({ $or: [{ studentId: student._id, role: 'CUSTOMER' }, { email }] }).select('+passwordHash');
  if (login && login.role !== 'CUSTOMER') {
    throw new AppError('This email belongs to a staff account. Use a different email for the student.', 409);
  }
  if (login) {
    // Whoever receives this new password from staff now owns the login.
    login.set({ email, studentId: student._id, passwordHash, isActive: true, mustChangePassword: true });
    await login.save();
    await RefreshToken.updateMany({ userId: login._id, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
  } else {
    login = await User.create({
      email,
      passwordHash,
      firstName: student.firstName,
      lastName: student.lastName,
      role: 'CUSTOMER',
      studentId: student._id,
      mustChangePassword: true,
    });
  }
  return { email, temporaryPassword: password };
}
