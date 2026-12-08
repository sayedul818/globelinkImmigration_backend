/* =====================================================================
   IELTS scoring. Every band here is an ESTIMATE for practice: the
   Listening and Reading tables are the commonly published conversions
   for a 40-question paper, and shorter tests are scaled to 40 first.
   ===================================================================== */

export type Skill = 'LISTENING' | 'READING' | 'WRITING' | 'SPEAKING';
export const SKILLS: Skill[] = ['LISTENING', 'READING', 'WRITING', 'SPEAKING'];
export const AUTO_TYPES = ['CHOICE', 'MULTI', 'TFNG', 'YNNG', 'TEXT'] as const;
const TFNG = ['TRUE', 'FALSE', 'NOT GIVEN'];
const YNNG = ['YES', 'NO', 'NOT GIVEN'];

export interface ScoringQuestion {
  key: string;
  type: string;
  prompt?: string | null | undefined;
  options?: string[] | null | undefined;
  answers?: string[] | null | undefined;
  task?: string | null | undefined;
  minWords?: number | null | undefined;
}
export interface ScoringSection {
  skill: string;
  title?: string | null | undefined;
  passage?: string | null | undefined;
  audioUrl?: string | null | undefined;
  questions: ScoringQuestion[];
}
export interface ScoringTest {
  kind: string;
  testType: string;
  sections: ScoringSection[];
}
export interface ScoringAnswer {
  key: string;
  value?: string[] | null | undefined;
  text?: string | null | undefined;
  audioUrl?: string | null | undefined;
}

/** Rounds to the nearest half band; .25 goes up to .5 and .75 up to the next whole band (as IELTS does). */
export const roundBand = (value: number) => Math.min(9, Math.max(0, Math.round(value * 2) / 2));

// [minimum raw score out of 40, band], highest first.
const LISTENING: [number, number][] = [[39, 9], [37, 8.5], [35, 8], [32, 7.5], [30, 7], [26, 6.5], [23, 6], [18, 5.5], [16, 5], [13, 4.5], [10, 4], [8, 3.5], [6, 3], [4, 2.5], [3, 2], [2, 1.5], [1, 1]];
const READING_ACADEMIC: [number, number][] = [[39, 9], [37, 8.5], [35, 8], [33, 7.5], [30, 7], [27, 6.5], [23, 6], [19, 5.5], [15, 5], [13, 4.5], [10, 4], [8, 3.5], [6, 3], [4, 2.5], [3, 2], [2, 1.5], [1, 1]];
const READING_GENERAL: [number, number][] = [[40, 9], [39, 8.5], [37, 8], [36, 7.5], [34, 7], [32, 6.5], [30, 6], [27, 5.5], [23, 5], [19, 4.5], [15, 4], [12, 3.5], [9, 3], [6, 2.5], [4, 2], [2, 1.5], [1, 1]];

/** Estimated band for a Listening or Reading score; a test with fewer than 40 marks is scaled to 40. */
export function rawToBand(skill: 'LISTENING' | 'READING', testType: string, correct: number, total: number): number {
  if (total <= 0) return 0;
  const raw = Math.round((Math.min(correct, total) / total) * 40);
  const table = skill === 'LISTENING' ? LISTENING : testType === 'GENERAL_TRAINING' ? READING_GENERAL : READING_ACADEMIC;
  return table.find(([minimum]) => raw >= minimum)?.[1] ?? 0;
}

/** Lower case, single spaces, no surrounding punctuation or articles-only differences in spacing. */
export const normalizeText = (value: string) =>
  value
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,;:!?"]+|[\s.,;:!?"]+$/g, '')
    .trim();

/** Marks a question is worth: MULTI is one mark per correct option, others one mark. */
export const questionMarks = (question: ScoringQuestion) => (question.type === 'MULTI' ? Math.max(1, question.answers?.length ?? 0) : 1);

/** Marks earned for one auto-marked question. */
export function markQuestion(question: ScoringQuestion, answer: ScoringAnswer | undefined): number {
  const given = (answer?.value ?? []).map((value) => value.trim()).filter(Boolean);
  const accepted = question.answers ?? [];
  if (!given.length || !accepted.length) return 0;
  switch (question.type) {
    case 'CHOICE':
    case 'TFNG':
    case 'YNNG':
      return normalizeText(given[0]!) === normalizeText(accepted[0]!) ? 1 : 0;
    case 'MULTI': {
      // Only as many choices as the question asks for count.
      const right = new Set(accepted.map(normalizeText));
      return [...new Set(given.map(normalizeText))].slice(0, accepted.length).filter((value) => right.has(value)).length;
    }
    case 'TEXT':
      return accepted.some((option) => normalizeText(option) === normalizeText(given[0]!)) ? 1 : 0;
    default:
      return 0;
  }
}

export interface ObjectiveResult {
  scores: { skill: Skill; correct: number; total: number; band: number }[];
  /** Marks earned per question key. */
  earned: Record<string, number>;
}

/** Marks every Listening and Reading question and estimates a band per skill. */
export function gradeObjective(test: ScoringTest, answers: ScoringAnswer[]): ObjectiveResult {
  const byKey = new Map(answers.map((answer) => [answer.key, answer]));
  const earned: Record<string, number> = {};
  const totals = new Map<'LISTENING' | 'READING', { correct: number; total: number }>();
  for (const section of test.sections) {
    if (section.skill !== 'LISTENING' && section.skill !== 'READING') continue;
    const sum = totals.get(section.skill) ?? { correct: 0, total: 0 };
    for (const question of section.questions) {
      if (!(AUTO_TYPES as readonly string[]).includes(question.type)) continue;
      const mark = markQuestion(question, byKey.get(question.key));
      earned[question.key] = mark;
      sum.correct += mark;
      sum.total += questionMarks(question);
    }
    totals.set(section.skill, sum);
  }
  return {
    earned,
    scores: [...totals].map(([skill, { correct, total }]) => ({ skill, correct, total, band: rawToBand(skill, test.testType, correct, total) })),
  };
}

/** True when the test has Writing or Speaking answers for an instructor to mark. */
export const needsInstructor = (test: ScoringTest) => test.sections.some((section) => section.skill === 'WRITING' || section.skill === 'SPEAKING');

/** A criterion score must be a whole band 0–9. */
export const criteriaBand = (criteria: number[]) => roundBand(criteria.reduce((sum, value) => sum + value, 0) / criteria.length);

/** Writing band: Task 2 counts twice as much as Task 1. */
export function writingBand(tasks: { task?: string | null | undefined; band: number }[]): number | undefined {
  if (!tasks.length) return undefined;
  const weight = (task?: string | null | undefined) => (task === 'TASK_2' ? 2 : 1);
  const total = tasks.reduce((sum, item) => sum + item.band * weight(item.task), 0);
  return roundBand(total / tasks.reduce((sum, item) => sum + weight(item.task), 0));
}

/** Overall band: the average of all four skills (only when all four have a band). */
export function overallBand(bands: Partial<Record<Skill, number | null | undefined>>): number | undefined {
  const values = SKILLS.map((skill) => bands[skill]);
  if (values.some((value) => typeof value !== 'number')) return undefined;
  return roundBand((values as number[]).reduce((sum, value) => sum + value, 0) / 4);
}

export const wordCount = (text: string) => (text.trim() ? text.trim().split(/\s+/).length : 0);

/** What has to be fixed before a test can be published. */
export function publishProblems(test: ScoringTest & { title?: string | null | undefined }): string[] {
  const problems: string[] = [];
  if (!test.sections.length) problems.push('Add at least one section.');
  const skills = new Set(test.sections.map((section) => section.skill));
  if (test.kind === 'PRACTICE' && skills.size > 1) problems.push('A practice test covers one skill. Make a mock test to combine skills.');
  if (test.kind === 'MOCK') {
    for (const skill of SKILLS) if (!skills.has(skill)) problems.push(`A mock test needs a ${skill.charAt(0) + skill.slice(1).toLowerCase()} section.`);
  }
  test.sections.forEach((section, sectionIndex) => {
    const where = `Section ${sectionIndex + 1}${section.title ? ` (${section.title})` : ''}`;
    if (!section.questions.length) problems.push(`${where} has no questions.`);
    if (section.skill === 'LISTENING' && !section.audioUrl) problems.push(`${where} needs its recording.`);
    if (section.skill === 'READING' && !section.passage?.trim()) problems.push(`${where} needs its reading passage.`);
    section.questions.forEach((question, questionIndex) => {
      const label = `${where}, question ${questionIndex + 1}`;
      const allowed = section.skill === 'WRITING' ? ['ESSAY'] : section.skill === 'SPEAKING' ? ['SPEAKING'] : [...AUTO_TYPES];
      if (!allowed.includes(question.type)) problems.push(`${label}: this question type does not belong in a ${section.skill.toLowerCase()} section.`);
      if (!question.prompt?.trim() && question.type !== 'TFNG' && question.type !== 'YNNG') problems.push(`${label}: write the question.`);
      if (!question.prompt?.trim() && (question.type === 'TFNG' || question.type === 'YNNG')) problems.push(`${label}: write the statement.`);
      const options = (question.options ?? []).map((option) => option.trim()).filter(Boolean);
      const answers = (question.answers ?? []).map((answer) => answer.trim()).filter(Boolean);
      if (question.type === 'CHOICE' && (options.length < 2 || !answers[0] || !options.includes(answers[0]))) problems.push(`${label}: add at least two options and pick the right one.`);
      if (question.type === 'MULTI' && (options.length < 3 || answers.length < 2 || answers.some((answer) => !options.includes(answer)))) problems.push(`${label}: add at least three options and pick two or more right ones.`);
      if (question.type === 'TFNG' && !TFNG.includes(answers[0] ?? '')) problems.push(`${label}: choose True, False or Not Given as the answer.`);
      if (question.type === 'YNNG' && !YNNG.includes(answers[0] ?? '')) problems.push(`${label}: choose Yes, No or Not Given as the answer.`);
      if (question.type === 'TEXT' && !answers.length) problems.push(`${label}: add the accepted answer (and any other spellings).`);
    });
  });
  return problems;
}
