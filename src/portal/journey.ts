import { randomInt } from 'node:crypto';

/* =====================================================================
   Student journey shown in the applicant portal. Staff move each
   student along these stages; the order matters.
   ===================================================================== */

export const JOURNEY_STAGES = [
  'PROFILE_ASSESSMENT',
  'DOCUMENTS',
  'UNIVERSITY_APPLICATION',
  'OFFER_LETTER',
  'TUITION_PAID',
  'VISA_FILED',
  'VISA_DECISION',
  'PRE_DEPARTURE',
  'TRAVELLED',
] as const;

export type JourneyStage = (typeof JOURNEY_STAGES)[number];

/** Readable temporary password, e.g. "glk-7KQ2-9MPX" (no 0/O or 1/I/L to avoid mix-ups). */
export function temporaryPassword(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const block = () => Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join('');
  return `glk-${block()}-${block()}`;
}
