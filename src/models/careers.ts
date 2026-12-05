import { Schema, model, type InferSchemaType } from 'mongoose';

/* =====================================================================
   Careers: job posts shown on the public /careers page, and the
   applications people send for them (reviewed in the admin panel).
   ===================================================================== */

export const EMPLOYMENT_TYPES = ['FULL_TIME', 'PART_TIME', 'CONTRACT', 'INTERNSHIP'] as const;
export const WORKPLACE_TYPES = ['ON_SITE', 'HYBRID', 'REMOTE'] as const;
export const JOB_STATUSES = ['DRAFT', 'PUBLISHED', 'CLOSED'] as const;
export const APPLICATION_STATUSES = ['NEW', 'REVIEWING', 'SHORTLISTED', 'INTERVIEW', 'OFFERED', 'HIRED', 'REJECTED'] as const;

const jobPostSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    slug: { type: String, required: true, trim: true, unique: true },
    department: { type: String, trim: true },
    location: { type: String, required: true, trim: true },
    employmentType: { type: String, enum: EMPLOYMENT_TYPES, required: true, default: 'FULL_TIME' },
    workplace: { type: String, enum: WORKPLACE_TYPES, required: true, default: 'ON_SITE' },
    experience: { type: String, trim: true },
    salary: { type: String, trim: true },
    vacancies: { type: Number, min: 1 },
    summary: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    responsibilities: { type: [String], default: [] },
    requirements: { type: [String], default: [] },
    benefits: { type: [String], default: [] },
    deadline: { type: Date },
    status: { type: String, enum: JOB_STATUSES, required: true, default: 'DRAFT' },
    publishedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
jobPostSchema.index({ status: 1, publishedAt: -1 });

const jobApplicationSchema = new Schema(
  {
    jobId: { type: Schema.Types.ObjectId, ref: 'JobPost', required: true, index: true },
    // Kept so the application still makes sense if the job post is edited later.
    jobTitle: { type: String, required: true, trim: true },
    firstName: { type: String, required: true, trim: true },
    lastName: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true, lowercase: true },
    phone: { type: String, required: true, trim: true },
    currentLocation: { type: String, trim: true },
    experienceYears: { type: Number, min: 0, max: 60 },
    currentPosition: { type: String, trim: true },
    expectedSalary: { type: String, trim: true },
    noticePeriod: { type: String, trim: true },
    linkedInUrl: { type: String, trim: true },
    portfolioUrl: { type: String, trim: true },
    coverLetter: { type: String, trim: true },
    // The CV is stored privately in Cloudinary; staff open it through a short-lived signed link.
    cv: {
      publicId: { type: String, required: true, trim: true },
      originalName: { type: String, trim: true },
      bytes: { type: Number, min: 0 },
    },
    status: { type: String, enum: APPLICATION_STATUSES, required: true, default: 'NEW', index: true },
    notes: { type: String, trim: true },
    consentAt: { type: Date, required: true },
    // Applicant portal login that submitted this application (lets them track it).
    portalUserId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    // When each status was reached (shown as the applicant's progress timeline).
    statusHistory: {
      type: [{ _id: false, status: { type: String, trim: true }, changedAt: { type: Date, default: Date.now } }],
      default: [],
    },
    // Notes staff chose to share with the applicant (shown in their portal).
    // The separate `notes` field above stays internal to staff.
    sharedNotes: {
      type: [
        {
          text: { type: String, required: true, trim: true },
          authorId: { type: Schema.Types.ObjectId, ref: 'User' },
          authorName: { type: String, trim: true },
          createdAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    // Last time the applicant edited the application in the portal.
    editedAt: { type: Date },
    // Emails HR sent the applicant from their own mailbox (e.g. interview invitations).
    emailLog: {
      type: [
        {
          _id: false,
          kind: { type: String, trim: true },
          subject: { type: String, trim: true },
          sentAt: { type: Date, default: Date.now },
          sentByName: { type: String, trim: true },
        },
      ],
      default: [],
    },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
jobApplicationSchema.index({ jobId: 1, email: 1 }, { unique: true });
jobApplicationSchema.index({ createdAt: -1 });

export type JobPostDocument = InferSchemaType<typeof jobPostSchema>;
export type JobApplicationDocument = InferSchemaType<typeof jobApplicationSchema>;
export const JobPost = model('JobPost', jobPostSchema);
export const JobApplication = model('JobApplication', jobApplicationSchema);
