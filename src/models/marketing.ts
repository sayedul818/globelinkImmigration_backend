import { Schema, model, type InferSchemaType } from 'mongoose';

/* =====================================================================
   Marketing calendar: social posts, campaigns, ads, emails, events and
   deadlines the marketing team plans. Lead follow-ups and consultations
   are shown on the same calendar but live in the CRM (models/crm.ts).
   ===================================================================== */

export const MARKETING_EVENT_TYPES = ['SOCIAL_POST', 'CAMPAIGN', 'AD', 'EMAIL', 'EVENT', 'MEETING', 'DEADLINE', 'OTHER'] as const;
export const MARKETING_CHANNELS = ['FACEBOOK', 'INSTAGRAM', 'WHATSAPP', 'YOUTUBE', 'TIKTOK', 'LINKEDIN', 'EMAIL', 'WEBSITE', 'OFFLINE'] as const;
export const MARKETING_EVENT_STATUSES = ['PLANNED', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const;

const marketingEventSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    type: { type: String, enum: MARKETING_EVENT_TYPES, required: true, default: 'SOCIAL_POST' },
    channels: { type: [{ type: String, enum: MARKETING_CHANNELS }], default: [] },
    status: { type: String, enum: MARKETING_EVENT_STATUSES, required: true, default: 'PLANNED' },
    startAt: { type: Date, required: true },
    /** Optional end, for campaigns or events that run over several days. */
    endAt: { type: Date },
    allDay: { type: Boolean, default: false },
    description: { type: String, trim: true },
    location: { type: String, trim: true },
    /** e.g. the post draft, the ad in Meta Ads Manager, the event page. */
    link: { type: String, trim: true },
    /** Who is responsible. */
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    assigneeIds: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    completedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
marketingEventSchema.index({ startAt: 1 });
marketingEventSchema.index({ endAt: 1 });
marketingEventSchema.index({ ownerId: 1, startAt: 1 });
marketingEventSchema.index({ assigneeIds: 1, startAt: 1 });

export type MarketingEventDocument = InferSchemaType<typeof marketingEventSchema>;
export const MarketingEvent = model('MarketingEvent', marketingEventSchema);
