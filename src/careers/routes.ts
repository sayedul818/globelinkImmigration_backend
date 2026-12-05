import { Router, type Request, type RequestHandler, type Response } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { requireAuth, requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { rateLimit } from '../lib/rate-limit.js';
import { slugify } from '../lib/slug.js';
import { objectId } from '../lib/validation.js';
import { verifyAccessToken } from '../auth/security.js';
import { User } from '../models/user.js';
import { notifyUser } from '../portal/notify.js';
import {
  APPLICATION_STATUSES,
  EMPLOYMENT_TYPES,
  JOB_STATUSES,
  JobApplication,
  JobPost,
  WORKPLACE_TYPES,
} from '../models/careers.js';
import { CV_MAX_BYTES, cvDownloadUrl, cvUploadSignature, deleteCv, findCv, isCvPublicId } from './cv-storage.js';

/* =====================================================================
   Careers API (/api/v1/careers)
   Public: list open jobs, read one job, upload a CV and apply.
   Staff (careers.read / careers.manage): manage job posts and review
   applications.
   ===================================================================== */

const wrap = (handler: (request: Request, response: Response) => Promise<void>): RequestHandler =>
  (request, response, next) => { handler(request, response).catch(next); };

const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) => text(max).optional().transform((value) => value || undefined);
const lines = (maxItems: number, maxLength: number) =>
  z.array(text(maxLength)).max(maxItems).default([]).transform((items) => items.filter(Boolean));
const httpUrl = z.string().trim().max(500).refine((value) => {
  try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
}, 'Use a full https:// link.');
const optionalUrl = z.union([httpUrl, z.literal('')]).optional().transform((value) => value || undefined);

export const jobInputSchema = z.object({
  title: text(120).min(2),
  department: optionalText(80),
  location: text(120).min(2),
  employmentType: z.enum(EMPLOYMENT_TYPES),
  workplace: z.enum(WORKPLACE_TYPES),
  experience: optionalText(120),
  salary: optionalText(120),
  vacancies: z.coerce.number().int().min(1).max(500).optional(),
  summary: text(300).min(10),
  description: optionalText(8000),
  responsibilities: lines(25, 400),
  requirements: lines(25, 400),
  benefits: lines(20, 300),
  deadline: z.union([z.coerce.date(), z.literal(''), z.null()]).optional().transform((value) => (value instanceof Date ? value : undefined)),
  status: z.enum(JOB_STATUSES).default('DRAFT'),
});

export const applicationInputSchema = z.object({
  firstName: text(80).min(1, 'First name is required.'),
  lastName: text(80).min(1, 'Last name is required.'),
  email: z.string().trim().toLowerCase().email('Enter a valid email address.').max(200),
  phone: text(40).min(6, 'Enter a valid phone number.'),
  currentLocation: optionalText(120),
  experienceYears: z.union([z.coerce.number().min(0).max(60), z.literal('')]).optional().transform((value) => (typeof value === 'number' ? value : undefined)),
  currentPosition: optionalText(120),
  expectedSalary: optionalText(80),
  noticePeriod: optionalText(80),
  linkedInUrl: optionalUrl,
  portfolioUrl: optionalUrl,
  coverLetter: optionalText(5000),
  cv: z.object({
    publicId: text(300).min(1),
    originalName: optionalText(200),
  }),
  consent: z.literal(true, { error: 'Please agree to the privacy notice.' }),
  website: z.string().optional(),
});

/** Fields safe to show on the public website. */
const PUBLIC_JOB_FIELDS =
  'title slug department location employmentType workplace experience salary vacancies summary description responsibilities requirements benefits deadline status publishedAt updatedAt';

export function isAcceptingApplications(job: { status?: string | null; deadline?: Date | null }): boolean {
  if (job.status !== 'PUBLISHED') return false;
  if (!job.deadline) return true;
  // The deadline day itself still counts.
  const endOfDeadline = new Date(job.deadline);
  endOfDeadline.setUTCHours(23, 59, 59, 999);
  return endOfDeadline.getTime() >= Date.now();
}

async function uniqueSlug(title: string, excludeId?: string): Promise<string> {
  const base = slugify(title) || 'job';
  let slug = base;
  for (let attempt = 2; await JobPost.exists({ slug, ...(excludeId ? { _id: { $ne: excludeId } } : {}) }); attempt += 1) {
    slug = `${base}-${attempt}`;
  }
  return slug;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Applicants must be signed in with an applicant (portal) account to apply. */
function applicantFrom(request: Request, config: AppConfig): string {
  const bearer = request.headers.authorization?.startsWith('Bearer ') ? request.headers.authorization.slice(7) : '';
  if (bearer) {
    try {
      const claims = verifyAccessToken(bearer, config);
      if (claims.role === 'CUSTOMER') return claims.sub;
      throw new AppError('Staff accounts cannot apply. Sign in with an applicant account.', 403);
    } catch (error) {
      if (error instanceof AppError) throw error;
    }
  }
  throw new AppError('Please create an account or sign in to apply for this job.', 401);
}

export function createCareersRouter(config: AppConfig): Router {
  const router = Router();

  /* ---------------- Public ---------------- */

  const uploadLimiter = rateLimit({ windowMs: 15 * 60_000, max: 10, message: 'Too many uploads. Please wait a few minutes and try again.' });
  const applyLimiter = rateLimit({ windowMs: 15 * 60_000, max: 5, message: 'Too many applications. Please wait a few minutes and try again.' });

  router.get('/public/jobs', wrap(async (_request, response) => {
    const jobs = await JobPost.find({ status: 'PUBLISHED' }).select(PUBLIC_JOB_FIELDS).sort({ publishedAt: -1, createdAt: -1 }).lean();
    response.json({ data: jobs.map((job) => ({ ...job, acceptingApplications: isAcceptingApplications(job) })) });
  }));

  router.get('/public/jobs/:slug', wrap(async (request, response) => {
    const job = await JobPost.findOne({ slug: request.params['slug'], status: { $in: ['PUBLISHED', 'CLOSED'] } }).select(PUBLIC_JOB_FIELDS).lean();
    if (!job) throw new AppError('This job is no longer available.', 404);
    response.json({ ...job, acceptingApplications: isAcceptingApplications(job) });
  }));

  /** The signed-in applicant's application for this job, if they already applied (by account or email). */
  async function existingApplication(jobId: unknown, userId: string) {
    const user = await User.findById(userId).select('email').lean();
    return JobApplication.findOne({
      jobId,
      $or: [{ portalUserId: new Types.ObjectId(userId) }, ...(user?.email ? [{ email: user.email }] : [])],
    })
      .select('status createdAt')
      .lean();
  }

  router.get('/public/jobs/:slug/my-application', wrap(async (request, response) => {
    const userId = applicantFrom(request, config);
    const job = await JobPost.findOne({ slug: request.params['slug'] }).select('_id').lean();
    if (!job) throw new AppError('This job is no longer available.', 404);
    const application = await existingApplication(job._id, userId);
    response.json(
      application
        ? {
            applied: true,
            application: {
              id: String(application._id),
              reference: String(application._id).slice(-6).toUpperCase(),
              status: application.status,
              createdAt: application.createdAt,
            },
          }
        : { applied: false },
    );
  }));

  router.post('/public/jobs/:slug/cv-upload', uploadLimiter, wrap(async (request, response) => {
    const userId = applicantFrom(request, config);
    const job = await JobPost.findOne({ slug: request.params['slug'] }).select('status deadline').lean();
    if (!job || !isAcceptingApplications(job)) throw new AppError('This job is no longer accepting applications.', 410);
    if (await existingApplication(job._id, userId)) throw new AppError('You have already applied for this job. Follow it in your portal.', 409);
    response.json(cvUploadSignature(config));
  }));

  router.post('/public/jobs/:slug/apply', applyLimiter, wrap(async (request, response) => {
    // Bots that fill the hidden field get a normal-looking reply but nothing is stored.
    if (typeof request.body?.website === 'string' && request.body.website.length > 0) {
      response.status(202).json({ received: true });
      return;
    }
    const portalUserId = applicantFrom(request, config);
    const parsed = applicationInputSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? 'Please check the form and try again.', 400);
    const input = parsed.data;

    const job = await JobPost.findOne({ slug: request.params['slug'] }).select('title status deadline').lean();
    if (!job || !isAcceptingApplications(job)) throw new AppError('This job is no longer accepting applications.', 410);
    if (!isCvPublicId(input.cv.publicId)) throw new AppError('Please upload your CV again.', 400);
    if ((await existingApplication(job._id, portalUserId)) || (await JobApplication.exists({ jobId: job._id, email: input.email }))) {
      throw new AppError('You have already applied for this job. Follow it in your portal.', 409);
    }
    const stored = await findCv(config, input.cv.publicId);
    if (!stored) throw new AppError('We could not find your uploaded CV. Please upload it again.', 400);
    if (stored.bytes > CV_MAX_BYTES) {
      await deleteCv(config, input.cv.publicId);
      throw new AppError('Your CV must be 5 MB or smaller.', 400);
    }

    const { consent, website, cv, ...details } = input;
    void consent, void website;

    try {
      const application = await JobApplication.create({
        ...details,
        jobId: job._id,
        jobTitle: job.title,
        cv: { publicId: cv.publicId, originalName: cv.originalName, bytes: stored.bytes },
        consentAt: new Date(),
        statusHistory: [{ status: 'NEW', changedAt: new Date() }],
        portalUserId,
      });
      response.status(201).json({ received: true, reference: application._id.toString().slice(-6).toUpperCase(), portalLinked: true });
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        throw new AppError('You have already applied for this job with this email address.', 409);
      }
      throw error;
    }
  }));

  /* ---------------- Staff ---------------- */

  router.use(requireAuth(config));

  router.get('/jobs', requirePermission('careers.read'), wrap(async (_request, response) => {
    const [jobs, counts] = await Promise.all([
      JobPost.find().sort({ createdAt: -1 }).lean(),
      JobApplication.aggregate<{ _id: unknown; total: number; fresh: number }>([
        { $group: { _id: '$jobId', total: { $sum: 1 }, fresh: { $sum: { $cond: [{ $eq: ['$status', 'NEW'] }, 1, 0] } } } },
      ]),
    ]);
    const byJob = new Map(counts.map((item) => [String(item._id), item]));
    response.json({
      data: jobs.map((job) => ({
        ...job,
        acceptingApplications: isAcceptingApplications(job),
        applicationCount: byJob.get(String(job._id))?.total ?? 0,
        newApplicationCount: byJob.get(String(job._id))?.fresh ?? 0,
      })),
    });
  }));

  router.post('/jobs', requirePermission('careers.manage'), wrap(async (request, response) => {
    const input = jobInputSchema.parse(request.body);
    const job = await JobPost.create({
      ...input,
      slug: await uniqueSlug(input.title),
      publishedAt: input.status === 'PUBLISHED' ? new Date() : undefined,
      createdBy: request.auth!.userId,
      updatedBy: request.auth!.userId,
    });
    response.status(201).json(job);
  }));

  router.patch('/jobs/:id', requirePermission('careers.manage'), wrap(async (request, response) => {
    const id = objectId.parse(request.params['id']);
    const input = jobInputSchema.parse(request.body);
    const existing = await JobPost.findById(id);
    if (!existing) throw new AppError('Job post was not found.', 404);
    const slug = existing.title === input.title ? existing.slug : await uniqueSlug(input.title, id);
    existing.set({
      ...input,
      deadline: input.deadline ?? null,
      slug,
      publishedAt: input.status === 'PUBLISHED' ? existing.publishedAt ?? new Date() : existing.publishedAt,
      updatedBy: request.auth!.userId,
    });
    await existing.save();
    response.json(existing);
  }));

  router.delete('/jobs/:id', requirePermission('careers.manage'), wrap(async (request, response) => {
    const id = objectId.parse(request.params['id']);
    if (await JobApplication.exists({ jobId: id })) {
      throw new AppError('This job has applications. Close it instead of deleting it, so the applications are kept.', 409);
    }
    const deleted = await JobPost.findByIdAndDelete(id);
    if (!deleted) throw new AppError('Job post was not found.', 404);
    response.status(204).end();
  }));

  const applicationListSchema = z.object({
    jobId: objectId.optional(),
    status: z.enum(APPLICATION_STATUSES).optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  });

  router.get('/applications', requirePermission('careers.read'), wrap(async (request, response) => {
    const query = applicationListSchema.parse(request.query);
    const filter: Record<string, unknown> = {};
    if (query.jobId) filter['jobId'] = query.jobId;
    if (query.status) filter['status'] = query.status;
    if (query.search) {
      const search = new RegExp(escapeRegex(query.search), 'i');
      filter['$or'] = [{ firstName: search }, { lastName: search }, { email: search }, { phone: search }, { jobTitle: search }];
    }
    const [applications, total, statusCounts] = await Promise.all([
      JobApplication.find(filter).sort({ createdAt: -1 }).skip((query.page - 1) * query.pageSize).limit(query.pageSize).lean(),
      JobApplication.countDocuments(filter),
      JobApplication.aggregate<{ _id: string; count: number }>([
        { $match: query.jobId ? { jobId: new Types.ObjectId(query.jobId) } : {} },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
    ]);
    response.json({
      data: applications,
      statusCounts: Object.fromEntries(statusCounts.map((item) => [item._id, item.count])),
      pagination: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) },
    });
  }));

  router.get('/applications/:id', requirePermission('careers.read'), wrap(async (request, response) => {
    const application = await JobApplication.findById(objectId.parse(request.params['id'])).populate('reviewedBy', 'firstName lastName').lean();
    if (!application) throw new AppError('Application was not found.', 404);
    response.json(application);
  }));

  router.get('/applications/:id/cv', requirePermission('careers.read'), wrap(async (request, response) => {
    const application = await JobApplication.findById(objectId.parse(request.params['id'])).select('cv').lean();
    if (!application?.cv?.publicId) throw new AppError('CV was not found.', 404);
    response.json({ url: cvDownloadUrl(config, application.cv.publicId) });
  }));

  const reviewSchema = z.object({
    status: z.enum(APPLICATION_STATUSES).optional(),
    notes: z.string().trim().max(5000).optional(),
  });

  router.patch('/applications/:id', requirePermission('careers.manage'), wrap(async (request, response) => {
    const input = reviewSchema.parse(request.body);
    const before = await JobApplication.findById(objectId.parse(request.params['id'])).select('status').lean();
    const statusChanged = Boolean(input.status && before?.status !== input.status);
    const application = await JobApplication.findByIdAndUpdate(
      objectId.parse(request.params['id']),
      {
        ...input,
        reviewedBy: request.auth!.userId,
        ...(statusChanged ? { $push: { statusHistory: { status: input.status, changedAt: new Date() } } } : {}),
      },
      { new: true, runValidators: true },
    ).populate('reviewedBy', 'firstName lastName');
    if (!application) throw new AppError('Application was not found.', 404);
    if (input.status && before?.status !== input.status && application.portalUserId) {
      const text: Record<string, string> = {
        REVIEWING: 'is now being reviewed',
        SHORTLISTED: 'has been shortlisted',
        INTERVIEW: 'has moved to the interview stage',
        OFFERED: 'has received an offer',
        HIRED: 'was successful. Congratulations!',
        REJECTED: 'was not selected this time',
      };
      if (text[input.status]) {
        await notifyUser(application.portalUserId, 'APPLICATION_UPDATE', 'Job application update', `Your application for ${application.jobTitle} ${text[input.status]}.`);
      }
    }
    response.json(application);
  }));

  // Notes shared with the applicant: they appear in the applicant's portal.
  const sharedNoteSchema = z.object({ text: z.string().trim().min(1, 'Write a note first.').max(2000) });

  router.post('/applications/:id/shared-notes', requirePermission('careers.manage'), wrap(async (request, response) => {
    const id = objectId.parse(request.params['id']);
    const { text } = sharedNoteSchema.parse(request.body);
    const author = await User.findById(request.auth!.userId).select('firstName lastName').lean();
    const authorName = author ? `${author.firstName ?? ''} ${author.lastName ?? ''}`.trim() : '';
    const application = await JobApplication.findByIdAndUpdate(
      id,
      { $push: { sharedNotes: { text, authorId: request.auth!.userId, authorName, createdAt: new Date() } } },
      { new: true, runValidators: true },
    ).populate('reviewedBy', 'firstName lastName');
    if (!application) throw new AppError('Application was not found.', 404);
    if (application.portalUserId) {
      await notifyUser(application.portalUserId, 'APPLICATION_UPDATE', 'New note from the hiring team', `There is a new note on your application for ${application.jobTitle}.`);
    }
    response.status(201).json(application);
  }));

  router.delete('/applications/:id/shared-notes/:noteId', requirePermission('careers.manage'), wrap(async (request, response) => {
    const id = objectId.parse(request.params['id']);
    const noteId = objectId.parse(request.params['noteId']);
    const application = await JobApplication.findByIdAndUpdate(
      id,
      { $pull: { sharedNotes: { _id: new Types.ObjectId(noteId) } } },
      { new: true },
    ).populate('reviewedBy', 'firstName lastName');
    if (!application) throw new AppError('Application was not found.', 404);
    response.json(application);
  }));

  // Records an email HR sent to the applicant (sent from their own mailbox).
  const emailLogSchema = z.object({
    kind: z.enum(['INTERVIEW_INVITE', 'OTHER']).default('INTERVIEW_INVITE'),
    subject: z.string().trim().min(1).max(300),
  });

  router.post('/applications/:id/emails', requirePermission('careers.manage'), wrap(async (request, response) => {
    const id = objectId.parse(request.params['id']);
    const input = emailLogSchema.parse(request.body);
    const author = await User.findById(request.auth!.userId).select('firstName lastName').lean();
    const sentByName = author ? `${author.firstName ?? ''} ${author.lastName ?? ''}`.trim() : '';
    const application = await JobApplication.findByIdAndUpdate(
      id,
      { $push: { emailLog: { ...input, sentAt: new Date(), sentByName } } },
      { new: true },
    ).populate('reviewedBy', 'firstName lastName');
    if (!application) throw new AppError('Application was not found.', 404);
    response.status(201).json(application);
  }));

  router.delete('/applications/:id', requirePermission('careers.manage'), wrap(async (request, response) => {
    const application = await JobApplication.findByIdAndDelete(objectId.parse(request.params['id']));
    if (!application) throw new AppError('Application was not found.', 404);
    if (application.cv?.publicId) await deleteCv(config, application.cv.publicId);
    response.status(204).end();
  }));

  return router;
}
