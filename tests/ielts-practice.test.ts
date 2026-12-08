import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { IeltsBatch, IeltsEnrolment } from '../src/models/ielts.js';
import { IeltsAttempt, IeltsTest } from '../src/models/ielts-tests.js';
import { Student } from '../src/models/education.js';
import { User } from '../src/models/user.js';
import { gradeObjective, markQuestion, overallBand, publishProblems, rawToBand, roundBand, writingBand } from '../src/ielts/scoring.js';

const me = '507f1f77bcf86cd799439011';
const studentId = '507f1f77bcf86cd799439071';
const testId = '507f1f77bcf86cd799439091';
const attemptId = '507f1f77bcf86cd799439092';
const tokenFor = (role: string) => signAccessToken({ sub: me, email: `${role.toLowerCase()}@example.com`, role }, loadConfig());
const as = (role: string) => ({ Authorization: `Bearer ${tokenFor(role)}` });

function chain(value: unknown) {
  const query: Record<string, unknown> = {};
  for (const method of ['select', 'populate', 'sort', 'limit', 'lean', 'skip']) query[method] = () => query;
  query['then'] = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(value).then(resolve, reject);
  return query as never;
}

afterEach(() => vi.restoreAllMocks());

const readingTest = {
  _id: testId,
  title: 'Reading practice 1',
  kind: 'PRACTICE',
  testType: 'ACADEMIC',
  status: 'PUBLISHED',
  showAnswers: true,
  timeMinutes: 20,
  sections: [{
    skill: 'READING',
    title: 'Passage 1',
    passage: 'Bees communicate through dance.',
    questions: [
      { key: 'q1', type: 'TFNG', prompt: 'Bees dance.', options: [], answers: ['TRUE'] },
      { key: 'q2', type: 'TEXT', prompt: 'Bees communicate through ____.', options: [], answers: ['dance', 'dancing'] },
      { key: 'q3', type: 'MULTI', prompt: 'Choose TWO.', options: ['A', 'B', 'C', 'D'], answers: ['A', 'C'] },
      { key: 'q4', type: 'CHOICE', prompt: 'Pick one.', options: ['Yes', 'No'], answers: ['No'] },
    ],
  }],
};

describe('IELTS scoring', () => {
  it('rounds bands the IELTS way', () => {
    expect(roundBand(6.25)).toBe(6.5);
    expect(roundBand(6.75)).toBe(7);
    expect(roundBand(6.1)).toBe(6);
    expect(roundBand(9.4)).toBe(9);
  });

  it('converts Listening and Reading scores, scaling short tests to 40', () => {
    expect(rawToBand('LISTENING', 'ACADEMIC', 30, 40)).toBe(7);
    expect(rawToBand('LISTENING', 'ACADEMIC', 15, 20)).toBe(7);
    expect(rawToBand('READING', 'ACADEMIC', 30, 40)).toBe(7);
    expect(rawToBand('READING', 'GENERAL_TRAINING', 30, 40)).toBe(6);
    expect(rawToBand('READING', 'ACADEMIC', 0, 40)).toBe(0);
  });

  it('accepts other spellings, ignores case and spaces, and counts each right MULTI choice', () => {
    expect(markQuestion({ key: 'a', type: 'TEXT', answers: ['dance', 'dancing'] }, { key: 'a', value: ['  Dancing. '] })).toBe(1);
    expect(markQuestion({ key: 'a', type: 'TEXT', answers: ['dance'] }, { key: 'a', value: ['dances'] })).toBe(0);
    expect(markQuestion({ key: 'm', type: 'MULTI', answers: ['A', 'C'] }, { key: 'm', value: ['A', 'B'] })).toBe(1);
    // Ticking every box does not earn extra marks.
    expect(markQuestion({ key: 'm', type: 'MULTI', answers: ['A', 'C'] }, { key: 'm', value: ['B', 'D', 'A', 'C'] })).toBe(0);
  });

  it('grades a whole section', () => {
    const result = gradeObjective(readingTest, [
      { key: 'q1', value: ['TRUE'] },
      { key: 'q2', value: ['dance'] },
      { key: 'q3', value: ['A', 'C'] },
      { key: 'q4', value: ['Yes'] },
    ]);
    expect(result.scores).toEqual([{ skill: 'READING', correct: 4, total: 5, band: rawToBand('READING', 'ACADEMIC', 4, 5) }]);
    expect(result.earned).toEqual({ q1: 1, q2: 1, q3: 2, q4: 0 });
  });

  it('weights Writing Task 2 double and averages four skills for the overall band', () => {
    expect(writingBand([{ task: 'TASK_1', band: 6 }, { task: 'TASK_2', band: 7 }])).toBe(6.5);
    expect(overallBand({ LISTENING: 6.5, READING: 6.5, WRITING: 5, SPEAKING: 7 })).toBe(6.5);
    expect(overallBand({ LISTENING: 6.5, READING: 6.5 })).toBeUndefined();
  });

  it('explains what is missing before a test can be published', () => {
    expect(publishProblems(readingTest)).toEqual([]);
    const mock = { ...readingTest, kind: 'MOCK' };
    expect(publishProblems(mock)).toEqual(expect.arrayContaining(['A mock test needs a Listening section.', 'A mock test needs a Writing section.']));
    const broken = { ...readingTest, sections: [{ ...readingTest.sections[0]!, questions: [{ key: 'x', type: 'CHOICE', prompt: 'Pick', options: ['A', 'B'], answers: ['C'] }] }] };
    expect(publishProblems(broken)[0]).toMatch(/pick the right one/);
  });
});

describe('Practice tests (staff)', () => {
  it('are for the IELTS Department only', async () => {
    for (const role of ['EDUCATION_COUNSELLOR', 'CUSTOMER']) {
      expect((await request(createApp()).get('/api/v1/ielts/tests').set(as(role))).status, role).toBe(403);
    }
  });

  it('will not publish an unfinished test, and says why', async () => {
    const create = vi.spyOn(IeltsTest, 'create');
    const response = await request(createApp())
      .post('/api/v1/ielts/tests')
      .set(as('IELTS_INSTRUCTOR'))
      .send({ title: 'Mock 1', kind: 'MOCK', status: 'PUBLISHED', sections: [] });
    expect(response.status).toBe(400);
    expect(response.body.error.problems).toEqual(expect.arrayContaining(['Add at least one section.']));
    expect(create).not.toHaveBeenCalled();
  });

  it('names the question with a bad link instead of a vague error', async () => {
    const response = await request(createApp())
      .post('/api/v1/ielts/tests')
      .set(as('IELTS_HEAD'))
      .send({ title: 'Listening 1', sections: [{ skill: 'LISTENING', audioUrl: 'javascript:alert(1)', questions: [] }] });
    expect(response.status).toBe(400);
    expect(response.body.error.message).toMatch(/section 1.*https/i);
  });

  it('lets instructors mark only students in their own batches', async () => {
    vi.spyOn(IeltsAttempt, 'findById').mockResolvedValue({ _id: attemptId, status: 'SUBMITTED', studentId, testId } as never);
    vi.spyOn(IeltsBatch, 'find').mockReturnValue(chain([]));
    vi.spyOn(IeltsEnrolment, 'find').mockReturnValue(chain([]));
    const response = await request(createApp())
      .put(`/api/v1/ielts/attempts/${attemptId}/marking`)
      .set(as('IELTS_INSTRUCTOR'))
      .send({ writing: [], speaking: { criteria: [6, 6, 6, 6], comment: '' } });
    expect(response.status).toBe(403);
  });

  it('only takes whole bands for each criterion', async () => {
    const response = await request(createApp())
      .put(`/api/v1/ielts/attempts/${attemptId}/marking`)
      .set(as('IELTS_HEAD'))
      .send({ writing: [{ key: 'w1', criteria: [6.5, 6, 6, 6] }] });
    expect(response.status).toBe(400);
    expect(response.body.error.message).toMatch(/whole bands/);
  });
});

describe('Practice tests (student portal)', () => {
  function signedInStudent() {
    vi.spyOn(User, 'findById').mockResolvedValue({ _id: me, studentId, email: 'nadia@example.test' } as never);
    vi.spyOn(Student, 'findById').mockResolvedValue({ _id: studentId, firstName: 'Nadia', portalType: 'IELTS' } as never);
  }

  it('never sends the answers while the test is in progress', async () => {
    signedInStudent();
    vi.spyOn(IeltsAttempt, 'findById').mockResolvedValue({ _id: attemptId, studentId, testId, status: 'IN_PROGRESS', answers: [], scores: [], marks: [], startedAt: new Date() } as never);
    vi.spyOn(IeltsTest, 'findById').mockReturnValue(chain(readingTest));
    const response = await request(createApp()).get(`/api/v1/portal/ielts/attempts/${attemptId}`).set(as('CUSTOMER'));
    expect(response.status).toBe(200);
    const questions = response.body.test.sections[0].questions;
    expect(questions.every((question: Record<string, unknown>) => !('answers' in question))).toBe(true);
    // The student still learns how many options to choose.
    expect(questions.find((question: { key: string }) => question.key === 'q3').pick).toBe(2);
    expect(response.body.attempt.scores).toBeUndefined();
  });

  it("will not show another student's attempt", async () => {
    signedInStudent();
    vi.spyOn(IeltsAttempt, 'findById').mockResolvedValue({ _id: attemptId, studentId: '507f1f77bcf86cd799439079', testId, status: 'IN_PROGRESS', answers: [] } as never);
    const response = await request(createApp()).get(`/api/v1/portal/ielts/attempts/${attemptId}`).set(as('CUSTOMER'));
    expect(response.status).toBe(404);
  });

  it('is closed to visa-only students', async () => {
    vi.spyOn(User, 'findById').mockResolvedValue({ _id: me, studentId, email: 'nadia@example.test' } as never);
    vi.spyOn(Student, 'findById').mockResolvedValue({ _id: studentId, firstName: 'Nadia', portalType: 'VISA' } as never);
    expect((await request(createApp()).get('/api/v1/portal/ielts/tests').set(as('CUSTOMER'))).status).toBe(403);
  });
});
