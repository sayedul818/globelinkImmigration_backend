import type { Router } from 'express';
import { Types } from 'mongoose';
import type { AppConfig } from '../config/env.js';
import { requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { objectId } from '../lib/validation.js';
import { JobApplication, JobPost } from '../models/careers.js';
import { applicationInputSchema } from '../careers/routes.js';
import { CV_MAX_BYTES, cvDownloadUrl, cvUploadSignature, deleteCv, findCv, isCvPublicId } from '../careers/cv-storage.js';

/* =====================================================================
   Job applications in the applicant (careers) portal.
   Applicants see the job, their submitted application and its progress,
   and can edit it (including the CV) while it is still Received or
   Under review. Internal staff notes are never shared; only the notes
   staff explicitly share (sharedNotes) are shown.
   ===================================================================== */

const EDITABLE_STATUSES = ['NEW', 'REVIEWING'];
const PUBLIC_JOB_FIELDS =
  'title slug department location employmentType workplace experience salary vacancies summary description responsibilities requirements benefits deadline status publishedAt';
const APPLICANT_FIELDS =
  'jobId jobTitle firstName lastName email phone currentLocation experienceYears currentPosition expectedSalary noticePeriod linkedInUrl portfolioUrl coverLetter cv.originalName cv.bytes status statusHistory sharedNotes._id sharedNotes.text sharedNotes.authorName sharedNotes.createdAt createdAt updatedAt editedAt';

const editSchema = applicationInputSchema
  .pick({
    phone: true,
    currentLocation: true,
    experienceYears: true,
    currentPosition: true,
    expectedSalary: true,
    noticePeriod: true,
    linkedInUrl: true,
    portfolioUrl: true,
    coverLetter: true,
  })
  .extend({ cv: applicationInputSchema.shape.cv.optional() });

async function ownApplication(id: unknown, userId: string) {
  const application = await JobApplication.findOne({ _id: objectId.parse(id), portalUserId: new Types.ObjectId(userId) });
  if (!application) throw new AppError('Application was not found.', 404);
  return application;
}

export function registerPortalJobRoutes(router: Router, config: AppConfig): void {
  router.get('/job-applications/:id', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const owned = await ownApplication(request.params['id'], request.auth!.userId);
      const [application, job] = await Promise.all([
        JobApplication.findById(owned._id).select(APPLICANT_FIELDS).lean(),
        JobPost.findById(owned.jobId).select(PUBLIC_JOB_FIELDS).lean(),
      ]);
      response.json({
        application: { ...application, reference: String(owned._id).slice(-6).toUpperCase() },
        job,
        editable: EDITABLE_STATUSES.includes(owned.status),
      });
    } catch (error) { next(error); }
  });

  router.get('/job-applications/:id/cv', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const application = await ownApplication(request.params['id'], request.auth!.userId);
      if (!application.cv?.publicId) throw new AppError('CV was not found.', 404);
      response.json({ url: cvDownloadUrl(config, application.cv.publicId) });
    } catch (error) { next(error); }
  });

  router.post('/job-applications/:id/cv-upload', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const application = await ownApplication(request.params['id'], request.auth!.userId);
      if (!EDITABLE_STATUSES.includes(application.status)) throw new AppError('This application can no longer be changed.', 409);
      response.json(cvUploadSignature(config));
    } catch (error) { next(error); }
  });

  router.patch('/job-applications/:id', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const application = await ownApplication(request.params['id'], request.auth!.userId);
      if (!EDITABLE_STATUSES.includes(application.status)) {
        throw new AppError('Your application is already being processed, so it can no longer be changed. Contact us if something is wrong.', 409);
      }
      const parsed = editSchema.safeParse(request.body);
      if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? 'Please check the form and try again.', 400);
      const { cv, ...fields } = parsed.data;
      let oldCv: string | undefined;
      if (cv) {
        if (!isCvPublicId(cv.publicId)) throw new AppError('Please upload your CV again.', 400);
        const stored = await findCv(config, cv.publicId);
        if (!stored) throw new AppError('We could not find your uploaded CV. Please upload it again.', 400);
        if (stored.bytes > CV_MAX_BYTES) {
          await deleteCv(config, cv.publicId);
          throw new AppError('Your CV must be 5 MB or smaller.', 400);
        }
        oldCv = application.cv?.publicId;
        application.set('cv', { publicId: cv.publicId, originalName: cv.originalName, bytes: stored.bytes });
      }
      // Optional fields that were cleared are removed.
      for (const [key, value] of Object.entries(fields)) application.set(key, value === undefined ? undefined : value);
      application.editedAt = new Date();
      await application.save();
      if (oldCv && oldCv !== application.cv?.publicId) await deleteCv(config, oldCv);
      response.json({ updated: true });
    } catch (error) { next(error); }
  });
}
