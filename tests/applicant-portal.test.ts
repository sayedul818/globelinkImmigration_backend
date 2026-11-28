import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { JOURNEY_STAGES, temporaryPassword } from '../src/portal/journey.js';
import { applicationInputSchema } from '../src/careers/routes.js';

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());

describe('applicant portal access', () => {
  it('requires sign-in for the portal overview', async () => {
    expect((await request(createApp()).get('/api/v1/portal/overview')).status).toBe(401);
  });

  it('does not let staff without the portal permission open the overview', async () => {
    const response = await request(createApp()).get('/api/v1/portal/overview').set('Authorization', `Bearer ${tokenFor('ACCOUNTANT')}`);
    expect(response.status).toBe(403);
  });

  it('keeps journey updates and portal access for staff who manage students', async () => {
    const customer = tokenFor('CUSTOMER');
    const app = createApp();
    const id = '507f1f77bcf86cd799439012';
    expect((await request(app).patch(`/api/v1/portal/staff/students/${id}/journey`).set('Authorization', `Bearer ${customer}`).send({ stage: 'DOCUMENTS' })).status).toBe(403);
    expect((await request(app).post(`/api/v1/portal/staff/students/${id}/access`).set('Authorization', `Bearer ${customer}`)).status).toBe(403);
    expect((await request(app).get('/api/v1/portal/staff/students').set('Authorization', `Bearer ${tokenFor('VISA_OFFICER')}`)).status).toBe(403);
  });

  it('rejects an unknown journey stage before touching the database', async () => {
    const response = await request(createApp())
      .patch('/api/v1/portal/staff/students/507f1f77bcf86cd799439012/journey')
      .set('Authorization', `Bearer ${tokenFor('EDUCATION_COUNSELLOR')}`)
      .send({ stage: 'FINISHED' });
    expect(response.status).toBe(400);
  });

  it('requires sign-in to change a password', async () => {
    expect((await request(createApp()).post('/api/v1/auth/change-password').send({ currentPassword: 'x', newPassword: 'longenough' })).status).toBe(401);
  });
});

describe('portal helpers', () => {
  it('lists the journey stages in order', () => {
    expect(JOURNEY_STAGES[0]).toBe('PROFILE_ASSESSMENT');
    expect(JOURNEY_STAGES.at(-1)).toBe('TRAVELLED');
  });

  it('creates readable temporary passwords without look-alike characters', () => {
    const passwords = new Set(Array.from({ length: 50 }, () => temporaryPassword()));
    expect(passwords.size).toBe(50);
    for (const password of passwords) expect(password).toMatch(/^glk-[A-HJ-KM-NP-Z2-9]{4}-[A-HJ-KM-NP-Z2-9]{4}$/);
  });

  it('accepts an optional portal password on a job application, but not a short one', () => {
    const base = {
      firstName: 'A',
      lastName: 'B',
      email: 'a@example.com',
      phone: '01700000000',
      cv: { publicId: 'globelink/careers/cv/x.pdf' },
      consent: true,
    };
    expect(applicationInputSchema.safeParse(base).success).toBe(true);
    expect(applicationInputSchema.safeParse({ ...base, account: { password: 'longenough1' } }).success).toBe(true);
    expect(applicationInputSchema.safeParse({ ...base, account: { password: 'short' } }).success).toBe(false);
  });
});

describe('portal self-registration', () => {
  const valid = {
    firstName: 'Mim',
    lastName: 'Rahman',
    email: 'mim@example.com',
    phone: '01700000000',
    purpose: 'STUDY',
    password: 'longenough1',
    consent: true,
  };

  it('rejects a short password with a clear message, before touching the database', async () => {
    const response = await request(createApp()).post('/api/v1/auth/register').send({ ...valid, password: 'short' });
    expect(response.status).toBe(400);
    expect(response.body.error.message).toMatch(/8 characters/);
  });

  it('requires agreeing to the privacy policy', async () => {
    const response = await request(createApp()).post('/api/v1/auth/register').send({ ...valid, consent: false });
    expect(response.status).toBe(400);
  });

  it('quietly ignores bots that fill the hidden field', async () => {
    const response = await request(createApp()).post('/api/v1/auth/register').send({ ...valid, website: 'spam.example' });
    expect(response.status).toBe(202);
    expect(response.body.accessToken).toBeUndefined();
  });
});
