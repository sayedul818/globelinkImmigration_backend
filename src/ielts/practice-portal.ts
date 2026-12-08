import type { Request, Router } from 'express';
import { Types, type HydratedDocument } from 'mongoose';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { cloudinarySignature } from '../media/routes.js';
import { IeltsEnrolment } from '../models/ielts.js';
import { IeltsAttempt, IeltsTest, type IeltsAttemptDocument } from '../models/ielts-tests.js';
import { User } from '../models/user.js';
import { findStudentForUser, portalTypeOf, showsIelts } from '../portal/access.js';
import { gradeObjective, needsInstructor, overallBand, SKILLS, type Skill } from './scoring.js';

/* =====================================================================
   Practice and mock tests in the student portal: the list, taking a test
   (timer enforced on the server), autosave, submit, Speaking recordings,
   results and "My performance". Answers are never sent to the student
   before they submit.
   ===================================================================== */

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid identifier.');
/** Extra time after the deadline for the last autosave to arrive. */
const GRACE_MS = 60_000;
const RECORDING_FORMATS = 'webm,weba,ogg,oga,mp3,m4a,mp4,wav,aac';

type Person = { firstName?: string | null; lastName?: string | null } | null;
const fullName = (person: Person) => (person ? `${person.firstName ?? ''} ${person.lastName ?? ''}`.trim() : '');
type TestLike = NonNullable<Awaited<ReturnType<typeof loadTest>>>;
type AttemptDoc = HydratedDocument<IeltsAttemptDocument>;

const loadTest = (id: unknown) => IeltsTest.findById(id).lean();

async function ieltsStudent(request: Request) {
  const student = await findStudentForUser(request.auth!.userId);
  if (!student || !showsIelts(portalTypeOf(student))) throw new AppError('IELTS is not part of your portal.', 403);
  return student;
}

/** Published tests this student can see: tests for their courses, plus tests open to every IELTS student. */
async function visibleFilter(studentId: unknown) {
  const courseIds = (await IeltsEnrolment.find({ studentId, status: { $ne: 'WITHDRAWN' } }).select('courseId').lean()).map((enrolment) => enrolment.courseId);
  return { status: 'PUBLISHED', $or: [{ courseIds: { $size: 0 } }, { courseIds: { $in: courseIds } }] };
}

/** The test as the student sees it; the right answers only once they have submitted (and the test allows it). */
function shapeTest(test: TestLike, reveal: boolean) {
  return {
    id: String(test._id),
    title: test.title,
    kind: test.kind,
    testType: test.testType,
    description: test.description ?? '',
    timeMinutes: test.timeMinutes ?? 0,
    showAnswers: test.showAnswers,
    sections: test.sections.map((section) => ({
      skill: section.skill,
      title: section.title ?? '',
      instructions: section.instructions ?? '',
      passage: section.passage ?? '',
      audioUrl: section.audioUrl ?? '',
      audioPlays: section.audioPlays ?? 0,
      questions: section.questions.map((question) => ({
        key: question.key,
        type: question.type,
        prompt: question.prompt ?? '',
        options: question.options ?? [],
        imageUrl: question.imageUrl ?? '',
        task: question.task ?? null,
        minWords: question.minWords ?? null,
        part: question.part ?? null,
        prepSeconds: question.prepSeconds ?? null,
        speakSeconds: question.speakSeconds ?? null,
        // "Choose TWO letters": the student needs to know how many to pick.
        pick: question.type === 'MULTI' ? question.answers.length : null,
        ...(reveal ? { answers: question.answers } : {}),
      })),
    })),
  };
}

/** Marks what can be marked automatically and hands Writing/Speaking to the instructors. */
function finish(attempt: AttemptDoc, test: TestLike) {
  const { scores } = gradeObjective(test, attempt.answers);
  const manual = needsInstructor(test);
  const bands: Partial<Record<Skill, number>> = Object.fromEntries(scores.map((score) => [score.skill, score.band]));
  attempt.set({
    status: manual ? 'SUBMITTED' : 'MARKED',
    needsMarking: manual,
    submittedAt: new Date(),
    scores,
    skillBands: bands,
    overallBand: overallBand(bands),
    ...(manual ? {} : { markedAt: new Date() }),
  });
}

/** An attempt whose time ran out is submitted with whatever was saved. */
async function expireIfLate(attempt: AttemptDoc, test: TestLike | null) {
  if (attempt.status !== 'IN_PROGRESS' || !attempt.deadlineAt || !test) return false;
  if (Date.now() <= attempt.deadlineAt.getTime() + GRACE_MS) return false;
  finish(attempt, test);
  await attempt.save();
  return true;
}

async function attemptFor(request: Request, id: unknown) {
  const student = await ieltsStudent(request);
  const attempt = await IeltsAttempt.findById(objectId.parse(id));
  if (!attempt || String(attempt.studentId) !== String(student._id)) throw new AppError('Attempt was not found.', 404);
  const test = await loadTest(attempt.testId);
  if (!test) throw new AppError('This test is no longer available.', 404);
  await expireIfLate(attempt, test);
  return { student, attempt, test };
}

const bandsOf = (attempt: { skillBands?: Partial<Record<Skill, number | null>> | null }) =>
  Object.fromEntries(SKILLS.filter((skill) => typeof attempt.skillBands?.[skill] === 'number').map((skill) => [skill, attempt.skillBands![skill]])) as Partial<Record<Skill, number>>;

export function registerIeltsPracticeRoutes(router: Router, config: AppConfig): void {
  const self = requirePermission('portal.self.read');

  const answersInput = z.object({
    answers: z.array(z.object({
      key: z.string().trim().max(40),
      value: z.array(z.string().trim().max(300)).max(12).default([]),
      text: z.string().max(30_000).default(''),
      audioUrl: z.string().trim().max(2000).optional(),
    })).max(400),
  });

  /** Keeps only answers to questions in this test, and only recordings stored for this attempt. */
  function cleanAnswers(attempt: AttemptDoc, test: TestLike, answers: z.infer<typeof answersInput>['answers']) {
    const keys = new Set(test.sections.flatMap((section) => section.questions.map((question) => question.key)));
    const folder = `/globelink/ielts-speaking/${String(attempt._id)}/`;
    return answers.filter((answer) => keys.has(answer.key)).map((answer) => {
      let audioUrl = answer.audioUrl ?? '';
      if (audioUrl) {
        const ours = config.CLOUDINARY_CLOUD_NAME ? audioUrl.startsWith(`https://res.cloudinary.com/${config.CLOUDINARY_CLOUD_NAME}/`) && audioUrl.includes(folder) : /^https:\/\/\S+$/i.test(audioUrl);
        if (!ours) throw new AppError('That recording was not saved through the portal. Record it again.', 400);
      }
      return { key: answer.key, value: answer.value, text: answer.text, ...(audioUrl ? { audioUrl } : {}) };
    });
  }

  router.get('/ielts/tests', self, async (request, response, next) => {
    try {
      const student = await ieltsStudent(request);
      const tests = await IeltsTest.find(await visibleFilter(student._id)).sort({ kind: 1, publishedAt: -1 }).lean();
      const attempts = await IeltsAttempt.find({ studentId: student._id, testId: { $in: tests.map((test) => test._id) } }).sort({ createdAt: -1 });
      const byId = new Map(tests.map((test) => [String(test._id), test]));
      for (const attempt of attempts) await expireIfLate(attempt, byId.get(String(attempt.testId)) ?? null);
      response.json(tests.map((test) => {
        const mine = attempts.filter((attempt) => String(attempt.testId) === String(test._id));
        const open = mine.find((attempt) => attempt.status === 'IN_PROGRESS');
        const latest = mine.find((attempt) => attempt.status !== 'IN_PROGRESS');
        return {
          id: String(test._id),
          title: test.title,
          kind: test.kind,
          testType: test.testType,
          description: test.description ?? '',
          skills: [...new Set(test.sections.map((section) => section.skill))],
          questions: test.sections.reduce((sum, section) => sum + section.questions.length, 0),
          timeMinutes: test.timeMinutes ?? 0,
          maxAttempts: test.maxAttempts ?? 0,
          attemptsUsed: mine.length,
          inProgress: open ? String(open._id) : null,
          latest: latest ? { attemptId: String(latest._id), status: latest.status, skillBands: bandsOf(latest), overallBand: latest.overallBand ?? null, submittedAt: latest.submittedAt } : null,
        };
      }));
    } catch (error) { next(error); }
  });

  /** Starts a test, or carries on with the one already started. */
  router.post('/ielts/tests/:id/attempts', self, async (request, response, next) => {
    try {
      const student = await ieltsStudent(request);
      const test = await IeltsTest.findOne({ _id: objectId.parse(request.params['id']), ...(await visibleFilter(student._id)) }).lean();
      if (!test) throw new AppError('This test is not available to you.', 404);
      const open = await IeltsAttempt.findOne({ studentId: student._id, testId: test._id, status: 'IN_PROGRESS' });
      if (open && !(await expireIfLate(open, test))) {
        response.json({ attemptId: String(open._id), resumed: true });
        return;
      }
      const used = await IeltsAttempt.countDocuments({ studentId: student._id, testId: test._id });
      if (test.maxAttempts && used >= test.maxAttempts) {
        throw new AppError(`You have used all ${test.maxAttempts} attempt${test.maxAttempts === 1 ? '' : 's'} for this test.`, 409);
      }
      const now = new Date();
      const attempt = await IeltsAttempt.create({
        testId: test._id,
        studentId: student._id,
        startedAt: now,
        ...(test.timeMinutes ? { deadlineAt: new Date(now.getTime() + test.timeMinutes * 60_000) } : {}),
      });
      response.status(201).json({ attemptId: String(attempt._id), resumed: false });
    } catch (error) { next(error); }
  });

  router.get('/ielts/attempts/:id', self, async (request, response, next) => {
    try {
      const { attempt, test } = await attemptFor(request, request.params['id']);
      const done = attempt.status !== 'IN_PROGRESS';
      const reveal = done && test.showAnswers;
      const { earned } = done ? gradeObjective(test, attempt.answers) : { earned: {} };
      const marker = attempt.status === 'MARKED' && attempt.markedBy ? await User.findById(attempt.markedBy).select('firstName lastName').lean() : null;
      response.json({
        serverNow: new Date(),
        test: shapeTest(test, reveal),
        attempt: {
          id: String(attempt._id),
          status: attempt.status,
          startedAt: attempt.startedAt,
          deadlineAt: attempt.deadlineAt ?? null,
          submittedAt: attempt.submittedAt ?? null,
          answers: attempt.answers.map((answer) => ({ key: answer.key, value: answer.value, text: answer.text ?? '', audioUrl: answer.audioUrl ?? '' })),
          ...(done
            ? {
                scores: attempt.scores.map((score) => ({ skill: score.skill, correct: score.correct, total: score.total, band: score.band ?? null })),
                skillBands: bandsOf(attempt),
                overallBand: attempt.overallBand ?? null,
                // Right or wrong per question is only shown when the test shows answers.
                earned: reveal ? earned : {},
                marks: attempt.status === 'MARKED' ? attempt.marks.map((mark) => ({ key: mark.key, criteria: mark.criteria, band: mark.band ?? null, comment: mark.comment ?? '' })) : [],
                feedback: attempt.status === 'MARKED' ? attempt.feedback ?? '' : '',
                markedBy: fullName(marker),
                markedAt: attempt.markedAt ?? null,
              }
            : {}),
        },
      });
    } catch (error) { next(error); }
  });

  /** Autosave. */
  router.put('/ielts/attempts/:id/answers', self, async (request, response, next) => {
    try {
      const { answers } = answersInput.parse(request.body);
      const { attempt, test } = await attemptFor(request, request.params['id']);
      if (attempt.status !== 'IN_PROGRESS') throw new AppError('Time is up. Your saved answers were submitted.', 409);
      attempt.set({ answers: cleanAnswers(attempt, test, answers) });
      await attempt.save();
      response.json({ savedAt: new Date() });
    } catch (error) { next(error); }
  });

  router.post('/ielts/attempts/:id/submit', self, async (request, response, next) => {
    try {
      const { answers } = answersInput.parse(request.body ?? { answers: [] });
      const { attempt, test } = await attemptFor(request, request.params['id']);
      if (attempt.status !== 'IN_PROGRESS') {
        response.json({ status: attempt.status, alreadySubmitted: true });
        return;
      }
      if (answers.length) attempt.set({ answers: cleanAnswers(attempt, test, answers) });
      finish(attempt, test);
      await attempt.save();
      response.json({ status: attempt.status, alreadySubmitted: false });
    } catch (error) { next(error); }
  });

  /** Lets the browser upload one Speaking recording straight to Cloudinary, into this attempt's folder. */
  router.post('/ielts/attempts/:id/recording-sign', self, async (request, response, next) => {
    try {
      const { key } = z.object({ key: z.string().trim().max(40) }).parse(request.body);
      const { attempt, test } = await attemptFor(request, request.params['id']);
      if (attempt.status !== 'IN_PROGRESS') throw new AppError('This test has already been submitted.', 409);
      if (!test.sections.some((section) => section.skill === 'SPEAKING' && section.questions.some((question) => question.key === key))) {
        throw new AppError('This is not a Speaking question in your test.', 400);
      }
      if (!config.CLOUDINARY_CLOUD_NAME || !config.CLOUDINARY_API_KEY || !config.CLOUDINARY_API_SECRET) {
        throw new AppError('Recordings cannot be saved right now. Please tell your instructor.', 503);
      }
      const folder = `globelink/ielts-speaking/${String(attempt._id)}`;
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const parameters = { allowed_formats: RECORDING_FORMATS, folder, timestamp };
      response.json({
        cloudName: config.CLOUDINARY_CLOUD_NAME,
        apiKey: config.CLOUDINARY_API_KEY,
        timestamp,
        folder,
        allowedFormats: RECORDING_FORMATS,
        signature: cloudinarySignature(parameters, config.CLOUDINARY_API_SECRET),
      });
    } catch (error) { next(error); }
  });

  /** "My performance": estimated bands per skill over time, mock test history, and what is waiting for marking. */
  router.get('/ielts/performance', self, async (request, response, next) => {
    try {
      const student = await ieltsStudent(request);
      const [attempts, enrolments] = await Promise.all([
        IeltsAttempt.find({ studentId: student._id, status: { $ne: 'IN_PROGRESS' } }).populate('testId', 'title kind').sort({ submittedAt: 1 }).lean(),
        IeltsEnrolment.find({ studentId: student._id, status: { $ne: 'WITHDRAWN' } }).select('targetBand').lean(),
      ]);
      const rows = attempts.map((attempt) => {
        const test = attempt.testId as unknown as { _id: Types.ObjectId; title: string; kind: string } | null;
        return { attemptId: String(attempt._id), title: test?.title ?? 'Deleted test', kind: test?.kind ?? 'PRACTICE', status: attempt.status, submittedAt: attempt.submittedAt ?? null, skillBands: bandsOf(attempt), overallBand: attempt.overallBand ?? null };
      });
      const targets = enrolments.map((enrolment) => enrolment.targetBand).filter((band): band is number => typeof band === 'number');
      response.json({
        targetBand: targets.length ? Math.max(...targets) : null,
        skills: Object.fromEntries(SKILLS.map((skill) => {
          const history = rows.filter((row) => typeof row.skillBands[skill] === 'number').map((row) => ({ attemptId: row.attemptId, title: row.title, kind: row.kind, band: row.skillBands[skill]!, date: row.submittedAt }));
          return [skill, { latest: history.at(-1)?.band ?? null, best: history.length ? Math.max(...history.map((item) => item.band)) : null, count: history.length, history: history.slice(-12) }];
        })),
        mocks: rows.filter((row) => row.kind === 'MOCK').reverse(),
        recent: [...rows].reverse().slice(0, 20),
        waiting: rows.filter((row) => row.status === 'SUBMITTED').length,
      });
    } catch (error) { next(error); }
  });
}
