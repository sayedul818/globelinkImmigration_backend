import { Schema, model } from 'mongoose';

/* =====================================================================
   Email Automation (super admin): partnership outreach to universities.
   Emails are drafted from stored data, reviewed by staff, sent from the
   staff member's own mailbox and then marked as sent here.
   ===================================================================== */

export const OUTREACH_STAGES = ['NEW', 'CONTACTED', 'REPLIED', 'MEETING', 'NEGOTIATION', 'AGREEMENT_SENT', 'ACTIVE', 'REJECTED', 'ON_HOLD'] as const;
export const OUTREACH_ACTIVITY_TYPES = ['EMAIL', 'FOLLOW_UP', 'REPLY', 'CALL', 'MEETING', 'NOTE', 'DOCUMENT', 'STAGE_CHANGE'] as const;

const partnershipSchema = new Schema(
  {
    universityId: { type: Schema.Types.ObjectId, ref: 'University', required: true, unique: true },
    stage: { type: String, enum: OUTREACH_STAGES, default: 'NEW' },
    contactName: { type: String, trim: true },
    contactEmail: { type: String, trim: true, lowercase: true },
    requestedPartnership: { type: String, trim: true },
    // Entered by staff from real enquiry numbers; never generated.
    expectedStudentVolume: { type: Number, min: 0 },
    lastContactAt: { type: Date },
    nextFollowUpAt: { type: Date },
    followUpCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true },
);

const partnershipActivitySchema = new Schema(
  {
    partnershipId: { type: Schema.Types.ObjectId, ref: 'Partnership', required: true, index: true },
    universityId: { type: Schema.Types.ObjectId, ref: 'University', required: true, index: true },
    type: { type: String, enum: OUTREACH_ACTIVITY_TYPES, required: true },
    status: { type: String, enum: ['DRAFT', 'SENT', 'LOGGED'], default: 'LOGGED' },
    to: { type: String, trim: true },
    cc: { type: String, trim: true },
    subject: { type: String, trim: true },
    body: { type: String },
    summary: { type: String, trim: true },
    occurredAt: { type: Date, default: Date.now },
    sentAt: { type: Date },
    createdBy: { type: String, trim: true },
  },
  { timestamps: true },
);

export const Partnership = model('Partnership', partnershipSchema);
export const PartnershipActivity = model('PartnershipActivity', partnershipActivitySchema);
