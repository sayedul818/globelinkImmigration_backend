import { Schema, model } from 'mongoose';

/* =====================================================================
   Unified inbox: Facebook Messenger, Instagram Direct and WhatsApp
   conversations. One conversation per person per Page / Instagram
   account / WhatsApp number.
   ===================================================================== */

export const INBOX_PLATFORMS = ['MESSENGER', 'INSTAGRAM', 'WHATSAPP'] as const;
export type InboxPlatform = (typeof INBOX_PLATFORMS)[number];

const conversationSchema = new Schema(
  {
    platform: { type: String, enum: INBOX_PLATFORMS, required: true },
    /**
     * Messenger / Instagram: the Facebook Page that owns the conversation (its token sends replies).
     * WhatsApp: the WhatsApp Business Account (WABA) ID.
     */
    pageId: { type: String, required: true, trim: true },
    /** The Page ID for Messenger, the Instagram account ID for Instagram, the phone number ID for WhatsApp. */
    accountId: { type: String, required: true, trim: true },
    /** Page name, Instagram @username or the business's WhatsApp number, for the list. */
    accountName: { type: String, trim: true },
    /** The person's page-scoped ID (PSID), Instagram-scoped ID (IGSID) or WhatsApp ID (their number, digits only). */
    participantId: { type: String, required: true, trim: true },
    contact: {
      name: { type: String, trim: true },
      username: { type: String, trim: true },
      pictureUrl: { type: String, trim: true },
      /** WhatsApp: the person's number, e.g. +8801712345678. */
      phone: { type: String, trim: true },
    },
    profileFetchedAt: { type: Date },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead' },
    assignedTo: { type: Schema.Types.ObjectId, ref: 'User' },
    status: { type: String, enum: ['OPEN', 'CLOSED'], default: 'OPEN' },
    closedAt: { type: Date },
    closedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    unreadCount: { type: Number, default: 0 },
    lastMessageAt: { type: Date },
    lastMessageText: { type: String, trim: true },
    lastDirection: { type: String, enum: ['IN', 'OUT'] },
    /** The customer's last message: starts Meta's 24-hour reply window. */
    lastInboundAt: { type: Date },
    lastOutboundAt: { type: Date },
  },
  { timestamps: true },
);
conversationSchema.index({ platform: 1, accountId: 1, participantId: 1 }, { unique: true });
conversationSchema.index({ status: 1, lastMessageAt: -1 });
conversationSchema.index({ assignedTo: 1, lastMessageAt: -1 });
conversationSchema.index({ leadId: 1 });

const attachmentSchema = new Schema(
  {
    /** image, video, audio, file, sticker, location, story_mention, share, ... */
    type: { type: String, trim: true },
    url: { type: String, trim: true },
    title: { type: String, trim: true },
    /** WhatsApp media: downloaded through the API (GET /inbox/messages/:id/media/:index), never a public URL. */
    mediaId: { type: String, trim: true },
    mimeType: { type: String, trim: true },
  },
  { _id: false },
);

/** WhatsApp delivery progress, in order. "failed" can follow any of them. */
export const DELIVERY_STATUSES = ['accepted', 'sent', 'delivered', 'read', 'failed'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

const inboxMessageSchema = new Schema(
  {
    conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true },
    /** Meta's message ID. Unique, so webhook repeats and echoes are stored once. */
    mid: { type: String, trim: true },
    direction: { type: String, enum: ['IN', 'OUT'], required: true },
    text: { type: String, trim: true },
    attachments: { type: [attachmentSchema], default: [] },
    /** e.g. "Replied to your story", "Button: Get started". */
    context: { type: String, trim: true },
    sentAt: { type: Date, required: true },
    /** Staff member who replied from the CRM. */
    sentBy: { type: Schema.Types.ObjectId, ref: 'User' },
    /** CRM: sent from here. META: sent from Meta Business Suite or the app. SYNC: loaded by "Sync". WEBHOOK: received live. */
    via: { type: String, enum: ['CRM', 'META', 'SYNC', 'WEBHOOK'], default: 'WEBHOOK' },
    /** Sent with Meta's HUMAN_AGENT tag (after the 24-hour window). */
    tag: { type: String, trim: true },
    /** WhatsApp: the approved message template this was sent with. */
    template: { type: String, trim: true },
    /** WhatsApp: delivery progress of messages sent from the CRM. */
    status: { type: String, enum: DELIVERY_STATUSES },
    /** WhatsApp: why the message was not delivered. */
    error: { type: String, trim: true },
    deleted: { type: Boolean, default: false },
  },
  { timestamps: true },
);
inboxMessageSchema.index({ mid: 1 }, { unique: true, partialFilterExpression: { mid: { $type: 'string' } } });
inboxMessageSchema.index({ conversationId: 1, sentAt: -1 });

const replyTemplateSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    body: { type: String, required: true, trim: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    usageCount: { type: Number, default: 0 },
  },
  { timestamps: true },
);
replyTemplateSchema.index({ title: 1 });

export const Conversation = model('Conversation', conversationSchema);
export const InboxMessage = model('InboxMessage', inboxMessageSchema);
export const ReplyTemplate = model('ReplyTemplate', replyTemplateSchema);
