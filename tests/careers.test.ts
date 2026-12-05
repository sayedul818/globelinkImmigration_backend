import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { applicationInputSchema, isAcceptingApplications, jobInputSchema } from '../src/careers/routes.js';
import { cvDownloadUrl, isCvPublicId, signParameters } from '../src/careers/cv-storage.js';
import { JobApplication, JobPost } from '../src/models/careers.js';

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());

describe('careers admin access', () => {
  it('requires a signed-in user for job management', async () => {
    expect((await request(createApp()).get('/api/v1/careers/jobs')).status).toBe(401);
    expect((await request(createApp()).get('/api/v1/careers/applications')).status).toBe(401);
  });

  it('is not available to counsellors', async () => {
    const response = await request(createApp()).get('/api/v1/careers/applications').set('Authorization', `Bearer ${tokenFor('EDUCATION_COUNSELLOR')}`);
    expect(response.status).toBe(403);
  });

  it('rejects a job post without the required fields before touching the database', async () => {
    const response = await request(createApp())
      .post('/api/v1/careers/jobs')
      .set('Authorization', `Bearer ${tokenFor('SUPER_ADMIN')}`)
      .send({ title: 'X' });
    expect(response.status).toBe(400);
  });
});

describe('job post validation', () => {
  it('accepts a complete job and drops empty list lines', () => {
    const job = jobInputSchema.parse({
      title: 'Student Counsellor',
      location: 'Dhaka, Bangladesh',
      employmentType: 'FULL_TIME',
      workplace: 'ON_SITE',
      summary: 'Guide students through university and visa applications.',
      responsibilities: ['Counsel students', '', 'Prepare applications'],
      requirements: [],
      benefits: [],
      deadline: '2027-01-31',
      status: 'PUBLISHED',
    });
    expect(job.responsibilities).toEqual(['Counsel students', 'Prepare applications']);
    expect(job.deadline).toBeInstanceOf(Date);
  });

  it('treats an empty deadline as no deadline', () => {
    const job = jobInputSchema.parse({ title: 'Visa Officer', location: 'Dhaka', employmentType: 'FULL_TIME', workplace: 'HYBRID', summary: 'Prepare student visa files.', deadline: '' });
    expect(job.deadline).toBeUndefined();
  });

  it('accepts applications only for published jobs before the deadline day ends', () => {
    expect(isAcceptingApplications({ status: 'PUBLISHED' })).toBe(true);
    expect(isAcceptingApplications({ status: 'DRAFT' })).toBe(false);
    expect(isAcceptingApplications({ status: 'CLOSED' })).toBe(false);
    expect(isAcceptingApplications({ status: 'PUBLISHED', deadline: new Date(Date.now() - 3 * 86_400_000) })).toBe(false);
    expect(isAcceptingApplications({ status: 'PUBLISHED', deadline: new Date() })).toBe(true);
  });
});

describe('job applications', () => {
  const valid = {
    firstName: 'Amina',
    lastName: 'Rahman',
    email: 'Amina@Example.com',
    phone: '+880 1700 000000',
    linkedInUrl: '',
    experienceYears: '3',
    cv: { publicId: 'globelink/careers/cv/abc123.pdf', originalName: 'amina-cv.pdf' },
    consent: true,
  };

  it('normalises a valid application', () => {
    const application = applicationInputSchema.parse(valid);
    expect(application.email).toBe('amina@example.com');
    expect(application.experienceYears).toBe(3);
    expect(application.linkedInUrl).toBeUndefined();
  });

  it('requires consent and a real link format', () => {
    expect(applicationInputSchema.safeParse({ ...valid, consent: false }).success).toBe(false);
    expect(applicationInputSchema.safeParse({ ...valid, linkedInUrl: 'javascript:alert(1)' }).success).toBe(false);
  });

  it('only accepts CVs from the private careers folder', () => {
    expect(isCvPublicId('globelink/careers/cv/abc123.pdf')).toBe(true);
    expect(isCvPublicId('globelink/careers/cv/abc123.docx')).toBe(true);
    expect(isCvPublicId('globelink/universities/brochure.pdf')).toBe(false);
    expect(isCvPublicId('globelink/careers/cv/../universities/x.pdf')).toBe(false);
    expect(isCvPublicId('globelink/careers/cv/script.exe')).toBe(false);
  });
});

describe('private CV links', () => {
  it('signs parameters in sorted order', () => {
    expect(signParameters({ b: '2', a: '1' }, 'secret')).toBe(signParameters({ a: '1', b: '2' }, 'secret'));
  });

  it('creates an expiring private download link', () => {
    const url = new URL(cvDownloadUrl({ CLOUDINARY_CLOUD_NAME: 'demo', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'secret' }, 'globelink/careers/cv/a.pdf'));
    expect(url.pathname).toBe('/v1_1/demo/raw/download');
    expect(url.searchParams.get('type')).toBe('private');
    expect(Number(url.searchParams.get('expires_at'))).toBeGreaterThan(Date.now() / 1000);
    expect(url.searchParams.get('signature')).toMatch(/^[a-f0-9]{40}$/);
  });
});

describe('applying without an account', () => {
  afterEach(() => vi.restoreAllMocks());
  const chain = (value: unknown) => ({ select: () => ({ lean: async () => value }) }) as never;
  const application = {
    firstName: 'Rahim', lastName: 'Uddin', email: 'rahim@example.com', phone: '01700000000',
    cv: { publicId: 'globelink/careers/cv/rahim.pdf', originalName: 'rahim.pdf' }, consent: true,
  };

  it('lets anyone upload a CV and apply: no sign-in is asked for', async () => {
    vi.spyOn(JobPost, 'findOne').mockReturnValue(chain(null));
    const app = createApp();
    expect((await request(app).post('/api/v1/careers/public/jobs/any-job/cv-upload')).status).toBe(410);
    const apply = await request(app).post('/api/v1/careers/public/jobs/any-job/apply').send(application);
    expect(apply.status).toBe(410);
    expect(apply.body.error.message).toMatch(/no longer accepting/);
  });

  it('still checks the form first', async () => {
    const response = await request(createApp()).post('/api/v1/careers/public/jobs/any-job/apply').send({ firstName: 'Rahim' });
    expect(response.status).toBe(400);
  });

  it('accepts one application per email for each job', async () => {
    vi.spyOn(JobPost, 'findOne').mockReturnValue(chain({ _id: '507f1f77bcf86cd799439099', title: 'Counsellor', status: 'PUBLISHED', deadline: null }));
    vi.spyOn(JobApplication, 'exists').mockResolvedValue({ _id: 'x' } as never);
    const response = await request(createApp()).post('/api/v1/careers/public/jobs/counsellor/apply').send(application);
    expect(response.status).toBe(409);
    expect(response.body.error.message).toMatch(/already applied/);
  });
});

describe('notes shared with the applicant', () => {
  const url = '/api/v1/careers/applications/507f1f77bcf86cd799439012/shared-notes';

  it('can only be added by careers managers', async () => {
    expect((await request(createApp()).post(url).send({ text: 'Hi' })).status).toBe(401);
    const counsellor = await request(createApp()).post(url).set('Authorization', `Bearer ${tokenFor('EDUCATION_COUNSELLOR')}`).send({ text: 'Hi' });
    expect(counsellor.status).toBe(403);
    const applicant = await request(createApp()).post(url).set('Authorization', `Bearer ${tokenFor('CUSTOMER')}`).send({ text: 'Hi' });
    expect(applicant.status).toBe(403);
  });

  it('rejects an empty note before touching the database', async () => {
    const response = await request(createApp()).post(url).set('Authorization', `Bearer ${tokenFor('SUPER_ADMIN')}`).send({ text: '   ' });
    expect(response.status).toBe(400);
  });

  it('rejects a bad note id when removing', async () => {
    const response = await request(createApp()).delete(`${url}/not-an-id`).set('Authorization', `Bearer ${tokenFor('SUPER_ADMIN')}`);
    expect(response.status).toBe(400);
  });
});

describe('application email log', () => {
  const url = '/api/v1/careers/applications/507f1f77bcf86cd799439012/emails';
  it('is for careers managers and needs a subject', async () => {
    expect((await request(createApp()).post(url).send({ subject: 'Hi' })).status).toBe(401);
    expect((await request(createApp()).post(url).set('Authorization', `Bearer ${tokenFor('HR_INTERN')}`).send({ subject: 'Hi' })).status).toBe(403);
    expect((await request(createApp()).post(url).set('Authorization', `Bearer ${tokenFor('HR_MANAGER')}`).send({ subject: '' })).status).toBe(400);
  });
});
