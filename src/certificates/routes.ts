import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { requireAuth, requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { rateLimit } from '../lib/rate-limit.js';
import { objectId } from '../lib/validation.js';
import { cloudinarySignature } from '../media/routes.js';
import { Counter } from '../models/counter.js';
import { CERTIFICATE_ALIGNMENTS, Certificate } from '../models/certificate.js';

/* =====================================================================
   Certificates API (/api/v1/certificates)
   Public: verify a certificate by its ID (the QR code links here).
   Staff (certificate.manage): create, edit, duplicate, revoke and delete
   internship certificates, and upload signature / seal / logo images.
   ===================================================================== */

const wrap = (handler: (request: Request, response: Response) => Promise<void>): RequestHandler =>
  (request, response, next) => { handler(request, response).catch(next); };

export const CERTIFICATE_FOLDER = 'globelink/certificates';
const ID_PATTERN = /^GI-INT-\d{4}-\d{3,}$/;

const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) => text(max).optional().transform((value) => value || undefined);
const isoDay = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid date.')
  .transform((value) => new Date(`${value}T00:00:00.000Z`))
  .refine((value) => !Number.isNaN(value.getTime()), 'Use a valid date.');

/** Only images uploaded to Globelink's own certificate folder on Cloudinary. */
export function isCertificateImageUrl(value: string): boolean {
  return /^https:\/\/res\.cloudinary\.com\/[\w-]+\/image\/upload\/(?:[^?#\s]*\/)?globelink\/certificates\/[^?#\s]+$/.test(value);
}
const imageUrl = z
  .union([z.literal(''), z.string().trim().max(500).refine(isCertificateImageUrl, 'Upload the image again.')])
  .optional()
  .transform((value) => value || undefined);

export const certificateInputSchema = z
  .object({
    studentName: text(120).min(2, 'Enter the student name.'),
    registrationNumber: optionalText(60),
    position: text(120).min(2, 'Enter the internship position.'),
    department: text(120).min(2, 'Enter the department.'),
    duration: text(60).min(2, 'Enter the internship duration.'),
    startDate: isoDay,
    endDate: isoDay,
    issueDate: isoDay,
    title: text(80).min(2, 'Enter the certificate title.'),
    subtitle: optionalText(120),
    presentedLine: optionalText(160),
    body: text(2500).min(10, 'Write the certificate text.'),
    achievement: optionalText(600),
    signatories: z
      .array(z.object({ name: optionalText(100), designation: optionalText(100), signatureUrl: imageUrl }))
      .max(2)
      .default([])
      .transform((items) => items.filter((item) => item.name || item.designation || item.signatureUrl)),
    showSeal: z.boolean().default(true),
    sealUrl: imageUrl,
    logoUrl: imageUrl,
    style: z
      .object({
        titleSize: z.coerce.number().min(32).max(80).default(54),
        nameSize: z.coerce.number().min(30).max(96).default(58),
        bodySize: z.coerce.number().min(12).max(24).default(16),
        align: z.enum(CERTIFICATE_ALIGNMENTS).default('center'),
      })
      .default({ titleSize: 54, nameSize: 58, bodySize: 16, align: 'center' }),
  })
  .refine((input) => input.endDate >= input.startDate, { message: 'The end date must be on or after the start date.', path: ['endDate'] })
  .refine((input) => Boolean(input.signatories[0]?.name), { message: 'Enter the authorised signatory name.', path: ['signatories', 0, 'name'] });

const PUBLIC_FIELDS =
  'certificateId status revokedAt studentName registrationNumber position department duration startDate endDate issueDate title subtitle presentedLine body achievement signatories showSeal sealUrl logoUrl style';

function formatId(year: number, sequence: number) {
  return `GI-INT-${year}-${String(sequence).padStart(3, '0')}`;
}

/** Reserves the next certificate ID for the issue year, e.g. GI-INT-2026-001. */
async function nextCertificateId(issueDate: Date): Promise<string> {
  const year = issueDate.getUTCFullYear();
  const counter = await Counter.findOneAndUpdate(
    { key: `certificate-internship-${year}` },
    { $inc: { value: 1 } },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  );
  return formatId(year, counter.value);
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function createCertificatesRouter(config: AppConfig): Router {
  const router = Router();

  /* ---------------- Public verification ---------------- */

  const verifyLimiter = rateLimit({ windowMs: 60_000, max: 60, message: 'Too many checks. Please wait a minute and try again.' });

  router.get('/public/:certificateId', verifyLimiter, wrap(async (request, response) => {
    const certificateId = String(request.params['certificateId'] ?? '').trim().toUpperCase();
    if (!ID_PATTERN.test(certificateId)) throw new AppError('Certificate was not found.', 404);
    const certificate = await Certificate.findOne({ certificateId }).select(PUBLIC_FIELDS).lean();
    if (!certificate) throw new AppError('Certificate was not found.', 404);
    response.json(certificate);
  }));

  /* ---------------- Staff ---------------- */

  router.use(requireAuth(config), requirePermission('certificate.manage'));

  router.get('/', wrap(async (request, response) => {
    const query = z
      .object({
        search: z.string().trim().max(120).optional(),
        status: z.enum(['VALID', 'REVOKED']).optional(),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(25),
      })
      .parse(request.query);
    const filter: Record<string, unknown> = {};
    if (query.status) filter['status'] = query.status;
    if (query.search) {
      const search = new RegExp(escapeRegex(query.search), 'i');
      filter['$or'] = [{ studentName: search }, { certificateId: search }, { registrationNumber: search }, { position: search }];
    }
    const [data, total] = await Promise.all([
      Certificate.find(filter)
        .select('certificateId status studentName registrationNumber position department duration startDate endDate issueDate createdAt updatedAt')
        .sort({ createdAt: -1 })
        .skip((query.page - 1) * query.pageSize)
        .limit(query.pageSize)
        .lean(),
      Certificate.countDocuments(filter),
    ]);
    response.json({ data, pagination: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) } });
  }));

  /** The ID the next certificate for this year will most likely get (shown in the preview). */
  router.get('/next-id', wrap(async (request, response) => {
    const year = z.coerce.number().int().min(2000).max(2100).catch(new Date().getUTCFullYear()).parse(request.query['year']);
    const counter = await Counter.findOne({ key: `certificate-internship-${year}` }).lean();
    response.json({ certificateId: formatId(year, (counter?.value ?? 0) + 1) });
  }));

  router.post('/upload-signature', wrap(async (_request, response) => {
    if (!config.CLOUDINARY_CLOUD_NAME || !config.CLOUDINARY_API_KEY || !config.CLOUDINARY_API_SECRET) {
      throw new AppError('Image uploads are not configured.', 503);
    }
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const allowedFormats = 'png,jpg,jpeg,webp';
    const parameters = { allowed_formats: allowedFormats, folder: CERTIFICATE_FOLDER, timestamp };
    response.json({
      uploadUrl: `https://api.cloudinary.com/v1_1/${config.CLOUDINARY_CLOUD_NAME}/image/upload`,
      apiKey: config.CLOUDINARY_API_KEY,
      timestamp,
      folder: CERTIFICATE_FOLDER,
      allowedFormats,
      signature: cloudinarySignature(parameters, config.CLOUDINARY_API_SECRET),
    });
  }));

  router.post('/', wrap(async (request, response) => {
    const input = certificateInputSchema.parse(request.body);
    const certificateId = await nextCertificateId(input.issueDate);
    const certificate = await Certificate.create({ ...input, certificateId, createdBy: request.auth!.userId, updatedBy: request.auth!.userId });
    response.status(201).json(certificate);
  }));

  router.get('/:id', wrap(async (request, response) => {
    const certificate = await Certificate.findById(objectId.parse(request.params['id'])).populate('createdBy updatedBy', 'firstName lastName').lean();
    if (!certificate) throw new AppError('Certificate was not found.', 404);
    response.json(certificate);
  }));

  router.put('/:id', wrap(async (request, response) => {
    const id = objectId.parse(request.params['id']);
    const parsed = certificateInputSchema.parse(request.body);
    const input = Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== undefined)) as typeof parsed;
    const certificate = await Certificate.findByIdAndUpdate(
      id,
      { ...input, updatedBy: request.auth!.userId, $unset: { ...(input.sealUrl ? {} : { sealUrl: 1 }), ...(input.logoUrl ? {} : { logoUrl: 1 }), ...(input.registrationNumber ? {} : { registrationNumber: 1 }), ...(input.achievement ? {} : { achievement: 1 }), ...(input.subtitle ? {} : { subtitle: 1 }), ...(input.presentedLine ? {} : { presentedLine: 1 }) } },
      { new: true, runValidators: true },
    );
    if (!certificate) throw new AppError('Certificate was not found.', 404);
    response.json(certificate);
  }));

  router.post('/:id/duplicate', wrap(async (request, response) => {
    const source = await Certificate.findById(objectId.parse(request.params['id'])).lean();
    if (!source) throw new AppError('Certificate was not found.', 404);
    const { _id, certificateId: _oldId, status: _status, revokedAt: _revokedAt, revokeReason: _reason, createdAt: _createdAt, updatedAt: _updatedAt, createdBy: _createdBy, ...copy } = source as typeof source & { createdAt?: Date; updatedAt?: Date };
    const issueDate = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
    const certificateId = await nextCertificateId(issueDate);
    const certificate = await Certificate.create({ ...copy, issueDate, certificateId, status: 'VALID', createdBy: request.auth!.userId, updatedBy: request.auth!.userId });
    response.status(201).json(certificate);
  }));

  router.patch('/:id/status', wrap(async (request, response) => {
    const input = z.object({ status: z.enum(['VALID', 'REVOKED']), reason: optionalText(300) }).parse(request.body);
    const certificate = await Certificate.findByIdAndUpdate(
      objectId.parse(request.params['id']),
      input.status === 'REVOKED'
        ? { status: 'REVOKED', revokedAt: new Date(), revokeReason: input.reason, updatedBy: request.auth!.userId }
        : { status: 'VALID', $unset: { revokedAt: 1, revokeReason: 1 }, updatedBy: request.auth!.userId },
      { new: true },
    );
    if (!certificate) throw new AppError('Certificate was not found.', 404);
    response.json(certificate);
  }));

  router.delete('/:id', wrap(async (request, response) => {
    const certificate = await Certificate.findByIdAndDelete(objectId.parse(request.params['id']));
    if (!certificate) throw new AppError('Certificate was not found.', 404);
    response.status(204).end();
  }));

  return router;
}
