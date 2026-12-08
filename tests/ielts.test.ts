import request from 'supertest';
import { Types } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { IeltsBatch, IeltsClass, IeltsCourse, IeltsEnrolment, IeltsLesson } from '../src/models/ielts.js';
import { Student } from '../src/models/education.js';
import { User } from '../src/models/user.js';

const me = '507f1f77bcf86cd799439011';
const someoneElse = '507f1f77bcf86cd799439099';
const batchId = '507f1f77bcf86cd799439061';
const studentId = '507f1f77bcf86cd799439071';
const tokenFor = (role: string, sub = me) => signAccessToken({ sub, email: `${role.toLowerCase()}@example.com`, role }, loadConfig());
const as = (role: string) => ({ Authorization: `Bearer ${tokenFor(role)}` });

/** A stand-in for a Mongoose query: chainable, and awaitable. */
function chain(value: unknown) {
  const query: Record<string, unknown> = {};
  for (const method of ['select', 'populate', 'sort', 'limit', 'lean', 'skip']) query[method] = () => query;
  query['then'] = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(value).then(resolve, reject);
  return query as never;
}

afterEach(() => vi.restoreAllMocks());

describe('IELTS Department access', () => {
  it('needs an IELTS role (or an executive)', async () => {
    const app = createApp();
    expect((await request(app).get('/api/v1/ielts/courses')).status).toBe(401);
    for (const role of ['EDUCATION_COUNSELLOR', 'MARKETING_EXECUTIVE', 'HR_MANAGER', 'CUSTOMER']) {
      expect((await request(app).get('/api/v1/ielts/courses').set(as(role))).status, role).toBe(403);
    }
  });

  it('lets instructors read courses but only the Head of IELTS create them', async () => {
    vi.spyOn(IeltsCourse, 'find').mockReturnValue(chain([]));
    vi.spyOn(IeltsLesson, 'aggregate').mockResolvedValue([] as never);
    vi.spyOn(IeltsBatch, 'aggregate').mockResolvedValue([] as never);
    const app = createApp();
    expect((await request(app).get('/api/v1/ielts/courses').set(as('IELTS_INSTRUCTOR'))).status).toBe(200);
    expect((await request(app).post('/api/v1/ielts/courses').set(as('IELTS_INSTRUCTOR')).send({ title: 'IELTS Academic' })).status).toBe(403);
    // The head gets past permissions; an empty title is refused by the form check.
    expect((await request(app).post('/api/v1/ielts/courses').set(as('IELTS_HEAD')).send({ title: '' })).status).toBe(400);
    expect((await request(app).post('/api/v1/ielts/courses').set(as('CEO')).send({ title: '' })).status).toBe(400);
  });

  it('keeps instructors to the batches they teach', async () => {
    vi.spyOn(IeltsBatch, 'findById').mockReturnValue(chain({ _id: batchId, name: 'Evening', instructorIds: [someoneElse] }));
    const create = vi.spyOn(IeltsClass, 'create');
    const response = await request(createApp())
      .post(`/api/v1/ielts/batches/${batchId}/classes`)
      .set(as('IELTS_INSTRUCTOR'))
      .send({ title: 'Writing Task 2', startsAt: '2026-12-20T13:00:00Z' });
    expect(response.status).toBe(403);
    expect(response.body.error.message).toMatch(/other instructors/);
    expect(create).not.toHaveBeenCalled();
  });

  it('lets an instructor schedule a class for their own batch and tells the students', async () => {
    vi.spyOn(IeltsBatch, 'findById').mockReturnValue(chain({ _id: batchId, name: 'Evening', instructorIds: [me] }));
    const create = vi.spyOn(IeltsClass, 'create').mockResolvedValue({ _id: 'class_1' } as never);
    vi.spyOn(IeltsEnrolment, 'find').mockReturnValue(chain([{ studentId }]));
    vi.spyOn(User, 'findOne').mockReturnValue(chain(null));
    const response = await request(createApp())
      .post(`/api/v1/ielts/batches/${batchId}/classes`)
      .set(as('IELTS_INSTRUCTOR'))
      .send({ title: 'Writing Task 2', startsAt: '2026-12-20T13:00:00Z', meetingUrl: 'https://meet.google.com/abc-defg-hij' });
    expect(response.status).toBe(201);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ title: 'Writing Task 2', batchId, instructorId: me }));
  });

  it('only accepts https links for meetings and recordings', async () => {
    vi.spyOn(IeltsBatch, 'findById').mockReturnValue(chain({ _id: batchId, name: 'Evening', instructorIds: [me] }));
    const response = await request(createApp())
      .post(`/api/v1/ielts/batches/${batchId}/classes`)
      .set(as('IELTS_INSTRUCTOR'))
      .send({ title: 'Speaking', startsAt: '2026-12-20T13:00:00Z', meetingUrl: 'javascript:alert(1)' });
    expect(response.status).toBe(400);
  });
});

describe('Enrolling students', () => {
  it('adds the IELTS pages to a visa student’s portal', async () => {
    vi.spyOn(IeltsBatch, 'findById').mockReturnValue(chain({ _id: batchId, name: 'Evening', courseId: 'course_1', instructorIds: [] }));
    vi.spyOn(Student, 'findById').mockReturnValue(chain({ _id: studentId, firstName: 'Nadia', portalType: undefined }));
    vi.spyOn(IeltsEnrolment, 'exists').mockResolvedValue(null as never);
    const create = vi.spyOn(IeltsEnrolment, 'create').mockResolvedValue({ _id: 'enrolment_1' } as never);
    const update = vi.spyOn(Student, 'updateOne').mockResolvedValue({} as never);
    vi.spyOn(User, 'findOne').mockReturnValue(chain(null));
    const response = await request(createApp()).post(`/api/v1/ielts/batches/${batchId}/enrolments`).set(as('IELTS_HEAD')).send({ studentId, targetBand: 7 });
    expect(response.status).toBe(201);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ studentId, batchId, courseId: 'course_1', targetBand: 7 }));
    expect(update).toHaveBeenCalledWith({ _id: studentId }, { $set: { portalType: 'BOTH' } });
  });

  it('is for the Head of IELTS, not instructors', async () => {
    const response = await request(createApp()).post(`/api/v1/ielts/batches/${batchId}/enrolments`).set(as('IELTS_INSTRUCTOR')).send({ studentId });
    expect(response.status).toBe(403);
  });

  it('refuses half bands that are not real IELTS bands', async () => {
    vi.spyOn(IeltsBatch, 'findById').mockReturnValue(chain({ _id: batchId, name: 'Evening', courseId: 'course_1', instructorIds: [] }));
    const response = await request(createApp()).post(`/api/v1/ielts/batches/${batchId}/enrolments`).set(as('IELTS_HEAD')).send({ studentId, targetBand: 6.3 });
    expect(response.status).toBe(400);
  });

  it('takes attendance only for students in the batch', async () => {
    const item = { batchId, set: vi.fn(), save: vi.fn() };
    vi.spyOn(IeltsClass, 'findById').mockResolvedValue(item as never);
    vi.spyOn(IeltsBatch, 'findById').mockReturnValue(chain({ _id: batchId, instructorIds: [me] }));
    vi.spyOn(IeltsEnrolment, 'find').mockReturnValue(chain([{ studentId }]));
    const response = await request(createApp())
      .put('/api/v1/ielts/classes/507f1f77bcf86cd799439081/attendance')
      .set(as('IELTS_INSTRUCTOR'))
      .send({ records: [{ studentId: '507f1f77bcf86cd799439072', status: 'PRESENT' }] });
    expect(response.status).toBe(400);
    expect(item.save).not.toHaveBeenCalled();
  });

  it('saves attendance for a class whose batch is stored as an ObjectId', async () => {
    // Saved classes hold batchId as an ObjectId, not a string.
    const item = { batchId: new Types.ObjectId(batchId), set: vi.fn(), save: vi.fn().mockResolvedValue(undefined), attendance: [], attendanceTakenAt: null };
    vi.spyOn(IeltsClass, 'findById').mockResolvedValue(item as never);
    vi.spyOn(IeltsBatch, 'findById').mockReturnValue(chain({ _id: batchId, instructorIds: [me] }));
    vi.spyOn(IeltsEnrolment, 'find').mockReturnValue(chain([{ studentId }]));
    const response = await request(createApp())
      .put('/api/v1/ielts/classes/507f1f77bcf86cd799439081/attendance')
      .set(as('IELTS_INSTRUCTOR'))
      .send({ records: [{ studentId, status: 'PRESENT' }] });
    expect(response.status).toBe(200);
    expect(item.set).toHaveBeenCalledWith(expect.objectContaining({ attendance: [{ studentId, status: 'PRESENT' }] }));
    expect(item.save).toHaveBeenCalled();
  });
});

describe('Portal type', () => {
  it('can be chosen when a counsellor gives portal access', async () => {
    vi.spyOn(Student, 'findById').mockResolvedValue({ _id: studentId, email: 'nadia@example.test', firstName: 'Nadia', lastName: 'Islam' } as never);
    vi.spyOn(User, 'findOne').mockReturnValue(chain(null));
    vi.spyOn(User, 'create').mockResolvedValue({} as never);
    const update = vi.spyOn(Student, 'updateOne').mockResolvedValue({} as never);
    const response = await request(createApp())
      .post(`/api/v1/portal/staff/students/${studentId}/access`)
      .set(as('EDUCATION_COUNSELLOR'))
      .send({ portalType: 'IELTS' });
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ email: 'nadia@example.test', portalType: 'IELTS' });
    expect(update).toHaveBeenCalledWith({ _id: studentId }, { $set: { portalType: 'IELTS' } });
  });

  it('only accepts IELTS, VISA or BOTH', async () => {
    const response = await request(createApp())
      .patch(`/api/v1/portal/staff/students/${studentId}/portal-type`)
      .set(as('EDUCATION_COUNSELLOR'))
      .send({ portalType: 'JOB' });
    expect(response.status).toBe(400);
  });

  it('keeps the IELTS pages hidden for visa-only students', async () => {
    vi.spyOn(User, 'findById').mockResolvedValue({ _id: me, studentId, email: 'nadia@example.test' } as never);
    vi.spyOn(Student, 'findById').mockResolvedValue({ _id: studentId, firstName: 'Nadia', portalType: 'VISA' } as never);
    const response = await request(createApp()).get('/api/v1/portal/ielts').set(as('CUSTOMER'));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ enabled: false });
  });
});
