import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());
const id = '507f1f77bcf86cd799439012';

describe('counsellor assignment', () => {
  it('lets only admins and managers assign a counsellor', async () => {
    const app = createApp();
    for (const role of ['EDUCATION_COUNSELLOR', 'SENIOR_EDUCATION_COUNSELLOR', 'CUSTOMER']) {
      const response = await request(app).patch(`/api/v1/portal/staff/students/${id}/counsellor`).set('Authorization', `Bearer ${tokenFor(role)}`).send({ counsellorId: id });
      expect(response.status).toBe(403);
    }
  });

  it('validates the counsellor id before touching the database', async () => {
    const response = await request(createApp())
      .patch(`/api/v1/portal/staff/students/${id}/counsellor`)
      .set('Authorization', `Bearer ${tokenFor('EDUCATION_MANAGER')}`)
      .send({ counsellorId: 'not-an-id' });
    expect(response.status).toBe(400);
  });
});

describe('message inbox access', () => {
  it('keeps the staff inbox away from students and unrelated staff', async () => {
    const app = createApp();
    expect((await request(app).get('/api/v1/portal/staff/tickets').set('Authorization', `Bearer ${tokenFor('CUSTOMER')}`)).status).toBe(403);
    expect((await request(app).get('/api/v1/portal/staff/tickets').set('Authorization', `Bearer ${tokenFor('ACCOUNTANT')}`)).status).toBe(403);
  });

  it('rejects an empty reply before touching the database', async () => {
    const response = await request(createApp())
      .post(`/api/v1/portal/staff/tickets/${id}/messages`)
      .set('Authorization', `Bearer ${tokenFor('EDUCATION_MANAGER')}`)
      .send({ body: '   ' });
    expect(response.status).toBe(400);
  });
});

describe('applicant job applications', () => {
  it('requires a portal sign-in to view or edit an application', async () => {
    const app = createApp();
    expect((await request(app).get(`/api/v1/portal/job-applications/${id}`)).status).toBe(401);
    expect((await request(app).patch(`/api/v1/portal/job-applications/${id}`).send({ phone: '0170000000' })).status).toBe(401);
    expect((await request(app).get(`/api/v1/portal/job-applications/${id}`).set('Authorization', `Bearer ${tokenFor('ACCOUNTANT')}`)).status).toBe(403);
  });
});
