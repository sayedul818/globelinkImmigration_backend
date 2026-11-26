import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { followUpEmail, partnershipEmail } from '../src/outreach/emails.js';

describe('email automation access', () => {
  it('requires a signed-in user', async () => {
    const response = await request(createApp()).get('/api/v1/outreach/emails');
    expect(response.status).toBe(401);
  });

  it('is limited to super admins', async () => {
    const token = signAccessToken({ sub: '507f1f77bcf86cd799439011', email: 'counsellor@example.com', role: 'EDUCATION_COUNSELLOR' }, loadConfig());
    const response = await request(createApp()).get('/api/v1/outreach/emails').set('Authorization', `Bearer ${token}`);
    expect(response.status).toBe(403);
  });

  it('no longer serves the removed University Intelligence API', async () => {
    const response = await request(createApp()).get('/api/v1/intelligence/overview');
    expect(response.status).toBe(404);
  });
});

describe('partnership emails', () => {
  it('builds emails only from provided facts', () => {
    const plain = partnershipEmail({ universityName: 'Example University', senderName: 'Staff Member' });
    expect(plain.subject).toBe('Partnership Opportunity – Globelink Immigration, Bangladesh');
    expect(plain.body).toContain('Dear Example University International Office team,');
    expect(plain.body).not.toMatch(/students per year/);
    const withVolume = partnershipEmail({ universityName: 'Example University', contactName: 'Ms Tan', expectedStudentVolume: 20, senderName: 'Staff Member' });
    expect(withVolume.body).toContain('Dear Ms Tan,');
    expect(withVolume.body).toContain('around 20 students per year');
  });

  it('writes a different second follow-up', () => {
    const first = followUpEmail({ universityName: 'Example University', senderName: 'Staff Member' }, 1);
    const second = followUpEmail({ universityName: 'Example University', senderName: 'Staff Member' }, 2);
    expect(first.subject).toMatch(/^Follow-up:/);
    expect(second.body).toContain('different office');
  });
});
