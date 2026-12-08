import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Clerk is stubbed: these tests never call Clerk's servers.
const clerk = vi.hoisted(() => ({ getUserList: vi.fn(), deleteUser: vi.fn() }));
vi.mock('@clerk/express', () => ({
  verifyToken: vi.fn(),
  createClerkClient: () => ({ users: { getUserList: clerk.getUserList, deleteUser: clerk.deleteUser } }),
}));

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { Consultation, CrmActivity, CustomerProfile, FollowUp, Lead } from '../src/models/crm.js';
import { Conversation } from '../src/models/inbox.js';
import { Student } from '../src/models/education.js';
import { Application, StudentDocument } from '../src/models/application.js';
import { Assessment } from '../src/models/assessment.js';
import { StudentWorkflow } from '../src/models/student-workflow.js';
import { Notification, SupportTicket } from '../src/models/communication.js';
import { VisaAppointment, VisaCase, VisaChecklist } from '../src/models/visa.js';
import { Commission, Invoice, Payment, Refund } from '../src/models/finance.js';
import { User } from '../src/models/user.js';
import { RefreshToken } from '../src/models/refresh-token.js';
import { IeltsClass, IeltsEnrolment } from '../src/models/ielts.js';

const leadId = '507f1f77bcf86cd799439031';
const url = `/api/v1/crm/leads/${leadId}`;
const tokenFor = (role: string) => signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());
const original = process.env['CLERK_SECRET_KEY'];
const rows = (value: unknown[]) => ({ select: () => ({ lean: async () => value }) }) as never;

const deletable = {
  CrmActivity, FollowUp, Consultation, CustomerProfile, Student, Application, StudentDocument, Assessment,
  StudentWorkflow, SupportTicket, VisaCase, VisaChecklist, VisaAppointment, Invoice, Payment, Refund, Commission,
  RefreshToken, Notification, User, IeltsEnrolment,
};
type Name = keyof typeof deletable;

let removed: Record<Name, ReturnType<typeof vi.fn>>;
let found: Partial<Record<'CustomerProfile' | 'Student' | 'User' | 'VisaCase' | 'Invoice' | 'Payment', unknown[]>>;

function lead(overrides: Record<string, unknown> = {}) {
  return { _id: leadId, email: 'Nadia@Example.test', firstName: 'Nadia', studentId: undefined, deleteOne: vi.fn().mockResolvedValue(undefined), ...overrides };
}

const remove = (token = tokenFor('SUPER_ADMIN')) => request(createApp()).delete(url).set('Authorization', `Bearer ${token}`);

beforeEach(() => {
  process.env['CLERK_SECRET_KEY'] = 'sk_test_placeholder_for_tests';
  clerk.getUserList.mockResolvedValue({ data: [{ id: 'user_clerk_9' }] });
  clerk.deleteUser.mockResolvedValue({});
  found = {};
  for (const name of ['CustomerProfile', 'Student', 'User', 'VisaCase', 'Invoice', 'Payment'] as const) {
    vi.spyOn(deletable[name] as never as { find: () => unknown }, 'find').mockImplementation(() => rows(found[name] ?? []));
  }
  removed = Object.fromEntries(
    Object.entries(deletable).map(([name, model]) => [name, vi.spyOn(model as never as { deleteMany: () => unknown }, 'deleteMany').mockResolvedValue({} as never)]),
  ) as never;
  vi.spyOn(Conversation, 'updateMany').mockResolvedValue({} as never);
  vi.spyOn(IeltsClass, 'updateMany').mockResolvedValue({} as never);
});

afterEach(() => {
  if (original === undefined) delete process.env['CLERK_SECRET_KEY'];
  else process.env['CLERK_SECRET_KEY'] = original;
  vi.restoreAllMocks();
  clerk.getUserList.mockReset();
  clerk.deleteUser.mockReset();
});

describe('Deleting a lead', () => {
  it('is only for managers and admins', async () => {
    expect((await request(createApp()).delete(url)).status).toBe(401);
    for (const role of ['EDUCATION_COUNSELLOR', 'MARKETING_EXECUTIVE', 'MARKETING_INTERN']) {
      expect((await remove(tokenFor(role))).status).toBe(403);
    }
  });

  it('removes the lead, its history and the student portal account, so the email can sign up again', async () => {
    const target = lead();
    vi.spyOn(Lead, 'findOne').mockResolvedValue(target as never);
    found.User = [{ _id: 'user_portal_1', email: 'nadia@example.test', role: 'CUSTOMER', clerkUserId: 'user_clerk_1' }];
    const response = await remove(tokenFor('EDUCATION_MANAGER'));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ deleted: true, studentFilesRemoved: 0, portalAccountRemoved: true, clerkAccountRemoved: true });
    expect(target.deleteOne).toHaveBeenCalled();
    for (const name of ['CrmActivity', 'FollowUp', 'Consultation'] as const) expect(removed[name]).toHaveBeenCalledWith({ leadId });
    expect(Conversation.updateMany).toHaveBeenCalledWith({ leadId }, { $unset: { leadId: 1 } });
    expect(removed.User).toHaveBeenCalledWith({ _id: { $in: ['user_portal_1'] }, role: 'CUSTOMER' });
    expect(removed.RefreshToken).toHaveBeenCalledWith({ userId: { $in: ['user_portal_1'] } });
    // Clerk: found by the (lower-cased) email, plus the id we stored.
    expect(clerk.getUserList).toHaveBeenCalledWith(expect.objectContaining({ emailAddress: ['nadia@example.test'] }));
    expect(clerk.deleteUser.mock.calls.map((call) => call[0]).sort()).toEqual(['user_clerk_1', 'user_clerk_9']);
  });

  it('also deletes the student file, applications, documents, visa cases and payments', async () => {
    const target = lead({ studentId: 'student_1', convertedCustomerId: 'customer_1' });
    vi.spyOn(Lead, 'findOne').mockResolvedValue(target as never);
    found.CustomerProfile = [{ _id: 'customer_1' }];
    found.Student = [{ _id: 'student_1' }];
    found.User = [{ _id: 'user_portal_1', email: 'nadia@example.test', role: 'CUSTOMER', studentId: 'student_1' }];
    found.VisaCase = [{ _id: 'visa_1' }];
    found.Invoice = [{ _id: 'invoice_1' }];
    found.Payment = [{ _id: 'payment_1' }];
    const response = await remove();
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ deleted: true, studentFilesRemoved: 1, portalAccountRemoved: true });
    const byStudent = { studentId: { $in: ['student_1'] } };
    for (const name of ['Application', 'StudentDocument', 'Assessment', 'StudentWorkflow', 'SupportTicket', 'IeltsEnrolment'] as const) {
      expect(removed[name]).toHaveBeenCalledWith(byStudent);
    }
    expect(removed.Student).toHaveBeenCalledWith({ _id: { $in: ['student_1'] } });
    expect(IeltsClass.updateMany).toHaveBeenCalledWith({ 'attendance.studentId': { $in: ['student_1'] } }, { $pull: { attendance: { studentId: { $in: ['student_1'] } } } });
    expect(removed.VisaCase).toHaveBeenCalledWith({ _id: { $in: ['visa_1'] } });
    expect(removed.VisaChecklist).toHaveBeenCalledWith({ visaCaseId: { $in: ['visa_1'] } });
    expect(removed.VisaAppointment).toHaveBeenCalledWith({ visaCaseId: { $in: ['visa_1'] } });
    expect(removed.Invoice).toHaveBeenCalledWith({ _id: { $in: ['invoice_1'] } });
    expect(removed.Payment).toHaveBeenCalledWith({ _id: { $in: ['payment_1'] } });
    expect(removed.Refund).toHaveBeenCalledWith({ paymentId: { $in: ['payment_1'] } });
    expect(removed.Commission).toHaveBeenCalledWith({ paymentId: { $in: ['payment_1'] } });
    expect(removed.CustomerProfile).toHaveBeenCalledWith({ _id: { $in: ['customer_1'] } });
    expect(target.deleteOne).toHaveBeenCalled();
  });

  it('works for a lead without a portal account', async () => {
    vi.spyOn(Lead, 'findOne').mockResolvedValue(lead() as never);
    const response = await remove();
    expect(response.body).toMatchObject({ deleted: true, portalAccountRemoved: false });
    expect(removed.User).not.toHaveBeenCalled();
  });

  it('never deletes a staff account or its sign-in', async () => {
    const target = lead({ email: 'counsellor@globelink.test' });
    vi.spyOn(Lead, 'findOne').mockResolvedValue(target as never);
    found.User = [{ _id: 'staff_1', email: 'counsellor@globelink.test', role: 'EDUCATION_COUNSELLOR' }];
    const response = await remove();
    expect(response.status).toBe(409);
    expect(target.deleteOne).not.toHaveBeenCalled();
    expect(removed.User).not.toHaveBeenCalled();
    expect(removed.CrmActivity).not.toHaveBeenCalled();
    expect(clerk.deleteUser).not.toHaveBeenCalled();
  });

  it('leaves another lead’s student file alone', async () => {
    const target = lead();
    vi.spyOn(Lead, 'findOne').mockResolvedValue(target as never);
    found.User = [{ _id: 'user_portal_1', email: 'nadia@example.test', role: 'CUSTOMER', studentId: 'someone_elses_student' }];
    const response = await remove();
    expect(response.status).toBe(409);
    expect(response.body.error.message).toMatch(/another lead/);
    expect(target.deleteOne).not.toHaveBeenCalled();
    expect(removed.Student).not.toHaveBeenCalled();
  });

  it('still deletes when Clerk cannot be reached, and says so', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(Lead, 'findOne').mockResolvedValue(lead() as never);
    found.User = [{ _id: 'user_portal_1', email: 'nadia@example.test', role: 'CUSTOMER' }];
    clerk.getUserList.mockRejectedValueOnce(new Error('offline'));
    const response = await remove();
    expect(response.body).toEqual({ deleted: true, studentFilesRemoved: 0, portalAccountRemoved: true, clerkAccountRemoved: false });
  });
});
