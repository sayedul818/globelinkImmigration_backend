import { randomUUID } from 'node:crypto';
import type { Request, Router } from 'express';
import { Types } from 'mongoose';
import { z, type ZodType } from 'zod';
import { hasPermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { IeltsBatch, IeltsCourse, IeltsEnrolment } from '../models/ielts.js';
import { IELTS_QUESTION_TYPES, IELTS_SKILLS, IELTS_TEST_KINDS, IELTS_TEST_STATUSES, IELTS_WRITING_TASKS, IeltsAttempt, IeltsTest } from '../models/ielts-tests.js';
import { Student } from '../models/education.js';
import { notifyStudent } from '../portal/notify.js';
import { criteriaBand, overallBand, publishProblems, writingBand, type Skill } from './scoring.js';

/* =====================================================================
   Practice and mock tests (staff side), mounted inside the IELTS router
   (everyone here has ielts.teach). Instructors build tests and mark the
   Writing and Speaking answers of students in their own batches; the
   Head of IELTS sees and edits everything.
   ===================================================================== */

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid identifier.');
const text = (max: number) => z.string().trim().max(max);
const link = z.string().trim().max(2000).refine((value) => /^https?:\/\/\S+$/i.test(value), 'Use a full link starting with https://');
const optionalLink = z.union([z.literal(''), link]).optional();

const questionInput = z.object({
  key: text(40).optional(),
  type: z.enum(IELTS_QUESTION_TYPES),
  prompt: text(4000).default(''),
  options: z.array(text(500)).max(12).default([]),
  answers: z.array(text(300)).max(12).default([]),
  imageUrl: optionalLink,
  task: z.enum(IELTS_WRITING_TASKS).optional(),
  minWords: z.coerce.number().int().min(0).max(1000).optional(),
  part: z.coerce.number().int().min(1).max(3).optional(),
  prepSeconds: z.coerce.number().int().min(0).max(600).optional(),
  speakSeconds: z.coerce.number().int().min(0).max(900).optional(),
});
const sectionInput = z.object({
  skill: z.enum(IELTS_SKILLS),
  title: text(200).default(''),
  instructions: text(3000).default(''),
  passage: z.string().max(40_000).default(''),
  audioUrl: optionalLink,
  audioPlays: z.coerce.number().int().min(0).max(10).default(0),
  questions: z.array(questionInput).max(80).default([]),
});
const testInput = z.object({
  title: text(200).min(1, 'Give the test a title.'),
  kind: z.enum(IELTS_TEST_KINDS).default('PRACTICE'),
  testType: z.enum(['ACADEMIC', 'GENERAL_TRAINING']).default('ACADEMIC'),
  description: text(3000).optional(),
  courseIds: z.array(objectId).max(50).default([]),
  status: z.enum(IELTS_TEST_STATUSES).default('DRAFT'),
  timeMinutes: z.coerce.number().int().min(0).max(600).default(0),
  showAnswers: z.boolean().default(true),
  maxAttempts: z.coerce.number().int().min(0).max(50).default(0),
  sections: z.array(sectionInput).max(12).default([]),
});
const criterion = z.coerce.number().int('Use whole bands (0–9) for each criterion.').min(0).max(9);
const markingInput = z.object({
  writing: z.array(z.object({ key: text(40), criteria: z.array(criterion).length(4), comment: text(4000).default('') })).max(4).default([]),
  speaking: z.object({ criteria: z.array(criterion).length(4), comment: text(4000).default('') }).nullable().default(null),
  feedback: text(4000).default(''),
});

/** Parses a body and explains the first problem in words (Zod's own message is too vague for a long form). */
function parse<T>(schema: ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  const where = issue.path
    .map((part, index, path) => (typeof part === 'number' ? `${String(path[index - 1] ?? '').replace(/s$/, '')} ${part + 1}` : ''))
    .filter(Boolean)
    .join(', ');
  throw new AppError(where ? `${where}: ${issue.message}` : issue.message, 400);
}

/** Gives every question a key and keeps keys unique inside the test. */
type Keyed<T extends { sections: { questions: { key?: string | undefined }[] }[] }> = Omit<T, 'sections'> & {
  sections: (Omit<T['sections'][number], 'questions'> & { questions: (T['sections'][number]['questions'][number] & { key: string })[] })[];
};
function withKeys<T extends { sections: { questions: { key?: string | undefined }[] }[] }>(input: T): Keyed<T> {
  const seen = new Set<string>();
  for (const section of input.sections) {
    for (const question of section.questions) {
      if (!question.key || seen.has(question.key)) question.key = `q${randomUUID().slice(0, 8)}`;
      seen.add(question.key);
    }
  }
  return input as unknown as Keyed<T>;
}

const isManager = (request: Request) => hasPermission(request.auth?.role ?? '', 'ielts.manage');
type Person = { _id?: unknown; firstName?: string | null; lastName?: string | null } | null;
const fullName = (person: Person) => (person ? `${person.firstName ?? ''} ${person.lastName ?? ''}`.trim() : '');

/** Students an instructor teaches (null = everyone, for the Head of IELTS). */
async function myStudentIds(request: Request): Promise<Types.ObjectId[] | null> {
  if (isManager(request)) return null;
  const batches = await IeltsBatch.find({ instructorIds: new Types.ObjectId(request.auth!.userId) }).select('_id').lean();
  const enrolments = await IeltsEnrolment.find({ batchId: { $in: batches.map((batch) => batch._id) } }).select('studentId').lean();
  return [...new Map(enrolments.map((enrolment) => [String(enrolment.studentId), enrolment.studentId as Types.ObjectId])).values()];
}

async function testFor(request: Request, id: unknown, edit = false) {
  const test = await IeltsTest.findById(objectId.parse(id));
  if (!test) throw new AppError('Test was not found.', 404);
  if (edit && !isManager(request) && String(test.createdBy) !== request.auth!.userId) {
    throw new AppError('Only the Head of IELTS or the instructor who made this test can change it.', 403);
  }
  return test;
}

/** Tells the students who can see a newly published test. */
async function announceTest(test: { _id: unknown; title: string; kind: string; courseIds?: unknown[] }) {
  const filter = test.courseIds?.length ? { courseId: { $in: test.courseIds }, status: 'ACTIVE' } : { status: 'ACTIVE' };
  const studentIds = [...new Set((await IeltsEnrolment.find(filter).select('studentId').lean()).map((enrolment) => String(enrolment.studentId)))];
  const what = test.kind === 'MOCK' ? 'mock test' : 'practice test';
  await Promise.all(studentIds.map((id) => notifyStudent(id, 'IELTS_UPDATE', `New ${what}: ${test.title}`, `Take it in your portal under ${test.kind === 'MOCK' ? 'Mock tests' : 'Practice'}.`)));
}

export function registerIeltsTestRoutes(router: Router): void {
  /* ---------- Tests ---------- */

  router.get('/tests', async (_request, response, next) => {
    try {
      const [tests, counts] = await Promise.all([
        IeltsTest.find().select('-sections.passage -sections.questions.answers').populate('createdBy', 'firstName lastName').populate('courseIds', 'title').sort({ updatedAt: -1 }).lean(),
        IeltsAttempt.aggregate<{ _id: Types.ObjectId; attempts: number; toMark: number }>([
          { $match: { status: { $ne: 'IN_PROGRESS' } } },
          { $group: { _id: '$testId', attempts: { $sum: 1 }, toMark: { $sum: { $cond: [{ $eq: ['$status', 'SUBMITTED'] }, 1, 0] } } } },
        ]),
      ]);
      const byTest = new Map(counts.map((count) => [String(count._id), count]));
      response.json(tests.map((test) => ({
        _id: test._id,
        title: test.title,
        kind: test.kind,
        testType: test.testType,
        status: test.status,
        timeMinutes: test.timeMinutes,
        skills: [...new Set(test.sections.map((section) => section.skill))],
        questions: test.sections.reduce((sum, section) => sum + section.questions.length, 0),
        courses: (test.courseIds as unknown as { title: string }[]).map((course) => course?.title).filter(Boolean),
        createdBy: fullName(test.createdBy as unknown as Person),
        createdById: String((test.createdBy as unknown as Person)?._id ?? ''),
        attempts: byTest.get(String(test._id))?.attempts ?? 0,
        toMark: byTest.get(String(test._id))?.toMark ?? 0,
        updatedAt: test.updatedAt,
      })));
    } catch (error) { next(error); }
  });

  router.post('/tests', async (request, response, next) => {
    try {
      const input = withKeys(parse(testInput, request.body));
      if (input.status === 'PUBLISHED') {
        const problems = publishProblems(input);
        if (problems.length) { response.status(400).json({ error: { code: 'NOT_READY', message: 'This test is not ready to publish yet.', problems } }); return; }
      }
      if (input.courseIds.length && (await IeltsCourse.countDocuments({ _id: { $in: input.courseIds } })) !== new Set(input.courseIds).size) {
        throw new AppError('One of the chosen courses was not found.', 400);
      }
      const test = await IeltsTest.create({ ...input, publishedAt: input.status === 'PUBLISHED' ? new Date() : undefined, createdBy: request.auth!.userId, updatedBy: request.auth!.userId });
      if (test.status === 'PUBLISHED') await announceTest(test);
      response.status(201).json(test);
    } catch (error) { next(error); }
  });

  router.get('/tests/:id', async (request, response, next) => {
    try {
      const test = await testFor(request, request.params['id']);
      const attempts = await IeltsAttempt.countDocuments({ testId: test._id, status: { $ne: 'IN_PROGRESS' } });
      response.json({ test, attempts, canEdit: isManager(request) || String(test.createdBy) === request.auth!.userId });
    } catch (error) { next(error); }
  });

  router.patch('/tests/:id', async (request, response, next) => {
    try {
      const test = await testFor(request, request.params['id'], true);
      const input = withKeys(parse(testInput, request.body));
      if (input.status === 'PUBLISHED') {
        const problems = publishProblems(input);
        if (problems.length) { response.status(400).json({ error: { code: 'NOT_READY', message: 'This test is not ready to publish yet.', problems } }); return; }
      }
      const firstPublish = input.status === 'PUBLISHED' && !test.publishedAt;
      test.set({ ...input, updatedBy: request.auth!.userId, ...(firstPublish ? { publishedAt: new Date() } : {}) });
      await test.save();
      if (firstPublish) await announceTest(test);
      response.json(test);
    } catch (error) { next(error); }
  });

  /** Deletes a test nobody has taken; a test with attempts is archived instead (results stay). */
  router.delete('/tests/:id', async (request, response, next) => {
    try {
      const test = await testFor(request, request.params['id'], true);
      if (await IeltsAttempt.exists({ testId: test._id })) {
        test.status = 'ARCHIVED';
        await test.save();
        response.json({ archived: true });
        return;
      }
      await test.deleteOne();
      response.status(204).end();
    } catch (error) { next(error); }
  });

  /* ---------- Results and marking ---------- */

  router.get('/attempts', async (request, response, next) => {
    try {
      const query = z.object({
        status: z.enum(['TO_MARK', 'MARKED', 'ALL']).default('TO_MARK'),
        batchId: objectId.optional(),
        testId: objectId.optional(),
      }).parse(request.query);
      const filter: Record<string, unknown> = {};
      if (query.status === 'TO_MARK') filter['status'] = 'SUBMITTED';
      else if (query.status === 'MARKED') filter['status'] = 'MARKED';
      else filter['status'] = { $ne: 'IN_PROGRESS' };
      if (query.testId) filter['testId'] = new Types.ObjectId(query.testId);

      let studentIds = await myStudentIds(request);
      if (query.batchId) {
        const inBatch = (await IeltsEnrolment.find({ batchId: query.batchId }).select('studentId').lean()).map((enrolment) => String(enrolment.studentId));
        studentIds = (studentIds ?? inBatch.map((id) => new Types.ObjectId(id))).filter((id) => inBatch.includes(String(id)));
      }
      if (studentIds) filter['studentId'] = { $in: studentIds };

      const attempts = await IeltsAttempt.find(filter)
        .select('testId studentId status submittedAt skillBands overallBand scores markedAt needsMarking')
        .populate('testId', 'title kind testType')
        .populate('studentId', 'firstName lastName clientId')
        .sort({ submittedAt: query.status === 'TO_MARK' ? 1 : -1 })
        .limit(300)
        .lean();
      response.json(attempts.map((attempt) => {
        const test = attempt.testId as unknown as { _id: unknown; title: string; kind: string; testType: string } | null;
        const student = attempt.studentId as unknown as { _id: unknown; firstName: string; lastName: string; clientId?: string } | null;
        return {
          _id: attempt._id,
          status: attempt.status,
          submittedAt: attempt.submittedAt,
          markedAt: attempt.markedAt,
          skillBands: attempt.skillBands ?? {},
          overallBand: attempt.overallBand ?? null,
          test: test ? { _id: test._id, title: test.title, kind: test.kind } : null,
          student: student ? { _id: student._id, name: fullName(student), clientId: student.clientId ?? '' } : null,
        };
      }));
    } catch (error) { next(error); }
  });

  router.get('/attempts/:id', async (request, response, next) => {
    try {
      const attempt = await IeltsAttempt.findById(objectId.parse(request.params['id'])).populate('markedBy', 'firstName lastName').lean();
      if (!attempt || attempt.status === 'IN_PROGRESS') throw new AppError('This attempt was not found or is still in progress.', 404);
      const scope = await myStudentIds(request);
      if (scope && !scope.some((id) => String(id) === String(attempt.studentId))) throw new AppError('This student is not in one of your batches.', 403);
      const [test, student] = await Promise.all([
        IeltsTest.findById(attempt.testId).lean(),
        Student.findById(attempt.studentId).select('firstName lastName clientId email').lean(),
      ]);
      if (!test) throw new AppError('The test for this attempt was deleted.', 404);
      response.json({
        attempt: { ...attempt, markedBy: fullName(attempt.markedBy as unknown as Person) },
        test,
        student: student ? { _id: student._id, name: fullName(student), clientId: student.clientId ?? '', email: student.email ?? '' } : null,
      });
    } catch (error) { next(error); }
  });

  /** Marks the Writing tasks and/or Speaking on the four IELTS criteria. */
  router.put('/attempts/:id/marking', async (request, response, next) => {
    try {
      const input = parse(markingInput, request.body);
      const attempt = await IeltsAttempt.findById(objectId.parse(request.params['id']));
      if (!attempt || attempt.status === 'IN_PROGRESS') throw new AppError('This attempt was not found or is still in progress.', 404);
      const scope = await myStudentIds(request);
      if (scope && !scope.some((id) => String(id) === String(attempt.studentId))) throw new AppError('This student is not in one of your batches.', 403);
      const test = await IeltsTest.findById(attempt.testId).lean();
      if (!test) throw new AppError('The test for this attempt was deleted.', 404);

      const essays = test.sections.filter((section) => section.skill === 'WRITING').flatMap((section) => section.questions.filter((question) => question.type === 'ESSAY'));
      const hasSpeaking = test.sections.some((section) => section.skill === 'SPEAKING');
      const marked = new Map(input.writing.map((item) => [item.key, item]));
      const unmarked = essays.filter((essay) => !marked.has(essay.key));
      if (unmarked.length) throw new AppError(`Mark every Writing task (${unmarked.length} left).`, 400);
      if (input.writing.some((item) => !essays.some((essay) => essay.key === item.key))) throw new AppError('A marked Writing task is not in this test.', 400);
      if (hasSpeaking && !input.speaking) throw new AppError('Mark the Speaking answers.', 400);

      const writingMarks = essays.map((essay) => {
        const item = marked.get(essay.key)!;
        return { key: essay.key, task: essay.task, criteria: item.criteria, band: criteriaBand(item.criteria), comment: item.comment };
      });
      const speakingMark = hasSpeaking && input.speaking
        ? { key: 'SPEAKING', criteria: input.speaking.criteria, band: criteriaBand(input.speaking.criteria), comment: input.speaking.comment }
        : null;

      const bands: Partial<Record<Skill, number>> = { ...Object.fromEntries(attempt.scores.map((score) => [score.skill, score.band])) };
      const writing = writingBand(writingMarks);
      if (writing !== undefined) bands.WRITING = writing;
      if (speakingMark) bands.SPEAKING = speakingMark.band;

      const wasMarked = attempt.status === 'MARKED';
      attempt.set({
        marks: [...writingMarks.map(({ task: _task, ...mark }) => mark), ...(speakingMark ? [speakingMark] : [])],
        skillBands: bands,
        overallBand: overallBand(bands),
        feedback: input.feedback,
        status: 'MARKED',
        needsMarking: false,
        markedBy: request.auth!.userId,
        markedAt: new Date(),
      });
      await attempt.save();
      const summary = [bands.WRITING !== undefined ? `Writing ${bands.WRITING.toFixed(1)}` : '', bands.SPEAKING !== undefined ? `Speaking ${bands.SPEAKING.toFixed(1)}` : ''].filter(Boolean).join(', ');
      await notifyStudent(attempt.studentId, 'IELTS_UPDATE', wasMarked ? `Marking updated: ${test.title}` : `${test.title} has been marked`, `${summary || 'Your answers have been marked'}. See the feedback in your portal under My performance.`);
      response.json({ attempt });
    } catch (error) { next(error); }
  });

}

/** Attempts waiting for marking that this person can mark (for the workspace home). */
export async function attemptsToMark(request: Request): Promise<number> {
  const scope = await myStudentIds(request);
  return IeltsAttempt.countDocuments({ status: 'SUBMITTED', ...(scope ? { studentId: { $in: scope } } : {}) });
}
