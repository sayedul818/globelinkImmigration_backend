import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { idCardInputSchema, isIdCardImageUrl } from '../src/id-cards/routes.js';

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());

const card = { name: 'Test Person', designation: 'Visa Officer', employeeId: '260012', issueDate: '2026-12-01', validThru: '2028-11-30' };

describe('ID cards', () => {
  it('are managed by HR only', async () => {
    expect((await request(createApp()).get('/api/v1/id-cards')).status).toBe(401);
    for (const role of ['EDUCATION_COUNSELLOR', 'CUSTOMER']) {
      expect((await request(createApp()).get('/api/v1/id-cards').set('Authorization', `Bearer ${tokenFor(role)}`)).status).toBe(403);
    }
  });

  it('reject an incomplete card before touching the database', async () => {
    const response = await request(createApp()).post('/api/v1/id-cards').set('Authorization', `Bearer ${tokenFor('HR_MANAGER')}`).send({ name: 'X' });
    expect(response.status).toBe(400);
  });

  it('return not found for a malformed public card number', async () => {
    expect((await request(createApp()).get('/api/v1/id-cards/public/hello')).status).toBe(404);
  });

  it('validate dates, blood group and images', () => {
    expect(idCardInputSchema.parse({ ...card, terms: ['A', '', 'B'] }).terms).toEqual(['A', 'B']);
    expect(idCardInputSchema.safeParse({ ...card, validThru: '2026-11-01' }).success).toBe(false);
    expect(idCardInputSchema.safeParse({ ...card, bloodGroup: 'C+' }).success).toBe(false);
    expect(idCardInputSchema.parse(card)).toMatchObject({ photoX: 0, photoY: 0, photoZoom: 1 });
    expect(idCardInputSchema.safeParse({ ...card, photoZoom: 5 }).success).toBe(false);
    expect(idCardInputSchema.safeParse({ ...card, photoZoom: 0.6, photoY: -90 }).success).toBe(true);
    expect(idCardInputSchema.parse({ ...card, photoX: -12.5, photoY: 8, photoZoom: 1.4 }).photoX).toBe(-12.5);
    expect(isIdCardImageUrl('https://res.cloudinary.com/demo/image/upload/v1/globelink/id-cards/photo.jpg')).toBe(true);
    expect(isIdCardImageUrl('https://example.com/globelink/id-cards/photo.jpg')).toBe(false);
  });
});
