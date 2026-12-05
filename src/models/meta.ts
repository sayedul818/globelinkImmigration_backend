import { Schema, model } from 'mongoose';

/* =====================================================================
   Meta (Facebook / Instagram) Business integration.
   Access tokens are stored encrypted (see meta/crypto.ts) and never
   leave the backend.
   ===================================================================== */

/** The one connected Meta account. Only one connection exists at a time. */
const metaConnectionSchema = new Schema(
  {
    /** Always "default"; makes the connection a singleton. */
    key: { type: String, default: 'default', unique: true },
    status: { type: String, enum: ['CONNECTED', 'ERROR', 'DISCONNECTED'], default: 'CONNECTED' },
    facebookUserId: { type: String, trim: true },
    facebookUserName: { type: String, trim: true },
    /** Long-lived user access token, encrypted. */
    userToken: { type: String, select: false },
    scopes: { type: [String], default: [] },
    /** When the user token stops working (null: does not expire). */
    tokenExpiresAt: { type: Date },
    /** When Meta stops sharing data until someone signs in again. */
    dataAccessExpiresAt: { type: Date },
    connectedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    connectedAt: { type: Date },
    lastCheckedAt: { type: Date },
    lastError: { type: String, trim: true },
    lastSyncAt: { type: Date },
    lastSyncSummary: { type: String, trim: true },
    lastWebhookAt: { type: Date },
    /** Round-robin auto-assignment of new Meta leads. */
    autoAssign: { type: Boolean, default: false },
    assignees: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
    assignCursor: { type: Number, default: 0 },
  },
  { timestamps: true },
);

const metaPageSchema = new Schema(
  {
    pageId: { type: String, required: true, unique: true, trim: true },
    name: { type: String, trim: true },
    category: { type: String, trim: true },
    pictureUrl: { type: String, trim: true },
    /** Page access token, encrypted. */
    accessToken: { type: String, select: false },
    tasks: { type: [String], default: [] },
    /** Selected Pages send their leads to the CRM. */
    selected: { type: Boolean, default: false },
    /** Page is subscribed to the app's webhook (leads and/or messages). */
    subscribed: { type: Boolean, default: false },
    /** Messenger and Instagram messages go to the CRM inbox. */
    inbox: { type: Boolean, default: false },
    subscribedFields: { type: [String], default: [] },
    instagram: {
      id: { type: String, trim: true },
      username: { type: String, trim: true },
      name: { type: String, trim: true },
      pictureUrl: { type: String, trim: true },
    },
    lastError: { type: String, trim: true },
  },
  { timestamps: true },
);

/** A WhatsApp Business phone number the connected account (or system user token) can use. */
const whatsAppNumberSchema = new Schema(
  {
    phoneNumberId: { type: String, required: true, unique: true, trim: true },
    /** WhatsApp Business Account the number belongs to. */
    wabaId: { type: String, required: true, trim: true },
    wabaName: { type: String, trim: true },
    /** e.g. "+880 1712-345678". */
    displayPhoneNumber: { type: String, trim: true },
    /** The business name WhatsApp shows to customers. */
    verifiedName: { type: String, trim: true },
    /** GREEN, YELLOW, RED or UNKNOWN, as Meta rates the number. */
    qualityRating: { type: String, trim: true },
    /** Messages to this number go to the CRM inbox. */
    inbox: { type: Boolean, default: false },
    /** The app is subscribed to the WABA's webhooks. */
    subscribed: { type: Boolean, default: false },
    lastError: { type: String, trim: true },
  },
  { timestamps: true },
);
whatsAppNumberSchema.index({ wabaId: 1 });

const metaLeadFormSchema = new Schema(
  {
    formId: { type: String, required: true, unique: true, trim: true },
    pageId: { type: String, required: true, trim: true },
    name: { type: String, trim: true },
    /** ACTIVE, ARCHIVED, ... as Meta reports it. */
    status: { type: String, trim: true },
    leadsCount: { type: Number },
    createdTime: { type: Date },
    /** Leads from unselected forms are ignored. */
    selected: { type: Boolean, default: true },
    /** Pipeline new leads from this form go into. */
    pipeline: { type: String, enum: ['STUDENT', 'TOURIST'], default: 'STUDENT' },
    lastSyncedAt: { type: Date },
    importedCount: { type: Number, default: 0 },
  },
  { timestamps: true },
);
metaLeadFormSchema.index({ pageId: 1 });

const metaAdAccountSchema = new Schema(
  {
    accountId: { type: String, required: true, unique: true, trim: true },
    name: { type: String, trim: true },
    currency: { type: String, trim: true },
    /** Meta's account_status: 1 active, 2 disabled, ... */
    accountStatus: { type: Number },
    selected: { type: Boolean, default: true },
  },
  { timestamps: true },
);

const integrationLogSchema = new Schema(
  {
    provider: { type: String, default: 'META', trim: true },
    level: { type: String, enum: ['INFO', 'WARN', 'ERROR'], default: 'INFO' },
    action: { type: String, required: true, trim: true },
    message: { type: String, required: true, trim: true },
    details: { type: Schema.Types.Mixed },
    actorId: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
// Logs are kept for 90 days.
integrationLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });
integrationLogSchema.index({ provider: 1, createdAt: -1 });

export const MetaConnection = model('MetaConnection', metaConnectionSchema);
export const MetaPage = model('MetaPage', metaPageSchema);
export const WhatsAppNumber = model('WhatsAppNumber', whatsAppNumberSchema);
export const MetaLeadForm = model('MetaLeadForm', metaLeadFormSchema);
export const MetaAdAccount = model('MetaAdAccount', metaAdAccountSchema);
export const IntegrationLog = model('IntegrationLog', integrationLogSchema);
