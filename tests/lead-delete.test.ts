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
import { User } from '../src/models/user.js';
import { RefreshToken } from '../src/models/refresh-token.js';
import { Notification } from '../src/models/communication.js';

const leadId = '507f1f77bcf86cd799439031';
const url = `/api/v1/crm/leads/${leadId}`;
const tokenFor = (role: string) => signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());
const original = process.env['CLERK_SECRET_KEY'];
const lean = (value: unknown) => ({ select: () => ({ lean: async () => value }) }) as never;

function lead(overrides: Record<string, unknown> = {}) {
  return { _id: leadId, email: 'Nadia@Example.test', firstName: 'Nadia', studentId: undefined, deleteOne: vi.fn().mockResolvedValue(undefined), ...overrides };
}

let removed: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  process.env['CLERK_SECRET_KEY'] = 'sk_test_placeholder_for_tests';
  clerk.getUserList.mockResolvedValue({ data: [{ id: 'user_clerk_9' }] });
  clerk.deleteUser.mockResolvedValue({});
  vi.spyOn(CustomerProfile, 'findOne').mockReturnValue(lean(null));
  vi.spyOn(Student, 'exists').mockResolvedValue(null as never);
  removed = {
    activities: vi.spyOn(CrmActivity, 'deleteMany').mockResolvedValue({} as never) as never,
    followUps: vi.spyOn(FollowUp, 'deleteMany').mockResolvedValue({} as never) as never,
    consultations: vi.spyOn(Consultation, 'deleteMany').mockResolvedValue({} as never) as never,
    customers: vi.spyOn(CustomerProfile, 'deleteMany').mockResolvedValue({} as never) as never,
    conversations: vi.spyOn(Conversation, 'updateMany').mockResolvedValue({} as never) as never,
    tokens: vi.spyOn(RefreshToken, 'deleteMany').mockResolvedValue({} as never) as never,
    notifications: vi.spyOn(Notification, 'deleteMany').mockResolvedValue({} as never) as never,
    user: vi.spyOn(User, 'deleteOne').mockResolvedValue({} as never) as never,
  };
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
      expect((await request(createApp()).delete(url).set('Authorization', `Bearer ${tokenFor(role)}`)).status).toBe(403);
    }
  });

  it('removes the lead, its history and the student portal account, so the email can sign up again', async () => {
    const found = lead();
    vi.spyOn(Lead, 'findOne').mockResolvedValue(found as never);
    vi.spyOn(User, 'findOne').mockReturnValue(lean({ _id: 'user_portal_1', role: 'CUSTOMER', clerkUserId: 'user_clerk_1' }));
    const response = await request(createApp()).delete(url).set('Authorization', `Bearer ${tokenFor('EDUCATION_MANAGER')}`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ deleted: true, portalAccountRemoved: true, clerkAccountRemoved: true });
    expect(found.deleteOne).toHaveBeenCalled();
    for (const key of ['activities', 'followUps', 'consultations', 'customers']) expect(removed[key]).toHaveBeenCalledWith({ leadId: leadId });
    expect(removed['conversations']).toHaveBeenCalledWith({ leadId: leadId }, { $unset: { leadId: 1 } });
    expect(removed['user']).toHaveBeenCalledWith({ _id: 'user_portal_1', role: 'CUSTOMER' });
    expect(removed['tokens']).toHaveBeenCalledWith({ userId: 'user_portal_1' });
    // Clerk: found by the (lower-cased) email, plus the id we stored.
    expect(clerk.getUserList).toHaveBeenCalledWith(expect.objectContaining({ emailAddress: ['nadia@example.test'] }));
    expect(clerk.deleteUser.mock.calls.map((call) => call[0]).sort()).toEqual(['user_clerk_1', 'user_clerk_9']);
  });

  it('works for a lead without a portal account', async () => {
    vi.spyOn(Lead, 'findOne').mockResolvedValue(lead() as never);
    vi.spyOn(User, 'findOne').mockReturnValue(lean(null));
    const response = await request(createApp()).delete(url).set('Authorization', `Bearer ${tokenFor('SUPER_ADMIN')}`);
    expect(response.body).toMatchObject({ deleted: true, portalAccountRemoved: false });
    expect(removed['user']).not.toHaveBeenCalled();
  });

  it('keeps leads that already have a student file', async () => {
    const found = lead({ studentId: '507f1f77bcf86cd799439041' });
    vi.spyOn(Lead, 'findOne').mockResolvedValue(found as never);
    vi.spyOn(Student, 'exists').mockResolvedValue({ _id: 'student' } as never);
    const response = await request(createApp()).delete(url).set('Authorization', `Bearer ${tokenFor('SUPER_ADMIN')}`);
    expect(response.status).toBe(409);
    expect(response.body.error.message).toMatch(/student file/);
    expect(found.deleteOne).not.toHaveBeenCalled();
    expect(clerk.deleteUser).not.toHaveBeenCalled();
  });

  it('never deletes a staff account or its sign-in', async () => {
    const found = lead({ email: 'counsellor@globelink.test' });
    vi.spyOn(Lead, 'findOne').mockResolvedValue(found as never);
    vi.spyOn(User, 'findOne').mockReturnValue(lean({ _id: 'staff_1', role: 'EDUCATION_COUNSELLOR' }));
    const response = await request(createApp()).delete(url).set('Authorization', `Bearer ${tokenFor('SUPER_ADMIN')}`);
    expect(response.status).toBe(409);
    expect(found.deleteOne).not.toHaveBeenCalled();
    expect(removed['user']).not.toHaveBeenCalled();
    expect(clerk.deleteUser).not.toHaveBeenCalled();
  });

  it('still deletes when Clerk cannot be reached, and says so', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(Lead, 'findOne').mockResolvedValue(lead() as never);
    vi.spyOn(User, 'findOne').mockReturnValue(lean({ _id: 'user_portal_1', role: 'CUSTOMER' }));
    clerk.getUserList.mockRejectedValueOnce(new Error('offline'));
    const response = await request(createApp()).delete(url).set('Authorization', `Bearer ${tokenFor('SUPER_ADMIN')}`);
    expect(response.body).toEqual({ deleted: true, portalAccountRemoved: true, clerkAccountRemoved: false });
  });
});
