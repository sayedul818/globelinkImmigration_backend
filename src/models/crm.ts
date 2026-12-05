import { Schema, model } from 'mongoose';

/** Source label for leads imported from Facebook and Instagram lead ads. */
export const META_LEAD_SOURCE = 'Meta Lead Ad';

/** Source labels for leads started from an inbox conversation. */
export const MESSENGER_SOURCE = 'Facebook Messenger';
export const INSTAGRAM_SOURCE = 'Instagram DM';
export const WHATSAPP_SOURCE = 'WhatsApp';
/** Every inbox source, for the "From messages" filter. */
export const SOCIAL_SOURCES = [MESSENGER_SOURCE, INSTAGRAM_SOURCE, WHATSAPP_SOURCE];

/** Every stage a lead can be in. Each pipeline uses its own subset (see PIPELINE_STAGES). */
export const LEAD_STATUSES = [
  'NEW',
  'CONTACTED',
  /** Shown as "Interested". */
  'QUALIFIED',
  'PROFILE_ASSESSMENT',
  'UNIVERSITY_SELECTED',
  'APPLICATION_PROCESSING',
  'DOCUMENTS_COLLECTION',
  'VISA_PROCESSING',
  'CONVERTED',
  'LOST',
] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

export const LEAD_PIPELINES = ['STUDENT', 'TOURIST'] as const;
export type LeadPipeline = (typeof LEAD_PIPELINES)[number];

/** Student counselling and tourist visa enquiries move through different steps. */
export const PIPELINE_STAGES: Record<LeadPipeline, readonly LeadStatus[]> = {
  STUDENT: ['NEW', 'CONTACTED', 'QUALIFIED', 'PROFILE_ASSESSMENT', 'UNIVERSITY_SELECTED', 'APPLICATION_PROCESSING', 'VISA_PROCESSING', 'CONVERTED', 'LOST'],
  TOURIST: ['NEW', 'CONTACTED', 'QUALIFIED', 'DOCUMENTS_COLLECTION', 'VISA_PROCESSING', 'CONVERTED', 'LOST'],
};

const metaLeadSchema = new Schema(
  {
    /** Meta's lead ID. Unique, so the same lead is never imported twice. */
    leadId: { type: String, trim: true },
    formId: { type: String, trim: true },
    formName: { type: String, trim: true },
    pageId: { type: String, trim: true },
    pageName: { type: String, trim: true },
    adId: { type: String, trim: true },
    adName: { type: String, trim: true },
    adsetId: { type: String, trim: true },
    adsetName: { type: String, trim: true },
    campaignId: { type: String, trim: true },
    campaignName: { type: String, trim: true },
    /** "fb" or "ig", as Meta reports it. */
    platform: { type: String, trim: true },
    isOrganic: { type: Boolean },
    createdTime: { type: Date },
    /** Every answer on the form, exactly as the person submitted it. */
    answers: { type: [{ _id: false, name: String, label: String, value: String }], default: undefined },
  },
  { _id: false },
);

/** The five areas a counsellor scores 1–5 in a profile assessment (same scale as the student file). */
export const ASSESSMENT_AREAS = ['academicProfile', 'englishProficiency', 'financialCapacity', 'travelVisaHistory', 'documentReadiness'] as const;
export type AssessmentArea = (typeof ASSESSMENT_AREAS)[number];

/** 20+ of 25 is a strong profile, 14+ needs work, below that is unlikely to succeed. */
export function assessmentSuitability(total: number): 'HIGH' | 'MEDIUM' | 'LOW' {
  return total >= 20 ? 'HIGH' : total >= 14 ? 'MEDIUM' : 'LOW';
}

/** First-call profile assessment, done before the lead has a student file. */
const leadAssessmentSchema = new Schema(
  {
    scores: {
      academicProfile: { type: Number, min: 1, max: 5, required: true },
      englishProficiency: { type: Number, min: 1, max: 5, required: true },
      financialCapacity: { type: Number, min: 1, max: 5, required: true },
      travelVisaHistory: { type: Number, min: 1, max: 5, required: true },
      documentReadiness: { type: Number, min: 1, max: 5, required: true },
    },
    totalScore: { type: Number, min: 5, max: 25, required: true },
    suitability: { type: String, enum: ['HIGH', 'MEDIUM', 'LOW'], required: true },
    highestQualification: { type: String, trim: true },
    result: { type: String, trim: true },
    englishTest: { type: String, trim: true },
    studyGapYears: { type: Number, min: 0, max: 60 },
    budget: { type: String, trim: true },
    previousRefusal: { type: Boolean },
    recommendedCountry: { type: String, trim: true },
    recommendedProgram: { type: String, trim: true },
    notes: { type: String, trim: true },
    assessedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    assessedAt: { type: Date },
  },
  { _id: false },
);

const leadSchema = new Schema(
  {
    firstName: { type: String, required: true, trim: true },
    /** Can be empty: Meta forms often collect one "full name" field. */
    lastName: { type: String, trim: true, default: '' },
    /** Email or phone is required (Meta forms may collect only a phone number). */
    email: {
      type: String,
      lowercase: true,
      trim: true,
      // Meta leads are kept even when the form collected neither: the answers are on the lead.
      required: [
        function (this: { phone?: string | null; meta?: { leadId?: string | null } | null; social?: { participantId?: string | null } | null }) {
          // Leads from a chat may not have shared contact details yet: the conversation reaches them.
          return !this.phone && !this.meta?.leadId && !this.social?.participantId;
        },
        'A lead needs an email address or a phone number.',
      ],
    },
    phone: { type: String, trim: true },
    source: { type: String, required: true, trim: true },
    /** Staff member who created the lead; empty for leads submitted from the public website. */
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    pipeline: { type: String, enum: LEAD_PIPELINES, default: 'STUDENT' },
    status: { type: String, enum: LEAD_STATUSES, default: 'NEW' },
    /** e.g. Student Visa, Tourist Visa, Admission support. */
    interestedService: { type: String, trim: true },
    budget: { type: String, trim: true },
    lostReason: { type: String, trim: true },
    meta: { type: metaLeadSchema, default: undefined },
    /** Set when the lead was started from a Messenger / Instagram conversation. */
    social: {
      type: new Schema({ platform: { type: String, enum: ['MESSENGER', 'INSTAGRAM', 'WHATSAPP'] }, participantId: { type: String, trim: true }, username: { type: String, trim: true } }, { _id: false }),
      default: undefined,
    },
    notes: { type: String, trim: true },
    assignedTo: { type: Schema.Types.ObjectId, ref: 'User' },
    convertedCustomerId: { type: Schema.Types.ObjectId, ref: 'CustomerProfile' },
    convertedAt: { type: Date },
    /** The student file opened for this lead after conversion. */
    studentId: { type: Schema.Types.ObjectId, ref: 'Student' },
    assessment: { type: leadAssessmentSchema, default: undefined },
    nextFollowUpAt: { type: Date },
    /** Details captured by the public "Book a consultation" form. */
    inquiry: {
      destination: { type: String, trim: true },
      studyLevel: { type: String, trim: true },
      currentEducation: { type: String, trim: true },
      intake: { type: String, trim: true },
      consultationMethod: { type: String, trim: true },
      preferredContact: { type: String, trim: true },
      preferredDate: { type: Date },
      message: { type: String, trim: true },
      consentAt: { type: Date },
      pagePath: { type: String, trim: true },
    },
  },
  { timestamps: true },
);

leadSchema.index({ email: 1 });
leadSchema.index({ status: 1, assignedTo: 1 });
leadSchema.index({ pipeline: 1, status: 1 });
leadSchema.index({ 'meta.leadId': 1 }, { unique: true, partialFilterExpression: { 'meta.leadId': { $type: 'string' } } });
leadSchema.index({ 'meta.campaignId': 1 });
leadSchema.index({ createdAt: -1 });

const customerProfileSchema = new Schema(
  {
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, unique: true },
    firstName: { type: String, required: true, trim: true },
    lastName: { type: String, trim: true, default: '' },
    email: { type: String, required: true, lowercase: true, trim: true },
    phone: { type: String, trim: true },
    assignedCounsellorId: { type: Schema.Types.ObjectId, ref: 'User' },
    lifecycle: { type: String, enum: ['PROSPECT', 'ACTIVE', 'COMPLETED', 'INACTIVE'], default: 'ACTIVE' },
  },
  { timestamps: true },
);

const consultationSchema = new Schema(
  {
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
    counsellorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    scheduledAt: { type: Date, required: true },
    status: { type: String, enum: ['SCHEDULED', 'COMPLETED', 'CANCELLED', 'NO_SHOW'], default: 'SCHEDULED' },
    notes: { type: String, trim: true },
  },
  { timestamps: true },
);

const followUpSchema = new Schema(
  {
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
    assignedTo: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    dueAt: { type: Date, required: true },
    channel: { type: String, enum: ['PHONE', 'EMAIL', 'WHATSAPP', 'MEETING'], required: true },
    note: { type: String, required: true, trim: true },
    completedAt: { type: Date },
    completedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    /** What happened, e.g. "Called, will visit on Sunday". */
    outcome: { type: String, trim: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

followUpSchema.index({ completedAt: 1, assignedTo: 1, dueAt: 1 });
followUpSchema.index({ leadId: 1, dueAt: -1 });

const activitySchema = new Schema(
  {
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
    /** Staff member who acted; empty for automated or public-website events. */
    actorId: { type: Schema.Types.ObjectId, ref: 'User' },
    action: { type: String, required: true, trim: true },
    details: { type: Schema.Types.Mixed },
  },
  { timestamps: true },
);

activitySchema.index({ leadId: 1, createdAt: -1 });

export const Lead = model('Lead', leadSchema);
export const CustomerProfile = model('CustomerProfile', customerProfileSchema);
export const Consultation = model('Consultation', consultationSchema);
export const FollowUp = model('FollowUp', followUpSchema);
export const CrmActivity = model('CrmActivity', activitySchema);
