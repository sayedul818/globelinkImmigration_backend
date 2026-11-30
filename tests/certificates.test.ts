import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { certificateInputSchema, isCertificateImageUrl } from '../src/certificates/routes.js';

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());

const valid = {
  studentName: 'Sadia Rahman',
  position: 'Student Counselling Intern',
  department: 'Counselling',
  duration: '3 Months',
  startDate: '2026-06-01',
  endDate: '2026-08-31',
  issueDate: '2026-09-05',
  title: 'Certificate',
  subtitle: 'of Internship Completion',
  body: 'This is to certify that {name} has successfully completed a {duration} Internship Program.',
  signatories: [{ name: 'Md. Example', designation: 'Managing Director' }, { name: '', designation: '' }],
};

describe('certificate access', () => {
  it('needs a signed-in manager', async () => {
    expect((await request(createApp()).get('/api/v1/certificates')).status).toBe(401);
    const counsellor = await request(createApp()).get('/api/v1/certificates').set('Authorization', `Bearer ${tokenFor('EDUCATION_COUNSELLOR')}`);
    expect(counsellor.status).toBe(403);
    const applicant = await request(createApp()).get('/api/v1/certificates').set('Authorization', `Bearer ${tokenFor('CUSTOMER')}`);
    expect(applicant.status).toBe(403);
  });

  it('rejects an incomplete certificate before touching the database', async () => {
    const response = await request(createApp()).post('/api/v1/certificates').set('Authorization', `Bearer ${tokenFor('SUPER_ADMIN')}`).send({ studentName: 'X' });
    expect(response.status).toBe(400);
  });

  it('returns not found for a malformed public certificate ID without a database lookup', async () => {
    expect((await request(createApp()).get('/api/v1/certificates/public/hello')).status).toBe(404);
  });
});

describe('certificate validation', () => {
  it('accepts a complete certificate, applies default layout and drops empty signatories', () => {
    const parsed = certificateInputSchema.parse(valid);
    expect(parsed.signatories).toHaveLength(1);
    expect(parsed.style).toEqual({ titleSize: 54, nameSize: 58, bodySize: 16, align: 'center' });
    expect(parsed.startDate.toISOString()).toBe('2026-06-01T00:00:00.000Z');
    expect(parsed.showSeal).toBe(true);
  });

  it('requires the end date on or after the start date', () => {
    expect(certificateInputSchema.safeParse({ ...valid, endDate: '2026-05-01' }).success).toBe(false);
  });

  it('requires an authorised signatory', () => {
    expect(certificateInputSchema.safeParse({ ...valid, signatories: [] }).success).toBe(false);
  });

  it('only accepts images from the certificate folder', () => {
    expect(isCertificateImageUrl('https://res.cloudinary.com/demo/image/upload/v1/globelink/certificates/sign.png')).toBe(true);
    expect(isCertificateImageUrl('https://res.cloudinary.com/demo/image/upload/globelink/universities/logo.png')).toBe(false);
    expect(isCertificateImageUrl('https://evil.example.com/globelink/certificates/sign.png')).toBe(false);
    const parsed = certificateInputSchema.safeParse({ ...valid, signatories: [{ name: 'A', signatureUrl: 'https://evil.example.com/x.png' }] });
    expect(parsed.success).toBe(false);
  });
});
