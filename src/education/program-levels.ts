import { z } from 'zod';

/** Study levels a programme can have, in the order staff pick them. */
export const programLevels = ['DIPLOMA', 'FOUNDATION', 'BACHELOR', 'MASTER', 'PHD', 'LANGUAGE'] as const;
export type ProgramLevel = (typeof programLevels)[number];

/** Older level names still stored on some programmes, and what they mean now. */
export const legacyProgramLevels: Record<string, ProgramLevel> = {
  UNDERGRADUATE: 'BACHELOR',
  POSTGRADUATE: 'MASTER',
  RESEARCH: 'PHD',
};

/** Every value the database may hold (new names plus the older ones). */
export const storedProgramLevels = [...programLevels, ...Object.keys(legacyProgramLevels)];

/** Accepts a new or older level name and always gives back the new one. */
export const programLevelSchema = z.preprocess(
  (value) => (typeof value === 'string' ? legacyProgramLevels[value.toUpperCase()] ?? value.toUpperCase() : value),
  z.enum(programLevels),
);

/** The stored values that mean this level, for searching. */
export function storedValuesFor(level: ProgramLevel): string[] {
  return [level, ...Object.entries(legacyProgramLevels).filter(([, now]) => now === level).map(([old]) => old)];
}
