import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { requireAuth, requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { objectId } from '../lib/validation.js';
import { cloudinarySignature } from '../media/routes.js';
import { Counter } from '../models/counter.js';
import { HR_LETTER_GENDERS, HR_LETTER_TYPES, HrLetter } from '../models/hr-letter.js';

/* =====================================================================
   HR letters API (/api/v1/hr-letters) — staff only (hr.letters).
   NOC, visa cover and offer letters: list, create, edit, duplicate,
   delete, plus a signed upload for a signature image.
   Reference numbers: GLI/HR/NOC/2026/011, GLI/HR/CL-TH/2026/112 and
   GLI/HR/OL/2026/004.
   ===================================================================== */

const wrap = (handler: (request: Request, response: Response) => Promise<void>): RequestHandler =>
  (request, response, next) => { handler(request, response).catch(next); };

export const HR_LETTER_FOLDER = 'globelink/hr-letters';

const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) => text(max).optional().transform((value) => value || undefined);
const isoDay = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid date.')
  .transform((value) => new Date(`${value}T00:00:00.000Z`))
  .refine((value) => !Number.isNaN(value.getTime()), 'Use a valid date.');
const optionalDay = z.union([isoDay, z.literal(''), z.null()]).optional().transform((value) => (value instanceof Date ? value : undefined));

export function isHrLetterImageUrl(value: string): boolean {
  return /^https:\/\/res\.cloudinary\.com\/[\w-]+\/image\/upload\/(?:[^?#\s]*\/)?globelink\/hr-letters\/[^?#\s]+$/.test(value);
}

export const hrLetterInputSchema = z
  .object({
    type: z.enum(HR_LETTER_TYPES),
    refNumber: optionalText(60),
    letterDate: isoDay,
    personName: text(120).min(2, 'Enter the employee name.'),
    gender: z.enum(HR_LETTER_GENDERS).default('MALE'),
    relation: optionalText(30),
    guardianName: optionalText(120),
    passportNo: optionalText(30),
    nid: optionalText(30),
    employeeId: optionalText(40),
    employmentType: optionalText(40),
    designation: optionalText(120),
    department: optionalText(120),
    joiningDate: optionalDay,
    salary: optionalText(60),
    mobile: optionalText(40),
    email: z.union([z.literal(''), z.string().trim().toLowerCase().email('Enter a valid email address.').max(200)]).optional().transform((value) => value || undefined),
    country: optionalText(80),
    visaType: optionalText(60),
    purpose: optionalText(80),
    places: optionalText(200),
    travelFrom: optionalDay,
    travelTo: optionalDay,
    resumeDate: optionalDay,
    honorific: optionalText(20),
    reportingTo: optionalText(120),
    workLocation: optionalText(200),
    workingDays: optionalText(80),
    workingHours: optionalText(80),
    weeklyHoliday: optionalText(80),
    salaryWords: optionalText(200),
    probation: optionalText(60),
    responsibilities: optionalText(4000),
    showAcceptance: z.boolean().default(true),
    applicationId: z.union([objectId, z.literal(''), z.null()]).optional().transform((value) => value || undefined),
    title: optionalText(120),
    subtitle: optionalText(120),
    recipient: optionalText(600),
    subject: optionalText(300),
    salutation: optionalText(80),
    body: text(12000).min(10, 'Write the letter text.'),
    closing: optionalText(80),
    showTable: z.boolean().default(true),
    signatoryName: optionalText(120),
    signatoryDesignation: optionalText(120),
    signatoryOrganisation: optionalText(120),
    signatureUrl: z
      .union([z.literal(''), z.string().trim().max(500).refine(isHrLetterImageUrl, 'Upload the signature again.')])
      .optional()
      .transform((value) => value || undefined),
    fontSize: z.coerce.number().min(11).max(16).default(13.5),
  })
  .refine((input) => !input.travelFrom || !input.travelTo || input.travelTo >= input.travelFrom, {
    message: 'The return date must be on or after the departure date.',
    path: ['travelTo'],
  });

const COUNTRY_CODES: Record<string, string> = {
  thailand: 'TH', malaysia: 'MY', india: 'IN', singapore: 'SG', indonesia: 'ID', vietnam: 'VN', nepal: 'NP', bhutan: 'BT',
  'sri lanka': 'LK', maldives: 'MV', china: 'CN', 'hong kong': 'HK', japan: 'JP', 'south korea': 'KR', korea: 'KR',
  'united kingdom': 'UK', uk: 'UK', england: 'UK', 'united states': 'US', usa: 'US', america: 'US', canada: 'CA',
  australia: 'AU', 'new zealand': 'NZ', 'saudi arabia': 'SA', 'united arab emirates': 'AE', uae: 'AE', dubai: 'AE',
  qatar: 'QA', oman: 'OM', kuwait: 'KW', bahrain: 'BH', turkey: 'TR', turkiye: 'TR', egypt: 'EG', germany: 'DE',
  france: 'FR', italy: 'IT', spain: 'ES', netherlands: 'NL', switzerland: 'CH', russia: 'RU', schengen: 'EU',
};

export function countryCode(country?: string): string {
  const key = (country ?? '').trim().toLowerCase();
  if (!key) return 'XX';
  return COUNTRY_CODES[key] ?? key.replace(/[^a-z]/g, '').slice(0, 2).toUpperCase().padEnd(2, 'X');
}

type HrLetterType = (typeof HR_LETTER_TYPES)[number];

export function formatRef(type: HrLetterType, year: number, sequence: number, country?: string): string {
  const number = String(sequence).padStart(3, '0');
  if (type === 'NOC') return `GLI/HR/NOC/${year}/${number}`;
  if (type === 'OFFER_LETTER') return `GLI/HR/OL/${year}/${number}`;
  return `GLI/HR/CL-${countryCode(country)}/${year}/${number}`;
}

async function nextRefNumber(type: HrLetterType, letterDate: Date, country?: string): Promise<string> {
  const year = letterDate.getUTCFullYear();
  const counter = await Counter.findOneAndUpdate(
    { key: `hr-letter-${type.toLowerCase()}-${year}` },
    { $inc: { value: 1 } },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  );
  return formatRef(type, year, counter.value, country);
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isDuplicateKey = (error: unknown) => typeof error === 'object' && error !== null && (error as { code?: number }).code === 11000;

export function createHrLettersRouter(config: AppConfig): Router {
  const router = Router();
  router.use(requireAuth(config), requirePermission('hr.letters'));

  router.get('/', wrap(async (request, response) => {
    const query = z
      .object({
        type: z.enum(HR_LETTER_TYPES).optional(),
        search: z.string().trim().max(120).optional(),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(25),
      })
      .parse(request.query);
    const filter: Record<string, unknown> = {};
    if (query.type) filter['type'] = query.type;
    if (query.search) {
      const search = new RegExp(escapeRegex(query.search), 'i');
      filter['$or'] = [{ personName: search }, { refNumber: search }, { passportNo: search }, { country: search }, { employeeId: search }, { designation: search }];
    }
    const [data, total] = await Promise.all([
      HrLetter.find(filter)
        .select('type refNumber letterDate personName passportNo designation department joiningDate country purpose travelFrom travelTo signatoryName signatoryDesignation signatoryOrganisation createdAt')
        .sort({ createdAt: -1 })
        .skip((query.page - 1) * query.pageSize)
        .limit(query.pageSize)
        .lean(),
      HrLetter.countDocuments(filter),
    ]);
    response.json({ data, pagination: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) } });
  }));

  /** The reference the next letter will most likely get (shown before saving). */
  router.get('/next-ref', wrap(async (request, response) => {
    const query = z
      .object({
        type: z.enum(HR_LETTER_TYPES),
        year: z.coerce.number().int().min(2000).max(2100).catch(new Date().getUTCFullYear()),
        country: z.string().trim().max(80).optional(),
      })
      .parse(request.query);
    const counter = await Counter.findOne({ key: `hr-letter-${query.type.toLowerCase()}-${query.year}` }).lean();
    response.json({ refNumber: formatRef(query.type, query.year, (counter?.value ?? 0) + 1, query.country) });
  }));

  router.post('/upload-signature', wrap(async (_request, response) => {
    if (!config.CLOUDINARY_CLOUD_NAME || !config.CLOUDINARY_API_KEY || !config.CLOUDINARY_API_SECRET) {
      throw new AppError('Image uploads are not configured.', 503);
    }
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const allowedFormats = 'png,jpg,jpeg,webp';
    const parameters = { allowed_formats: allowedFormats, folder: HR_LETTER_FOLDER, timestamp };
    response.json({
      uploadUrl: `https://api.cloudinary.com/v1_1/${config.CLOUDINARY_CLOUD_NAME}/image/upload`,
      apiKey: config.CLOUDINARY_API_KEY,
      timestamp,
      folder: HR_LETTER_FOLDER,
      allowedFormats,
      signature: cloudinarySignature(parameters, config.CLOUDINARY_API_SECRET),
    });
  }));

  router.post('/', wrap(async (request, response) => {
    const input = hrLetterInputSchema.parse(request.body);
    const refNumber = input.refNumber ?? (await nextRefNumber(input.type, input.letterDate, input.country));
    try {
      const letter = await HrLetter.create({ ...input, refNumber, createdBy: request.auth!.userId, updatedBy: request.auth!.userId });
      response.status(201).json(letter);
    } catch (error) {
      if (isDuplicateKey(error)) throw new AppError(`The reference ${refNumber} is already used. Use another reference.`, 409);
      throw error;
    }
  }));

  router.get('/:id', wrap(async (request, response) => {
    const letter = await HrLetter.findById(objectId.parse(request.params['id'])).lean();
    if (!letter) throw new AppError('Letter was not found.', 404);
    response.json(letter);
  }));

  router.put('/:id', wrap(async (request, response) => {
    const id = objectId.parse(request.params['id']);
    const parsed = hrLetterInputSchema.parse(request.body);
    const existing = await HrLetter.findById(id).select('type refNumber').lean();
    if (!existing) throw new AppError('Letter was not found.', 404);
    if (existing.type !== parsed.type) throw new AppError('The letter type cannot be changed.', 400);
    const set: Record<string, unknown> = { updatedBy: request.auth!.userId, refNumber: parsed.refNumber ?? existing.refNumber };
    const unset: Record<string, 1> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key === 'refNumber') continue;
      if (value === undefined) unset[key] = 1;
      else set[key] = value;
    }
    try {
      const letter = await HrLetter.findByIdAndUpdate(id, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { new: true, runValidators: true });
      response.json(letter);
    } catch (error) {
      if (isDuplicateKey(error)) throw new AppError(`The reference ${String(set['refNumber'])} is already used. Use another reference.`, 409);
      throw error;
    }
  }));

  router.post('/:id/duplicate', wrap(async (request, response) => {
    const source = await HrLetter.findById(objectId.parse(request.params['id'])).lean();
    if (!source) throw new AppError('Letter was not found.', 404);
    const { _id, refNumber: _ref, createdAt: _createdAt, updatedAt: _updatedAt, createdBy: _createdBy, applicationId: _applicationId, ...copy } = source as typeof source & { createdAt?: Date; updatedAt?: Date };
    const letterDate = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
    const refNumber = await nextRefNumber(source.type, letterDate, source.country ?? undefined);
    const letter = await HrLetter.create({ ...copy, letterDate, refNumber, createdBy: request.auth!.userId, updatedBy: request.auth!.userId });
    response.status(201).json(letter);
  }));

  router.delete('/:id', wrap(async (request, response) => {
    const letter = await HrLetter.findByIdAndDelete(objectId.parse(request.params['id']));
    if (!letter) throw new AppError('Letter was not found.', 404);
    response.status(204).end();
  }));

  return router;
}
