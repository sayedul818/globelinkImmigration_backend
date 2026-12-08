import type { RequestHandler } from 'express';
import { AppError } from '../middleware/error-handler.js';
import { verifyAccessToken } from './security.js';
import type { AppConfig } from '../config/env.js';

declare global {
  namespace Express {
    interface Request {
      auth?: { userId: string; email: string; role: string };
    }
  }
}

export function requireAuth(config: AppConfig): RequestHandler {
  return (request, _response, next) => {
    const header = request.header('authorization');
    if (!header?.startsWith('Bearer ')) return next(new AppError('Authentication is required.', 401));
    try {
      const claims = verifyAccessToken(header.slice(7), config);
      request.auth = { userId: claims.sub, email: claims.email, role: claims.role };
      next();
    } catch {
      next(new AppError('The access token is invalid or expired.', 401));
    }
  };
}

export function requireRoles(...roles: string[]): RequestHandler {
  return (request, _response, next) => {
    if (!request.auth || !roles.includes(request.auth.role)) return next(new AppError('You do not have permission to perform this action.', 403));
    next();
  };
}

/** Whether a role has a permission (used by tests and role pickers). */
export function hasPermission(role: string, permission: string): boolean {
  return (rolePermissions[role] ?? []).includes(permission);
}

export function requirePermission(permission: string): RequestHandler {
  return (request, _response, next) => {
    const permissions = rolePermissions[request.auth?.role ?? ''] ?? [];
    if (!permissions.includes(permission)) return next(new AppError('You do not have permission to perform this action.', 403));
    next();
  };
}

/** Allows the request when the role has any one of the permissions. */
export function requireAnyPermission(...permissions: string[]): RequestHandler {
  return (request, _response, next) => {
    const granted = rolePermissions[request.auth?.role ?? ''] ?? [];
    if (!permissions.some((permission) => granted.includes(permission))) return next(new AppError('You do not have permission to perform this action.', 403));
    next();
  };
}

const rolePermissions: Record<string, string[]> = {
  SUPER_ADMIN: ['employee.read', 'employee.create', 'employee.update', 'employee.deactivate', 'role.manage', 'lead.read', 'lead.create', 'lead.update', 'lead.assign', 'lead.convert', 'lead.delete', 'consultation.manage', 'followup.manage', 'country.read', 'country.manage', 'university.read', 'university.manage', 'university.import', 'program.read', 'program.manage', 'scholarship.read', 'scholarship.manage', 'student.read', 'student.create', 'student.update', 'application.read', 'application.create', 'application.update', 'document.read', 'document.upload', 'document.review', 'visa.read', 'visa.create', 'visa.assign', 'visa.update', 'visa.requirement.manage', 'invoice.create', 'invoice.read', 'payment.create', 'payment.read', 'payment.refund', 'expense.create', 'expense.read', 'commission.manage', 'portal.self.read', 'portal.ticket.create', 'support.ticket.manage', 'content.manage', 'media.upload', 'report.view', 'report.export', 'outreach.read', 'outreach.manage', 'careers.read', 'careers.manage', 'certificate.manage', 'hr.letters', 'hr.idcards', 'hr.dashboard', 'integration.manage', 'ielts.manage', 'ielts.teach', 'marketing.calendar'],
  // Executive Management (CEO, MD): see the full system; set below from SUPER_ADMIN.
  CEO: [],
  MANAGING_DIRECTOR: [],
  HR_MANAGER: ['employee.read', 'employee.create', 'employee.update', 'employee.deactivate', 'hr.dashboard', 'careers.read', 'careers.manage', 'certificate.manage', 'hr.letters', 'hr.idcards'],
  EDUCATION_MANAGER: ['lead.read', 'lead.create', 'lead.update', 'lead.assign', 'lead.convert', 'lead.delete', 'consultation.manage', 'followup.manage', 'country.read', 'country.manage', 'university.read', 'university.manage', 'university.import', 'program.read', 'program.manage', 'scholarship.read', 'scholarship.manage', 'student.read', 'student.create', 'student.update', 'application.read', 'application.create', 'application.update', 'document.read', 'document.upload', 'document.review', 'visa.read', 'visa.create', 'visa.assign', 'visa.update', 'visa.requirement.manage', 'invoice.create', 'invoice.read', 'payment.create', 'payment.read', 'expense.read', 'support.ticket.manage', 'content.manage', 'media.upload', 'report.view', 'report.export'],
  // Counsellors (and counselling interns, who share this role) also keep universities and country guides up to date.
  SENIOR_EDUCATION_COUNSELLOR: ['lead.read', 'lead.update', 'followup.manage', 'country.read', 'country.manage', 'university.read', 'university.manage', 'program.read', 'program.manage', 'scholarship.read', 'scholarship.manage', 'guide.manage', 'media.upload', 'student.read', 'student.create', 'student.update', 'application.read', 'application.create', 'application.update', 'document.read', 'document.upload', 'document.review', 'visa.read', 'visa.create', 'visa.update', 'support.ticket.manage', 'report.view'],
  EDUCATION_COUNSELLOR: ['lead.read', 'lead.update', 'followup.manage', 'country.read', 'country.manage', 'university.read', 'university.manage', 'program.read', 'program.manage', 'scholarship.read', 'scholarship.manage', 'guide.manage', 'media.upload', 'student.read', 'student.create', 'student.update', 'application.read', 'application.create', 'application.update', 'document.read', 'document.upload', 'visa.read', 'visa.create', 'visa.update', 'support.ticket.manage', 'report.view'],
  VISA_OFFICER: ['visa.read', 'visa.update', 'visa.assign'],
  CUSTOMER: ['portal.self.read', 'portal.ticket.create'],
  // Marketing Department
  MARKETING_MANAGER: ['marketing.calendar', 'lead.read', 'lead.create', 'lead.update', 'lead.assign', 'lead.convert', 'lead.delete', 'consultation.manage', 'followup.manage', 'content.manage', 'media.upload', 'outreach.read', 'outreach.manage', 'report.view', 'report.export', 'integration.manage'],
  MARKETING_EXECUTIVE: ['marketing.calendar', 'lead.read', 'lead.create', 'lead.update', 'consultation.manage', 'followup.manage', 'content.manage', 'media.upload', 'outreach.read', 'outreach.manage', 'report.view'],
  // Interns also keep the university catalogue and country guides up to date.
  MARKETING_INTERN: ['marketing.calendar', 'lead.read', 'lead.create', 'followup.manage', 'country.read', 'country.manage', 'university.read', 'university.manage', 'program.read', 'program.manage', 'scholarship.read', 'scholarship.manage', 'guide.manage', 'media.upload'],
  // HR Department (HR_MANAGER above is the head)
  HR_EXECUTIVE: ['employee.read', 'hr.dashboard', 'careers.read', 'careers.manage', 'certificate.manage', 'hr.letters', 'hr.idcards'],
  HR_INTERN: ['employee.read', 'hr.dashboard', 'careers.read'],
  // Creative Content & Media Department: tools come later.
  CREATIVE_HEAD: [],
  CREATIVE_STAFF: [],
  // Finance Department
  FINANCE_HEAD: ['invoice.create', 'invoice.read', 'payment.create', 'payment.read', 'payment.refund', 'expense.create', 'expense.read', 'commission.manage', 'report.view', 'report.export'],
  ACCOUNTANT: ['invoice.create', 'invoice.read', 'payment.create', 'payment.read', 'expense.create', 'expense.read', 'report.view'],
  FINANCE_INTERN: ['invoice.read', 'payment.read', 'expense.read'],
  SUPPORT_AGENT: [],
  // IELTS Department: the head runs courses, batches and enrolments; instructors teach their own batches.
  IELTS_HEAD: ['ielts.manage', 'ielts.teach', 'media.upload'],
  IELTS_INSTRUCTOR: ['ielts.teach', 'media.upload'],
};

// Executive Management sees and works across every department. Only the super
// admin manages roles (and only the super admin gives the top roles).
rolePermissions['CEO'] = (rolePermissions['SUPER_ADMIN'] ?? []).filter((permission) => permission !== 'role.manage');
rolePermissions['MANAGING_DIRECTOR'] = rolePermissions['CEO'];

