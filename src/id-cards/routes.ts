import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { requireAuth, requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { rateLimit } from '../lib/rate-limit.js';
import { objectId } from '../lib/validation.js';
import { cloudinarySignature } from '../media/routes.js';
import { Counter } from '../models/counter.js';
import { IdCard } from '../models/id-card.js';

/* =====================================================================
   ID cards API (/api/v1/id-cards)
   Public: verify a card (the QR code links here).
   Staff (hr.idcards): list, create, edit, revoke / restore, delete, and
   upload the photo and signature images.
   Card numbers: GLI-ID-2026-0001.
   ===================================================================== */

const wrap = (handler: (request: Request, response: Response) => Promise<void>): RequestHandler =>
  (request, response, next) => { handler(request, response).catch(next); };

export const ID_CARD_FOLDER = 'globelink/id-cards';
const CARD_PATTERN = /^GLI-ID-\d{4}-\d{4,}$/;

const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) => text(max).optional().transform((value) => value || undefined);
const isoDay = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid date.')
  .transform((value) => new Date(`${value}T00:00:00.000Z`))
  .refine((value) => !Number.isNaN(value.getTime()), 'Use a valid date.');

export function isIdCardImageUrl(value: string): boolean {
  return /^https:\/\/res\.cloudinary\.com\/[\w-]+\/image\/upload\/(?:[^?#\s]*\/)?globelink\/id-cards\/[^?#\s]+$/.test(value);
}
const imageUrl = z
  .union([z.literal(''), z.string().trim().max(500).refine(isIdCardImageUrl, 'Upload the image again.')])
  .optional()
  .transform((value) => value || undefined);

export const idCardInputSchema = z
  .object({
    employeeUserId: z.union([objectId, z.literal(''), z.null()]).optional().transform((value) => value || undefined),
    name: text(80).min(2, 'Enter the name.'),
    designation: text(80).min(2, 'Enter the designation.'),
    department: optionalText(80),
    employeeId: text(30).min(1, 'Enter the employee ID.'),
    bloodGroup: z.union([z.enum(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']), z.literal('')]).optional().transform((value) => value || undefined),
    photoUrl: imageUrl,
    photoX: z.coerce.number().min(-100).max(100).default(0),
    photoY: z.coerce.number().min(-100).max(100).default(0),
    photoZoom: z.coerce.number().min(0.5).max(4).default(1),
    issueDate: isoDay,
    validThru: isoDay,
    email: z.union([z.literal(''), z.string().trim().toLowerCase().email('Enter a valid email address.').max(200)]).optional().transform((value) => value || undefined),
    phone: optionalText(40),
    address: optionalText(160),
    website: optionalText(80),
    terms: z.array(text(260)).max(4).default([]).transform((items) => items.filter(Boolean)),
    signatureUrl: imageUrl,
    signatureName: optionalText(80),
  })
  .refine((input) => input.validThru > input.issueDate, { message: 'The card must be valid after the issue date.', path: ['validThru'] });

const PUBLIC_FIELDS = 'cardNumber status revokedAt name designation department employeeId photoUrl photoX photoY photoZoom issueDate validThru';
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function nextCardNumber(issueDate: Date): Promise<string> {
  const year = issueDate.getUTCFullYear();
  const counter = await Counter.findOneAndUpdate({ key: `id-card-${year}` }, { $inc: { value: 1 } }, { new: true, upsert: true, setDefaultsOnInsert: true });
  return `GLI-ID-${year}-${String(counter.value).padStart(4, '0')}`;
}

export function createIdCardsRouter(config: AppConfig): Router {
  const router = Router();

  /* ---------------- Public verification ---------------- */

  const verifyLimiter = rateLimit({ windowMs: 60_000, max: 60, message: 'Too many checks. Please wait a minute and try again.' });
  router.get('/public/:cardNumber', verifyLimiter, wrap(async (request, response) => {
    const cardNumber = String(request.params['cardNumber'] ?? '').trim().toUpperCase();
    if (!CARD_PATTERN.test(cardNumber)) throw new AppError('ID card was not found.', 404);
    const card = await IdCard.findOne({ cardNumber }).select(PUBLIC_FIELDS).lean();
    if (!card) throw new AppError('ID card was not found.', 404);
    response.json({ ...card, expired: card.validThru.getTime() < Date.now() - 86_400_000 });
  }));

  /* ---------------- Staff ---------------- */

  router.use(requireAuth(config), requirePermission('hr.idcards'));

  router.get('/', wrap(async (request, response) => {
    const query = z.object({ search: z.string().trim().max(120).optional() }).parse(request.query);
    const filter: Record<string, unknown> = {};
    if (query.search) {
      const search = new RegExp(escapeRegex(query.search), 'i');
      filter['$or'] = [{ name: search }, { cardNumber: search }, { employeeId: search }, { designation: search }];
    }
    const data = await IdCard.find(filter)
      .select('cardNumber status name designation department employeeId photoUrl issueDate validThru createdAt')
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
    response.json({ data });
  }));

  router.get('/next-number', wrap(async (request, response) => {
    const year = z.coerce.number().int().min(2000).max(2100).catch(new Date().getUTCFullYear()).parse(request.query['year']);
    const counter = await Counter.findOne({ key: `id-card-${year}` }).lean();
    response.json({ cardNumber: `GLI-ID-${year}-${String((counter?.value ?? 0) + 1).padStart(4, '0')}` });
  }));

  router.post('/upload-signature', wrap(async (_request, response) => {
    if (!config.CLOUDINARY_CLOUD_NAME || !config.CLOUDINARY_API_KEY || !config.CLOUDINARY_API_SECRET) {
      throw new AppError('Image uploads are not configured.', 503);
    }
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const allowedFormats = 'png,jpg,jpeg,webp';
    const parameters = { allowed_formats: allowedFormats, folder: ID_CARD_FOLDER, timestamp };
    response.json({
      uploadUrl: `https://api.cloudinary.com/v1_1/${config.CLOUDINARY_CLOUD_NAME}/image/upload`,
      apiKey: config.CLOUDINARY_API_KEY,
      timestamp,
      folder: ID_CARD_FOLDER,
      allowedFormats,
      signature: cloudinarySignature(parameters, config.CLOUDINARY_API_SECRET),
    });
  }));

  router.post('/', wrap(async (request, response) => {
    const input = idCardInputSchema.parse(request.body);
    const cardNumber = await nextCardNumber(input.issueDate);
    const card = await IdCard.create({ ...input, cardNumber, createdBy: request.auth!.userId, updatedBy: request.auth!.userId });
    response.status(201).json(card);
  }));

  router.get('/:id', wrap(async (request, response) => {
    const card = await IdCard.findById(objectId.parse(request.params['id'])).lean();
    if (!card) throw new AppError('ID card was not found.', 404);
    response.json(card);
  }));

  router.put('/:id', wrap(async (request, response) => {
    const id = objectId.parse(request.params['id']);
    const parsed = idCardInputSchema.parse(request.body);
    const set: Record<string, unknown> = { updatedBy: request.auth!.userId };
    const unset: Record<string, 1> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (value === undefined) unset[key] = 1;
      else set[key] = value;
    }
    const card = await IdCard.findByIdAndUpdate(id, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { new: true, runValidators: true });
    if (!card) throw new AppError('ID card was not found.', 404);
    response.json(card);
  }));

  router.patch('/:id/status', wrap(async (request, response) => {
    const { status } = z.object({ status: z.enum(['ACTIVE', 'REVOKED']) }).parse(request.body);
    const card = await IdCard.findByIdAndUpdate(
      objectId.parse(request.params['id']),
      status === 'REVOKED' ? { status, revokedAt: new Date(), updatedBy: request.auth!.userId } : { status, $unset: { revokedAt: 1 }, updatedBy: request.auth!.userId },
      { new: true },
    );
    if (!card) throw new AppError('ID card was not found.', 404);
    response.json(card);
  }));

  router.delete('/:id', wrap(async (request, response) => {
    const card = await IdCard.findByIdAndDelete(objectId.parse(request.params['id']));
    if (!card) throw new AppError('ID card was not found.', 404);
    response.status(204).end();
  }));

  return router;
}
