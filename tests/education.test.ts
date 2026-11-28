import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { PUBLIC_SCHOLARSHIP_FIELDS } from '../src/education/routes.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { Types } from 'mongoose';
import { Country, Program, Student, University } from '../src/models/education.js';

describe('education models', () => {
  it('requires country identity fields', () => {
    const country = new Country({});
    const validation = country.validateSync();

    expect(validation?.errors['name']).toBeDefined();
    expect(validation?.errors['code']).toBeDefined();
  });

  it('requires direct student identity fields', () => {
    const student = new Student({});
    const errors = student.validateSync()?.errors;
    expect(errors?.['firstName']).toBeDefined();
    expect(errors?.['lastName']).toBeDefined();
    expect(errors?.['declarationAccepted']).toBeDefined();
  });

  it('requires a program university link and academic fields', () => {
    const program = new Program({});
    const errors = program.validateSync()?.errors;

    expect(errors?.['universityId']).toBeDefined();
    expect(errors?.['name']).toBeDefined();
    expect(errors?.['level']).toBeDefined();
    expect(errors?.['subject']).toBeDefined();
  });

  it('accepts structured public university page content', () => {
    const university = new University({
      name: 'Example University',
      countryId: new Types.ObjectId(),
      publicProfile: {
        overview: 'A university overview.',
        costOfLiving: 'Contact the institution for current figures.',
        mapUrl: 'https://maps.google.com/?q=Example',
        metrics: [{ label: 'Programs', value: '40', detail: 'Available programs' }],
        highlights: [{ title: 'Research', description: 'Research opportunities.' }],
        faqs: [{ question: 'How do I apply?', answer: 'Submit an application online.' }],
      },
    });

    expect(university.validateSync()).toBeUndefined();
  });

  it('stores several titled brochures and requires a link for each', () => {
    const university = new University({
      name: 'Example University',
      countryId: new Types.ObjectId(),
      media: {
        brochureUrl: 'https://example.com/undergraduate.pdf',
        brochures: [
          { title: 'Undergraduate prospectus', url: 'https://example.com/undergraduate.pdf' },
          { title: 'Postgraduate prospectus', url: 'https://example.com/postgraduate.pdf' },
        ],
      },
    });
    expect(university.validateSync()).toBeUndefined();
    expect(university.media?.brochures).toHaveLength(2);

    const missingLink = new University({
      name: 'Example University',
      countryId: new Types.ObjectId(),
      media: { brochures: [{ title: 'No file yet' }] },
    });
    expect(missingLink.validateSync()?.errors['media.brochures.0.url']).toBeDefined();
  });
});

describe('public scholarships', () => {
  it('exposes only public-facing scholarship fields', () => {
    const fields = PUBLIC_SCHOLARSHIP_FIELDS.split(' ');
    expect(fields).toEqual(expect.arrayContaining(['name', 'provider', 'level', 'fundingType', 'deadline']));
    for (const internal of ['isActive', 'createdAt', 'updatedAt', '__v']) {
      expect(fields).not.toContain(internal);
    }
  });

  it('keeps the staff scholarship list behind authentication', async () => {
    const response = await request(createApp()).get('/api/v1/education/scholarships');
    expect(response.status).toBe(401);
  });
});

describe('bulk university import', () => {
  it('requires a signed-in user', async () => {
    const response = await request(createApp()).post('/api/v1/education/universities/bulk').send({ universities: [{ name: 'X' }] });
    expect(response.status).toBe(401);
  });

  it('is not allowed for counsellors', async () => {
    const token = signAccessToken({ sub: '507f1f77bcf86cd799439011', email: 'c@example.com', role: 'EDUCATION_COUNSELLOR' }, loadConfig());
    const response = await request(createApp()).post('/api/v1/education/universities/bulk').set('Authorization', `Bearer ${token}`).send({ universities: [{ name: 'X' }] });
    expect(response.status).toBe(403);
  });
});
