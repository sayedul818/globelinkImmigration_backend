import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Clerk is stubbed: these tests never call Clerk's servers.
const clerk = vi.hoisted(() => ({ verifyToken: vi.fn(), getUser: vi.fn() }));
vi.mock('@clerk/express', () => ({
  verifyToken: clerk.verifyToken,
  createClerkClient: () => ({ users: { getUser: clerk.getUser } }),
}));

import { createApp } from '../src/app.js';
import { bearerToken } from '../src/auth/clerk.js';
import { User } from '../src/models/user.js';
import { Lead } from '../src/models/crm.js';
import { RefreshToken } from '../src/models/refresh-token.js';

const original = { key: process.env['CLERK_SECRET_KEY'], password: process.env['PASSWORD_SIGN_IN'], cors: process.env['CORS_ORIGINS'] };
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

function clerkUser(emails: { email: string; verified: boolean }[], names = { firstName: 'Nadia', lastName: 'Islam' }) {
  return {
    id: 'user_clerk_1',
    primaryEmailAddressId: 'email_0',
    firstName: names.firstName,
    lastName: names.lastName,
    emailAddresses: emails.map((entry, index) => ({
      id: `email_${index}`,
      emailAddress: entry.email,
      verification: { status: entry.verified ? 'verified' : 'unverified' },
    })),
  };
}

function account(overrides: Record<string, unknown> = {}) {
  const doc = {
    _id: { toString: () => '507f1f77bcf86cd799439011' },
    email: 'counsellor@globelink.test',
    firstName: 'Demo',
    lastName: 'Counsellor',
    role: 'EDUCATION_COUNSELLOR',
    isActive: true,
    mustChangePassword: true,
    clerkUserId: undefined as string | undefined,
    portalPurpose: undefined as 'STUDY' | 'JOB' | undefined,
    save: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return doc;
}

beforeEach(() => {
  process.env['CLERK_SECRET_KEY'] = 'sk_test_placeholder_for_tests';
  process.env['CORS_ORIGINS'] = 'https://www.globelink.test';
  delete process.env['PASSWORD_SIGN_IN'];
  clerk.verifyToken.mockResolvedValue({ sub: 'user_clerk_1' });
  clerk.getUser.mockResolvedValue(clerkUser([{ email: 'Counsellor@Globelink.test', verified: true }]));
  vi.spyOn(RefreshToken, 'create').mockResolvedValue({} as never);
});

afterEach(() => {
  restore('CLERK_SECRET_KEY', original.key);
  restore('PASSWORD_SIGN_IN', original.password);
  restore('CORS_ORIGINS', original.cors);
  vi.restoreAllMocks();
  clerk.verifyToken.mockReset();
  clerk.getUser.mockReset();
});

const signIn = (app: ReturnType<typeof createApp>, token = 'clerk-session-token') =>
  request(app).post('/api/v1/auth/clerk').set('Authorization', `Bearer ${token}`);

describe('Clerk sign-in', () => {
  it('says so when Clerk is not set up on the server', async () => {
    process.env['CLERK_SECRET_KEY'] = '';
    const response = await signIn(createApp());
    expect(response.status).toBe(503);
  });

  it('needs a Clerk session token', async () => {
    expect((await request(createApp()).post('/api/v1/auth/clerk')).status).toBe(401);
    expect(bearerToken('Bearer abc.def')).toBe('abc.def');
    expect(bearerToken('Basic abc')).toBe('');
    expect(bearerToken(undefined)).toBe('');
  });

  it('refuses tokens Clerk does not accept, and only accepts tokens from our website', async () => {
    clerk.verifyToken.mockRejectedValueOnce(new Error('expired'));
    const response = await signIn(createApp());
    expect(response.status).toBe(401);
    expect(clerk.verifyToken.mock.calls[0]?.[1]).toMatchObject({
      secretKey: 'sk_test_placeholder_for_tests',
      authorizedParties: ['https://www.globelink.test'],
    });
  });

  it('needs a verified email address', async () => {
    clerk.getUser.mockResolvedValueOnce(clerkUser([{ email: 'someone@globelink.test', verified: false }]));
    const find = vi.spyOn(User, 'findOne');
    const response = await signIn(createApp());
    expect(response.status).toBe(403);
    expect(find).not.toHaveBeenCalled();
  });

  it('signs staff into their existing account, keeping their role', async () => {
    const staff = account();
    const find = vi.spyOn(User, 'findOne').mockResolvedValue(staff as never);
    const create = vi.spyOn(User, 'create');
    const response = await signIn(createApp());
    expect(response.status).toBe(200);
    expect(find).toHaveBeenCalledWith({ email: 'counsellor@globelink.test' });
    expect(create).not.toHaveBeenCalled();
    expect(response.body.user).toMatchObject({ role: 'EDUCATION_COUNSELLOR', mustChangePassword: false });
    expect(response.body.accessToken).toEqual(expect.any(String));
    expect(String(response.headers['set-cookie'])).toContain('globelink_refresh_token=');
    // Clerk handles their password from now on.
    expect(staff.clerkUserId).toBe('user_clerk_1');
    expect(staff.mustChangePassword).toBe(false);
    expect(staff.save).toHaveBeenCalled();
  });

  it('keeps deactivated accounts out', async () => {
    vi.spyOn(User, 'findOne').mockResolvedValue(account({ isActive: false }) as never);
    const response = await signIn(createApp());
    expect(response.status).toBe(403);
    expect(response.body.accessToken).toBeUndefined();
  });

  it('gives new people an applicant-portal account and a lead for the counsellors', async () => {
    clerk.getUser.mockResolvedValueOnce(clerkUser([{ email: 'nadia.islam@example.test', verified: true }]));
    vi.spyOn(User, 'findOne').mockResolvedValue(null as never);
    const create = vi.spyOn(User, 'create').mockImplementation((async (input: Record<string, unknown>) =>
      account({ ...input, mustChangePassword: false })) as never);
    const lead = vi.spyOn(Lead, 'create').mockResolvedValue({} as never);
    const response = await signIn(createApp());
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ created: true, user: { role: 'CUSTOMER', firstName: 'Nadia' } });
    const input = create.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(input).toMatchObject({ email: 'nadia.islam@example.test', role: 'CUSTOMER', clerkUserId: 'user_clerk_1' });
    expect(String(input['passwordHash'])).toMatch(/^\$argon2id\$/);
    expect(lead).toHaveBeenCalledWith(expect.objectContaining({ email: 'nadia.islam@example.test', source: 'Portal registration' }));
  });

  it('does not add job applicants to the counsellors’ leads', async () => {
    clerk.getUser.mockResolvedValueOnce(clerkUser([{ email: 'job.seeker@example.test', verified: true }]));
    vi.spyOn(User, 'findOne').mockResolvedValue(null as never);
    vi.spyOn(User, 'create').mockImplementation((async (input: Record<string, unknown>) => account(input)) as never);
    const lead = vi.spyOn(Lead, 'create').mockResolvedValue({} as never);
    const response = await signIn(createApp()).send({ purpose: 'JOB' });
    expect(response.status).toBe(201);
    expect(response.body.user.role).toBe('CUSTOMER');
    expect(lead).not.toHaveBeenCalled();
  });

  it('gives Google sign-ups (no choice) and students the student portal, job applicants the careers portal', async () => {
    const create = vi.spyOn(User, 'create').mockImplementation((async (input: Record<string, unknown>) => account(input)) as never);
    vi.spyOn(User, 'findOne').mockResolvedValue(null as never);
    vi.spyOn(Lead, 'create').mockResolvedValue({} as never);
    for (const [body, expected] of [[{}, 'STUDY'], [{ purpose: 'STUDY' }, 'STUDY'], [{ purpose: 'JOB' }, 'JOB']] as const) {
      clerk.getUser.mockResolvedValueOnce(clerkUser([{ email: 'new.person@example.test', verified: true }]));
      await signIn(createApp()).send(body);
      expect((create.mock.calls.at(-1)?.[0] as unknown as Record<string, unknown>)['portalPurpose']).toBe(expected);
    }
  });

  it('uses the choice made on the create-account page when the email already has an applicant account', async () => {
    const applicant = account({ role: 'CUSTOMER', portalPurpose: 'JOB', clerkUserId: 'user_clerk_1', mustChangePassword: false });
    vi.spyOn(User, 'findOne').mockResolvedValue(applicant as never);
    const create = vi.spyOn(User, 'create');
    expect((await signIn(createApp()).send({ purpose: 'STUDY' })).status).toBe(200);
    expect(create).not.toHaveBeenCalled();
    expect(applicant.portalPurpose).toBe('STUDY');
    expect(applicant.save).toHaveBeenCalled();
    await signIn(createApp()).send({ purpose: 'JOB' });
    expect(applicant.portalPurpose).toBe('JOB');
  });

  it('keeps the portal when signing in without a choice, and never changes staff accounts', async () => {
    const applicant = account({ role: 'CUSTOMER', portalPurpose: 'JOB', clerkUserId: 'user_clerk_1', mustChangePassword: false });
    vi.spyOn(User, 'findOne').mockResolvedValueOnce(applicant as never);
    await signIn(createApp()).send({});
    expect(applicant.portalPurpose).toBe('JOB');
    expect(applicant.save).not.toHaveBeenCalled();
    const staff = account();
    vi.spyOn(User, 'findOne').mockResolvedValueOnce(staff as never);
    await signIn(createApp()).send({ purpose: 'STUDY' });
    expect(staff.portalPurpose).toBeUndefined();
  });

  it('ignores a choice it does not know', async () => {
    clerk.getUser.mockResolvedValueOnce(clerkUser([{ email: 'someone.new@example.test', verified: true }]));
    vi.spyOn(User, 'findOne').mockResolvedValue(null as never);
    vi.spyOn(User, 'create').mockImplementation((async (input: Record<string, unknown>) => account(input)) as never);
    const lead = vi.spyOn(Lead, 'create').mockResolvedValue({} as never);
    expect((await signIn(createApp()).send({ purpose: 'ADMIN' })).status).toBe(201);
    expect(lead).toHaveBeenCalled();
  });

  it('uses the email name when Clerk has no name', async () => {
    clerk.getUser.mockResolvedValueOnce(clerkUser([{ email: 'rahim.uddin@example.test', verified: true }], { firstName: '', lastName: '' }));
    vi.spyOn(User, 'findOne').mockResolvedValue(null as never);
    const create = vi.spyOn(User, 'create').mockImplementation((async (input: Record<string, unknown>) => account(input)) as never);
    vi.spyOn(Lead, 'create').mockResolvedValue({} as never);
    await signIn(createApp());
    expect(create.mock.calls[0]?.[0]).toMatchObject({ firstName: 'rahim uddin', lastName: '' });
  });
});

describe('Turning off password sign-in', () => {
  it('blocks email/password sign-in and sign-up when PASSWORD_SIGN_IN=off', async () => {
    process.env['PASSWORD_SIGN_IN'] = 'off';
    const app = createApp();
    const login = await request(app).post('/api/v1/auth/login').send({ email: 'a@example.test', password: 'password-123' });
    expect(login.status).toBe(403);
    const register = await request(app).post('/api/v1/auth/register').send({});
    expect(register.status).toBe(403);
  });

  it('keeps it on by default', async () => {
    const login = await request(createApp()).post('/api/v1/auth/login').send({ email: 'not-an-email', password: 'x' });
    expect(login.status).not.toBe(403);
  });
});
