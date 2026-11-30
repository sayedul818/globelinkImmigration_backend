import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { countryCode, hrLetterInputSchema, isHrLetterImageUrl } from '../src/hr-letters/routes.js';

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());

const noc = {
  type: 'NOC',
  letterDate: '2026-11-22',
  personName: 'Test Employee',
  gender: 'MALE',
  passportNo: 'A01234567',
  travelFrom: '2026-12-20',
  travelTo: '2026-12-25',
  body: 'This is to certify that {NAME} has no objection.',
};

describe('HR letters access', () => {
  it('is only for HR managers', async () => {
    expect((await request(createApp()).get('/api/v1/hr-letters')).status).toBe(401);
    for (const role of ['EDUCATION_COUNSELLOR', 'CUSTOMER', 'VISA_OFFICER']) {
      const response = await request(createApp()).get('/api/v1/hr-letters').set('Authorization', `Bearer ${tokenFor(role)}`);
      expect(response.status).toBe(403);
    }
  });

  it('rejects an incomplete letter before touching the database', async () => {
    const response = await request(createApp()).post('/api/v1/hr-letters').set('Authorization', `Bearer ${tokenFor('CEO')}`).send({ type: 'NOC' });
    expect(response.status).toBe(400);
  });
});

describe('HR letter validation', () => {
  it('accepts a NOC and fills defaults', () => {
    const parsed = hrLetterInputSchema.parse(noc);
    expect(parsed.showTable).toBe(true);
    expect(parsed.fontSize).toBe(13.5);
    expect(parsed.travelFrom?.toISOString()).toBe('2026-12-20T00:00:00.000Z');
    expect(parsed.joiningDate).toBeUndefined();
  });

  it('requires the return date on or after departure', () => {
    expect(hrLetterInputSchema.safeParse({ ...noc, travelTo: '2026-12-01' }).success).toBe(false);
  });

  it('only accepts signatures from the HR letters folder', () => {
    expect(isHrLetterImageUrl('https://res.cloudinary.com/demo/image/upload/v1/globelink/hr-letters/sign.png')).toBe(true);
    expect(isHrLetterImageUrl('https://example.com/globelink/hr-letters/sign.png')).toBe(false);
  });

  it('builds country codes for cover letter references', () => {
    expect(countryCode('Thailand')).toBe('TH');
    expect(countryCode('United Kingdom')).toBe('UK');
    expect(countryCode('Narnia')).toBe('NA');
    expect(countryCode('')).toBe('XX');
  });
});
