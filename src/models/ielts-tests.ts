import { Schema, model, type InferSchemaType } from 'mongoose';

/* =====================================================================
   IELTS practice and mock tests.
   A test has sections; each section is one skill (Listening, Reading,
   Writing or Speaking) with its passage or audio and its questions.
   A practice test covers one skill; a mock test covers all four.
   Listening and Reading are marked automatically. Writing and Speaking
   are marked by an instructor on the four IELTS criteria.
   ===================================================================== */

export const IELTS_TEST_KINDS = ['PRACTICE', 'MOCK'] as const;
export const IELTS_SKILLS = ['LISTENING', 'READING', 'WRITING', 'SPEAKING'] as const;
export const IELTS_TEST_STATUSES = ['DRAFT', 'PUBLISHED', 'ARCHIVED'] as const;
export const IELTS_ATTEMPT_STATUSES = ['IN_PROGRESS', 'SUBMITTED', 'MARKED'] as const;
/**
 * CHOICE: one option. MULTI: choose N options (each correct one is a mark).
 * TFNG / YNNG: True-False-Not Given / Yes-No-Not Given. TEXT: a typed answer
 * (gap fill, sentence or table completion, short answer).
 * ESSAY: a Writing task. SPEAKING: a recorded Speaking answer.
 */
export const IELTS_QUESTION_TYPES = ['CHOICE', 'MULTI', 'TFNG', 'YNNG', 'TEXT', 'ESSAY', 'SPEAKING'] as const;
export const IELTS_WRITING_TASKS = ['TASK_1', 'TASK_2'] as const;

export type IeltsSkill = (typeof IELTS_SKILLS)[number];
export type IeltsQuestionType = (typeof IELTS_QUESTION_TYPES)[number];

const questionSchema = new Schema(
  {
    /** Stable id inside the test; answers refer to it. */
    key: { type: String, required: true },
    type: { type: String, enum: IELTS_QUESTION_TYPES, required: true },
    prompt: { type: String, trim: true, default: '' },
    options: { type: [String], default: [] },
    /** Accepted answers. Never sent to a student while the test is in progress. */
    answers: { type: [String], default: [] },
    imageUrl: { type: String, trim: true },
    // Writing
    task: { type: String, enum: IELTS_WRITING_TASKS },
    minWords: { type: Number, min: 0 },
    // Speaking
    part: { type: Number, min: 1, max: 3 },
    prepSeconds: { type: Number, min: 0, max: 600 },
    speakSeconds: { type: Number, min: 0, max: 900 },
  },
  { _id: false },
);

const sectionSchema = new Schema(
  {
    skill: { type: String, enum: IELTS_SKILLS, required: true },
    title: { type: String, trim: true, default: '' },
    instructions: { type: String, trim: true, default: '' },
    /** Reading passage (plain text, blank lines between paragraphs). */
    passage: { type: String, default: '' },
    /** Listening recording. */
    audioUrl: { type: String, trim: true },
    /** How many times the recording can be played; 0 = no limit. */
    audioPlays: { type: Number, min: 0, max: 10, default: 0 },
    questions: { type: [questionSchema], default: [] },
  },
  { _id: false },
);

const ieltsTestSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    kind: { type: String, enum: IELTS_TEST_KINDS, required: true, default: 'PRACTICE' },
    testType: { type: String, enum: ['ACADEMIC', 'GENERAL_TRAINING'], required: true, default: 'ACADEMIC' },
    description: { type: String, trim: true },
    /** Courses whose students see this test; empty = every IELTS student. */
    courseIds: [{ type: Schema.Types.ObjectId, ref: 'IeltsCourse' }],
    status: { type: String, enum: IELTS_TEST_STATUSES, required: true, default: 'DRAFT' },
    /** Time allowed for the whole test; 0 = untimed. */
    timeMinutes: { type: Number, min: 0, max: 600, default: 0 },
    /** Show the correct answers after the student submits. */
    showAnswers: { type: Boolean, default: true },
    /** How many times a student may take it; 0 = no limit. */
    maxAttempts: { type: Number, min: 0, max: 50, default: 0 },
    sections: { type: [sectionSchema], default: [] },
    publishedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
ieltsTestSchema.index({ status: 1, kind: 1, updatedAt: -1 });

const answerSchema = new Schema(
  {
    key: { type: String, required: true },
    /** Chosen options or typed answers. */
    value: { type: [String], default: [] },
    /** Writing answer. */
    text: { type: String, default: '' },
    /** Speaking recording. */
    audioUrl: { type: String, trim: true },
  },
  { _id: false },
);

const skillScoreSchema = new Schema(
  {
    skill: { type: String, enum: IELTS_SKILLS, required: true },
    correct: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    band: { type: Number, min: 0, max: 9 },
  },
  { _id: false },
);

const criteriaMarkSchema = new Schema(
  {
    /** Writing: the question key. Speaking: "SPEAKING". */
    key: { type: String, required: true },
    /** Four IELTS criteria, each 0–9. */
    criteria: { type: [Number], default: [] },
    band: { type: Number, min: 0, max: 9 },
    comment: { type: String, trim: true, default: '' },
  },
  { _id: false },
);

const ieltsAttemptSchema = new Schema(
  {
    testId: { type: Schema.Types.ObjectId, ref: 'IeltsTest', required: true, index: true },
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true, index: true },
    status: { type: String, enum: IELTS_ATTEMPT_STATUSES, required: true, default: 'IN_PROGRESS' },
    startedAt: { type: Date, required: true, default: () => new Date() },
    /** When the time runs out (null when untimed). */
    deadlineAt: { type: Date },
    submittedAt: { type: Date },
    answers: { type: [answerSchema], default: [] },
    scores: { type: [skillScoreSchema], default: [] },
    marks: { type: [criteriaMarkSchema], default: [] },
    /** Estimated band per skill, e.g. { LISTENING: 6.5 }. */
    skillBands: {
      LISTENING: { type: Number },
      READING: { type: Number },
      WRITING: { type: Number },
      SPEAKING: { type: Number },
    },
    /** Only when all four skills have a band (mock tests). */
    overallBand: { type: Number },
    feedback: { type: String, trim: true, default: '' },
    needsMarking: { type: Boolean, default: false },
    markedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    markedAt: { type: Date },
  },
  { timestamps: true },
);
ieltsAttemptSchema.index({ studentId: 1, testId: 1, createdAt: -1 });
ieltsAttemptSchema.index({ status: 1, needsMarking: 1, submittedAt: -1 });

export type IeltsTestDocument = InferSchemaType<typeof ieltsTestSchema>;
export type IeltsAttemptDocument = InferSchemaType<typeof ieltsAttemptSchema>;
export const IeltsTest = model('IeltsTest', ieltsTestSchema);
export const IeltsAttempt = model('IeltsAttempt', ieltsAttemptSchema);
