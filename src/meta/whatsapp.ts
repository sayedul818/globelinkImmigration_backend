import type { AppConfig } from '../config/env.js';
import { activity, escapeRegex } from '../crm/shared.js';
import { AppError } from '../middleware/error-handler.js';
import { Lead } from '../models/crm.js';
import { Conversation, InboxMessage, type DeliveryStatus } from '../models/inbox.js';
import { MetaConnection, WhatsAppNumber } from '../models/meta.js';
import { decryptToken } from './crypto.js';
import { appToken, graph, graphList, MetaApiError } from './graph.js';
import { logIntegration, nextAssignee } from './leads.js';
import { MAX_REPLY_LENGTH, refreshConversationSummary, replyWindow, storeMessage, type Attachment } from './messaging.js';

/* =====================================================================
   WhatsApp Business (Cloud API) in the unified inbox.
   - Messages arrive on the same webhook (object "whatsapp_business_account").
   - Within 24 hours of the customer's last message: any reply.
   - After that, or to start a chat: only a template Meta has approved.
   - WhatsApp keeps no history the API can read, so there is no "sync".
   ===================================================================== */

/** Permissions WhatsApp needs on the Facebook sign-in (not needed with a system user token). */
export const WHATSAPP_SCOPES = ['whatsapp_business_management', 'whatsapp_business_messaging'];

/** The token WhatsApp calls use: the system user token when set (it does not expire), else the connected sign-in. */
export async function whatsappToken(config: AppConfig): Promise<{ token: string; kind: 'system' | 'connection' }> {
  if (config.META_WHATSAPP_TOKEN) return { token: config.META_WHATSAPP_TOKEN, kind: 'system' };
  const connection = await MetaConnection.findOne({ key: 'default', status: { $ne: 'DISCONNECTED' } }).select('+userToken');
  if (!connection?.userToken) throw new MetaApiError('Meta is not connected.', 400);
  return { token: decryptToken(config, connection.userToken), kind: 'connection' };
}

/* ---------------- Phone numbers ---------------- */

type GraphNumber = { id: string; display_phone_number?: string; verified_name?: string; quality_rating?: string };
type GraphWaba = { id: string; name?: string };

/** Finds the WhatsApp Business accounts the token may use. */
async function findWabas(config: AppConfig, token: string): Promise<{ wabas: Map<string, string | undefined>; reached: boolean }> {
  const wabas = new Map<string, string | undefined>();
  let reached = false;
  // 1. The accounts granted to this token (works for both kinds of token).
  try {
    const debug = await graph.get<{ data?: { granular_scopes?: { scope: string; target_ids?: string[] }[] } }>(config, 'debug_token', { input_token: token }, appToken(config));
    reached = true;
    for (const grant of debug.data?.granular_scopes ?? []) {
      if (WHATSAPP_SCOPES.includes(grant.scope)) for (const id of grant.target_ids ?? []) wabas.set(id, undefined);
    }
  } catch (error) {
    if (error instanceof MetaApiError && error.isAuthError) throw error;
  }
  // 2. The accounts of the businesses the person manages.
  try {
    const businesses = await graphList<{ owned_whatsapp_business_accounts?: { data?: GraphWaba[] }; client_whatsapp_business_accounts?: { data?: GraphWaba[] } }>(
      config,
      'me/businesses',
      { fields: 'owned_whatsapp_business_accounts{id,name},client_whatsapp_business_accounts{id,name}' },
      token,
      50,
    );
    reached = true;
    for (const business of businesses) {
      for (const waba of [...(business.owned_whatsapp_business_accounts?.data ?? []), ...(business.client_whatsapp_business_accounts?.data ?? [])]) wabas.set(waba.id, waba.name);
    }
  } catch (error) {
    if (error instanceof MetaApiError && error.isAuthError) throw error;
  }
  return { wabas, reached };
}

/** Loads the WhatsApp numbers the connected account can use. */
export async function refreshWhatsAppNumbers(config: AppConfig): Promise<{ numbers: number; warnings: string[] }> {
  const { token } = await whatsappToken(config);
  const warnings: string[] = [];
  const { wabas, reached } = await findWabas(config, token);
  const seen: string[] = [];
  for (const [wabaId, knownName] of wabas) {
    try {
      const name = knownName ?? (await graph.get<GraphWaba>(config, wabaId, { fields: 'name' }, token).catch(() => ({ id: wabaId }) as GraphWaba)).name;
      const numbers = await graphList<GraphNumber>(config, `${wabaId}/phone_numbers`, { fields: 'id,display_phone_number,verified_name,quality_rating' }, token, 50);
      for (const number of numbers) {
        seen.push(number.id);
        await WhatsAppNumber.updateOne(
          { phoneNumberId: number.id },
          { $set: { wabaId, wabaName: name, displayPhoneNumber: number.display_phone_number, verifiedName: number.verified_name, qualityRating: number.quality_rating } },
          { upsert: true },
        );
      }
    } catch (error) {
      if (error instanceof MetaApiError && error.isAuthError) throw error;
      warnings.push(`WhatsApp account ${knownName ?? wabaId}: ${(error as Error).message}`);
    }
  }
  // Numbers the account can no longer use stop sending messages (only when Meta answered).
  if (reached && !warnings.length) {
    await WhatsAppNumber.updateMany({ phoneNumberId: { $nin: seen } }, { inbox: false, subscribed: false, lastError: 'This number is no longer available to the connected account.' });
  }
  return { numbers: seen.length, warnings };
}

/** Turns "messages to the inbox" on or off for a number (subscribes the app to its WhatsApp account). */
export async function setWhatsAppInbox(config: AppConfig, phoneNumberId: string, on: boolean): Promise<void> {
  const number = await WhatsAppNumber.findOne({ phoneNumberId }).lean();
  if (!number) throw new AppError('WhatsApp number was not found.', 404);
  const { token } = await whatsappToken(config);
  const others = await WhatsAppNumber.countDocuments({ wabaId: number.wabaId, inbox: true, phoneNumberId: { $ne: phoneNumberId } });
  if (on) {
    await graph.post(config, `${number.wabaId}/subscribed_apps`, {}, token);
  } else if (!others) {
    // Other numbers of the same account keep the subscription.
    await graph.delete(config, `${number.wabaId}/subscribed_apps`, {}, token).catch((error: unknown) => {
      if (error instanceof MetaApiError && error.isAuthError) throw error;
    });
  }
  await WhatsAppNumber.updateMany({ wabaId: number.wabaId }, { subscribed: on || others > 0 });
  await WhatsAppNumber.updateOne({ phoneNumberId }, { inbox: on, lastError: '' });
}

/* ---------------- Numbers and leads ---------------- */

/**
 * Turns a phone number as staff type it into a WhatsApp ID (country code + number, digits only).
 * Bangladeshi mobile numbers without the country code (01XXXXXXXXX) get +880.
 */
export function toWhatsAppId(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const compact = phone.replace(/[^\d+]/g, '');
  const international = compact.startsWith('+');
  let digits = compact.replace(/\D/g, '');
  if (!international && digits.startsWith('00')) digits = digits.slice(2);
  else if (!international && /^01[3-9]\d{8}$/.test(digits)) digits = `88${digits}`;
  else if (!international && digits.startsWith('0')) return null;
  if (digits.length < 8 || digits.length > 15) return null;
  return digits;
}

/** Matches lead phone numbers that end in the same 10 digits, whatever the formatting. */
export function phoneFilter(waId: string): Record<string, unknown> | null {
  const digits = waId.replace(/\D/g, '').slice(-10);
  if (digits.length < 8) return null;
  return { phone: new RegExp(`${digits.split('').map(escapeRegex).join('\\D*')}\\s*$`) };
}

/* ---------------- Incoming messages ---------------- */

type WaMedia = { id?: string; mime_type?: string; caption?: string; filename?: string; voice?: boolean };
export type WaMessage = {
  from?: string;
  id?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  image?: WaMedia;
  video?: WaMedia;
  audio?: WaMedia;
  document?: WaMedia;
  sticker?: WaMedia;
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
  contacts?: { name?: { formatted_name?: string }; phones?: { phone?: string }[] }[];
  interactive?: { type?: string; button_reply?: { id?: string; title?: string }; list_reply?: { id?: string; title?: string } };
  button?: { text?: string; payload?: string };
  reaction?: { message_id?: string; emoji?: string };
  referral?: { source_url?: string; source_type?: string; headline?: string; body?: string };
};
type WaError = { code?: number; title?: string; message?: string; error_data?: { details?: string } };
type WaStatus = { id?: string; status?: string; timestamp?: string; recipient_id?: string; errors?: WaError[] };
type WaValue = {
  metadata?: { display_phone_number?: string; phone_number_id?: string };
  contacts?: { wa_id?: string; profile?: { name?: string } }[];
  messages?: WaMessage[];
  statuses?: WaStatus[];
};
export type WhatsAppPayload = { object?: string; entry?: { id?: string; changes?: { field?: string; value?: WaValue }[] }[] };

type Described = { text?: string; attachments: Attachment[]; context?: string };

function described(text: string | undefined, attachments: Attachment[], context?: string): Described {
  return { ...(text ? { text: text.slice(0, 5000) } : {}), attachments, ...(context ? { context } : {}) };
}

function media(type: string, item: WaMedia | undefined): Attachment[] {
  if (!item?.id) return [];
  return [{ type, mediaId: item.id, ...(item.mime_type ? { mimeType: item.mime_type } : {}), ...(item.filename ? { title: item.filename.slice(0, 200) } : {}) }];
}

/** Turns a WhatsApp message into text, attachments and a short note. Null: nothing to show (e.g. a reaction removed). */
export function describeWhatsAppMessage(message: WaMessage): Described | null {
  const ad = message.referral ? `Came from your ad${message.referral.headline ? `: “${message.referral.headline}”` : ''}` : undefined;
  switch (message.type) {
    case 'text':
      return described(message.text?.body, [], ad);
    case 'image':
      return described(message.image?.caption, media('image', message.image), ad);
    case 'video':
      return described(message.video?.caption, media('video', message.video), ad);
    case 'audio':
      return described(undefined, media('audio', message.audio), ad);
    case 'document':
      return described(message.document?.caption, media('file', message.document), ad);
    case 'sticker':
      return described(undefined, media('sticker', message.sticker));
    case 'location': {
      const place = message.location;
      const text = [place?.name, place?.address].filter(Boolean).join(', ');
      const hasPoint = typeof place?.latitude === 'number' && typeof place.longitude === 'number';
      return described(text || undefined, hasPoint ? [{ type: 'location', url: `https://www.google.com/maps?q=${place!.latitude},${place!.longitude}`, title: place?.name || 'Location' }] : []);
    }
    case 'contacts': {
      const people = (message.contacts ?? []).map((person) => [person.name?.formatted_name, person.phones?.[0]?.phone].filter(Boolean).join(' ')).filter(Boolean);
      return described(people.join('\n') || undefined, [], 'Shared a contact');
    }
    case 'interactive': {
      const reply = message.interactive?.button_reply ?? message.interactive?.list_reply;
      return described(reply?.title, [], message.interactive?.list_reply ? 'Chose from a list' : 'Tapped a button');
    }
    case 'button':
      return described(message.button?.text, [], 'Tapped a template button');
    case 'reaction':
      return message.reaction?.emoji ? described(message.reaction.emoji, [], 'Reacted to a message') : null;
    default:
      return described(undefined, [], 'Sent something the inbox cannot show (for example a poll or a view-once photo).');
  }
}

type NumberDoc = { phoneNumberId: string; wabaId: string; displayPhoneNumber?: string | null; verifiedName?: string | null };

/** Finds the chat with this person, or starts one: linked to their lead when the phone number matches. */
async function findOrCreateChat(number: NumberDoc, waId: string, name?: string) {
  const key = { platform: 'WHATSAPP', accountId: number.phoneNumberId, participantId: waId };
  const existing = await Conversation.findOne(key);
  if (existing) {
    if (name && !existing.contact?.name) await Conversation.updateOne({ _id: existing._id }, { $set: { 'contact.name': name } });
    return existing;
  }
  try {
    const conversation = await Conversation.create({
      ...key,
      pageId: number.wabaId,
      accountName: number.displayPhoneNumber ?? number.verifiedName ?? undefined,
      contact: { ...(name ? { name } : {}), phone: `+${waId}` },
      profileFetchedAt: new Date(),
    });
    const match = phoneFilter(waId);
    const lead = match ? await Lead.findOne(match).sort({ updatedAt: -1 }).select('_id assignedTo').lean() : null;
    const assignedTo = lead?.assignedTo ?? (await nextAssignee());
    await Conversation.updateOne({ _id: conversation._id }, { ...(assignedTo ? { assignedTo } : {}), ...(lead ? { leadId: lead._id } : {}) });
    if (lead) await activity(lead._id, undefined, 'CONVERSATION_LINKED', { platform: 'WHATSAPP', name: name ?? `+${waId}`, automatic: true });
    return conversation;
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      const conversation = await Conversation.findOne(key);
      if (conversation) return conversation;
    }
    throw error;
  }
}

const STATUS_RANK: Record<DeliveryStatus, number> = { accepted: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

/** A plain-language reason for WhatsApp's most common delivery errors. */
export function whatsappErrorMessage(error: WaError | { code?: number | undefined; message?: string | undefined }): string {
  switch (error.code) {
    case 131047:
      return 'More than 24 hours have passed since this person last wrote. Send an approved template instead.';
    case 131026:
      return 'WhatsApp could not deliver it: the number may not use WhatsApp, or the person has not accepted WhatsApp’s latest terms.';
    case 131049:
      return 'WhatsApp held back this marketing message to protect the person’s experience. Try again later or send a utility template.';
    case 131050:
      return 'This person has turned off marketing messages from the business.';
    case 131051:
      return 'WhatsApp does not support this kind of message.';
    case 132001:
      return 'The template does not exist in this language, or is not approved yet.';
    case 132000:
    case 132018:
      return 'The template values are missing or not allowed (no line breaks or long runs of spaces).';
    case 131056:
      return 'Too many messages to this person in a short time. Wait a moment and try again.';
    case 470:
      return 'More than 24 hours have passed since this person last wrote. Send an approved template instead.';
    default: {
      const details = 'error_data' in error ? error.error_data?.details : undefined;
      return details ?? error.message ?? 'WhatsApp did not deliver the message.';
    }
  }
}

async function updateStatus(status: WaStatus): Promise<boolean> {
  const next = status.status as DeliveryStatus | undefined;
  if (!status.id || !next || !(next in STATUS_RANK)) return false;
  const message = await InboxMessage.findOne({ mid: status.id }).select('status conversationId').lean();
  if (!message) return false;
  const current = message.status as DeliveryStatus | undefined;
  if (next !== 'failed' && current && STATUS_RANK[current] >= STATUS_RANK[next]) return false;
  const error = next === 'failed' ? whatsappErrorMessage(status.errors?.[0] ?? {}) : undefined;
  await InboxMessage.updateOne({ _id: message._id }, { $set: { status: next, ...(error ? { error } : {}) } });
  if (error) await logIntegration('WARN', 'WHATSAPP_NOT_DELIVERED', `A WhatsApp message was not delivered: ${error}`, { conversationId: String(message.conversationId), code: status.errors?.[0]?.code });
  return true;
}

async function handleMessage(number: NumberDoc, message: WaMessage, names: Map<string, string>): Promise<boolean> {
  if (!message.from || !message.id) return false;
  const content = describeWhatsAppMessage(message);
  if (!content) return false;
  const conversation = await findOrCreateChat(number, message.from, names.get(message.from));
  const inserted = await storeMessage({
    conversationId: conversation._id,
    mid: message.id,
    direction: 'IN',
    ...content,
    sentAt: message.timestamp ? new Date(Number(message.timestamp) * 1000) : new Date(),
    via: 'WEBHOOK',
  });
  if (!inserted) return false;
  await Conversation.updateOne({ _id: conversation._id }, { $inc: { unreadCount: 1 }, $set: { status: 'OPEN' }, $unset: { closedAt: 1, closedBy: 1 } });
  await refreshConversationSummary(conversation._id);
  return true;
}

/** Handles WhatsApp webhooks: new messages and delivery updates for numbers with the inbox on. */
export async function processWhatsAppWebhook(config: AppConfig, payload: WhatsAppPayload): Promise<{ messages: number; statuses: number; skipped: number; failed: number }> {
  void config;
  const totals = { messages: 0, statuses: 0, skipped: 0, failed: 0 };
  if (payload.object !== 'whatsapp_business_account') return totals;
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (change.field !== 'messages' || !value) continue;
      const phoneNumberId = value.metadata?.phone_number_id;
      const number = phoneNumberId ? await WhatsAppNumber.findOne({ phoneNumberId }).lean() : null;
      if (!number?.inbox) {
        totals.skipped += (value.messages?.length ?? 0) + (value.statuses?.length ?? 0);
        continue;
      }
      const names = new Map<string, string>();
      for (const contact of value.contacts ?? []) if (contact.wa_id && contact.profile?.name) names.set(contact.wa_id, contact.profile.name);
      for (const message of value.messages ?? []) {
        try {
          if (await handleMessage(number, message, names)) totals.messages += 1;
        } catch (error) {
          totals.failed += 1;
          await logIntegration('ERROR', 'MESSAGE_FAILED', `Could not save a WhatsApp message: ${(error as Error).message}. WhatsApp does not resend it; ask the person to write again if it is missing.`, { phoneNumberId });
        }
      }
      for (const status of value.statuses ?? []) {
        try {
          if (await updateStatus(status)) totals.statuses += 1;
        } catch {
          totals.failed += 1;
        }
      }
    }
  }
  if (totals.messages) await MetaConnection.updateOne({ key: 'default' }, { lastWebhookAt: new Date() });
  return totals;
}

/* ---------------- Sending ---------------- */

type SendResult = { contacts?: { input?: string; wa_id?: string }[]; messages?: { id?: string }[] };

async function post(config: AppConfig, phoneNumberId: string, body: Record<string, unknown>, userId: string, conversationId?: unknown): Promise<SendResult> {
  const { token } = await whatsappToken(config);
  try {
    return await graph.postJson<SendResult>(config, `${phoneNumberId}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', ...body }, token);
  } catch (error) {
    if (error instanceof MetaApiError) {
      const reason = whatsappErrorMessage({ code: error.code, message: error.message });
      await logIntegration('WARN', 'MESSAGE_NOT_SENT', `WhatsApp message not sent: ${reason}`, { conversationId: conversationId ? String(conversationId) : undefined, code: error.code }, userId);
      throw new AppError(`WhatsApp did not send the message: ${reason}`, error.isAuthError ? 400 : 502);
    }
    throw error;
  }
}

async function saveOutgoing(conversationId: unknown, mid: string | undefined, fields: Record<string, unknown>, userId: string) {
  const message = await InboxMessage.create({ conversationId, ...(mid ? { mid } : {}), direction: 'OUT', sentAt: new Date(), sentBy: userId, via: 'CRM', status: 'accepted', ...fields });
  const conversation = await Conversation.findById(conversationId).select('assignedTo').lean();
  await Conversation.updateOne({ _id: conversationId }, { $set: { unreadCount: 0, ...(conversation?.assignedTo ? {} : { assignedTo: userId }) } });
  await refreshConversationSummary(conversationId);
  return InboxMessage.findById(message._id).populate('sentBy', 'firstName lastName').lean();
}

/** Sends a free-text WhatsApp reply (only within 24 hours of the person's last message). */
export async function sendWhatsAppText(config: AppConfig, conversationId: unknown, text: string, userId: string) {
  const conversation = await Conversation.findById(conversationId);
  if (!conversation || conversation.platform !== 'WHATSAPP') throw new AppError('Conversation was not found.', 404);
  if (text.length > MAX_REPLY_LENGTH.WHATSAPP) throw new AppError('WhatsApp limits messages to 4,096 characters. Shorten the message or send it in parts.', 400);
  if (replyWindow(conversation.lastInboundAt, Date.now(), 'WHATSAPP').mode !== 'STANDARD') {
    throw new AppError(
      conversation.lastInboundAt
        ? 'More than 24 hours have passed since this person last wrote. WhatsApp only allows an approved template now.'
        : 'This person has not written to you yet. WhatsApp only allows an approved template to start a chat.',
      400,
    );
  }
  const result = await post(config, conversation.accountId, { to: conversation.participantId, type: 'text', text: { preview_url: true, body: text } }, userId, conversation._id);
  return saveOutgoing(conversation._id, result.messages?.[0]?.id, { text }, userId);
}

/** Shows the person as "read" on WhatsApp (blue ticks) when the team opens the chat. */
export async function markWhatsAppRead(config: AppConfig, conversationId: unknown): Promise<void> {
  const conversation = await Conversation.findById(conversationId).select('platform accountId').lean();
  if (conversation?.platform !== 'WHATSAPP') return;
  const last = await InboxMessage.findOne({ conversationId, direction: 'IN', mid: { $type: 'string' } }).sort({ sentAt: -1 }).select('mid sentAt').lean();
  // WhatsApp only accepts read receipts for messages from the last 30 days.
  if (!last?.mid || Date.now() - last.sentAt.getTime() > 30 * 24 * 3600_000) return;
  const { token } = await whatsappToken(config);
  await graph.postJson(config, `${conversation.accountId}/messages`, { messaging_product: 'whatsapp', status: 'read', message_id: last.mid }, token);
}

/* ---------------- Templates ---------------- */

type GraphComponent = { type?: string; format?: string; text?: string; buttons?: { type?: string; text?: string; url?: string }[] };
type GraphTemplate = { name: string; language: string; status?: string; category?: string; parameter_format?: string; components?: GraphComponent[] };

export type WhatsAppTemplate = {
  name: string;
  language: string;
  category?: string;
  header?: string;
  body: string;
  footer?: string;
  buttons: string[];
  /** Placeholders in the body, in order: "1", "2" … or names like "first_name". */
  params: string[];
  named: boolean;
};

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

export function templateParams(body: string): string[] {
  return [...new Set([...body.matchAll(PLACEHOLDER)].map((match) => match[1]!))];
}

export function renderTemplate(text: string, values: Record<string, string>): string {
  return text.replace(PLACEHOLDER, (whole, key: string) => values[key] ?? whole);
}

/**
 * Keeps the templates the inbox can send: text only, values in the body only.
 * Templates with a picture/video/document header, header values or link buttons with values are left out.
 */
export function toSendableTemplate(template: GraphTemplate): WhatsAppTemplate | null {
  if (template.status && template.status !== 'APPROVED') return null;
  if (template.category === 'AUTHENTICATION') return null;
  const parts = template.components ?? [];
  const known = new Set(['HEADER', 'BODY', 'FOOTER', 'BUTTONS']);
  if (parts.some((part) => !known.has(part.type ?? ''))) return null;
  const header = parts.find((part) => part.type === 'HEADER');
  const body = parts.find((part) => part.type === 'BODY')?.text;
  if (!body) return null;
  if (header && (header.format !== 'TEXT' || templateParams(header.text ?? '').length)) return null;
  const buttons = parts.find((part) => part.type === 'BUTTONS')?.buttons ?? [];
  if (buttons.some((button) => !['QUICK_REPLY', 'URL', 'PHONE_NUMBER'].includes(button.type ?? '') || (button.type === 'URL' && templateParams(button.url ?? '').length))) return null;
  const params = templateParams(body);
  const footer = parts.find((part) => part.type === 'FOOTER')?.text;
  return {
    name: template.name,
    language: template.language,
    ...(template.category ? { category: template.category } : {}),
    ...(header?.text ? { header: header.text } : {}),
    body,
    ...(footer ? { footer } : {}),
    buttons: buttons.map((button) => button.text ?? '').filter(Boolean),
    params,
    named: template.parameter_format === 'NAMED' || params.some((param) => !/^\d+$/.test(param)),
  };
}

const templateCache = new Map<string, { at: number; value: { templates: WhatsAppTemplate[]; hidden: number } }>();

/** Approved templates of a WhatsApp account (cached for a minute). */
export async function listWhatsAppTemplates(config: AppConfig, wabaId: string, fresh = false): Promise<{ templates: WhatsAppTemplate[]; hidden: number }> {
  const cached = templateCache.get(wabaId);
  if (!fresh && cached && Date.now() - cached.at < 60_000) return cached.value;
  const { token } = await whatsappToken(config);
  const all = await graphList<GraphTemplate>(config, `${wabaId}/message_templates`, { fields: 'name,language,status,category,components,parameter_format', status: 'APPROVED' }, token, 300);
  const approved = all.filter((template) => !template.status || template.status === 'APPROVED');
  const templates = approved.map(toSendableTemplate).filter((template): template is WhatsAppTemplate => Boolean(template));
  templates.sort((a, b) => a.name.localeCompare(b.name) || a.language.localeCompare(b.language));
  const value = { templates, hidden: approved.length - templates.length };
  templateCache.set(wabaId, { at: Date.now(), value });
  return value;
}

export type TemplateChoice = { name: string; language: string; params: Record<string, string> };

/** Checks the template and values, and returns what to send and the text the team will see. */
async function prepareTemplate(config: AppConfig, wabaId: string, choice: TemplateChoice) {
  const { templates } = await listWhatsAppTemplates(config, wabaId);
  const template = templates.find((item) => item.name === choice.name && item.language === choice.language);
  if (!template) throw new AppError('This template is not approved for this WhatsApp number, or cannot be sent from the inbox.', 400);
  const values: Record<string, string> = {};
  for (const key of template.params) {
    // WhatsApp rejects values with line breaks, tabs or more than four spaces in a row.
    const value = (choice.params[key] ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim();
    if (!value) throw new AppError(`Fill in {{${key}}} before sending.`, 400);
    if (value.length > 1000) throw new AppError(`Keep {{${key}}} under 1,000 characters.`, 400);
    values[key] = value;
  }
  const components = template.params.length
    ? [{ type: 'body', parameters: template.params.map((key) => ({ type: 'text', text: values[key], ...(template.named ? { parameter_name: key } : {}) })) }]
    : undefined;
  const text = [template.header, renderTemplate(template.body, values), template.footer].filter(Boolean).join('\n\n');
  return { template, text, body: { type: 'template', template: { name: template.name, language: { code: template.language }, ...(components ? { components } : {}) } } };
}

/** Sends an approved template in an existing WhatsApp chat (any time, also after 24 hours). */
export async function sendWhatsAppTemplate(config: AppConfig, conversationId: unknown, choice: TemplateChoice, userId: string) {
  const conversation = await Conversation.findById(conversationId);
  if (!conversation || conversation.platform !== 'WHATSAPP') throw new AppError('Conversation was not found.', 404);
  const prepared = await prepareTemplate(config, conversation.pageId, choice);
  const result = await post(config, conversation.accountId, { to: conversation.participantId, ...prepared.body }, userId, conversation._id);
  return saveOutgoing(conversation._id, result.messages?.[0]?.id, { text: prepared.text, template: prepared.template.name }, userId);
}

/** Starts a WhatsApp chat with a lead by sending an approved template. Returns the conversation. */
export async function startWhatsAppChat(config: AppConfig, input: { leadId: unknown; phoneNumberId?: string | undefined; template: TemplateChoice }, userId: string) {
  const lead = await Lead.findById(input.leadId).select('firstName lastName phone assignedTo').lean();
  if (!lead) throw new AppError('Lead was not found.', 404);
  const to = toWhatsAppId(lead.phone);
  if (!to) throw new AppError('Add the lead’s mobile number with the country code first (for example +8801712345678).', 400);
  const numbers = await WhatsAppNumber.find({ inbox: true, ...(input.phoneNumberId ? { phoneNumberId: input.phoneNumberId } : {}) }).lean();
  if (!numbers.length) throw new AppError('No WhatsApp number sends messages to the inbox yet (Integrations → Meta Business).', 400);
  if (numbers.length > 1 && !input.phoneNumberId) throw new AppError('Choose which WhatsApp number to send from.', 400);
  const number = numbers[0]!;
  const prepared = await prepareTemplate(config, number.wabaId, input.template);
  const result = await post(config, number.phoneNumberId, { to, ...prepared.body }, userId);
  // WhatsApp may return the number in its own form; replies come from that ID.
  const waId = result.contacts?.[0]?.wa_id ?? to;
  const name = [lead.firstName, lead.lastName].filter(Boolean).join(' ');
  const key = { platform: 'WHATSAPP', accountId: number.phoneNumberId, participantId: waId };
  const conversation =
    (await Conversation.findOneAndUpdate(key, { $setOnInsert: { ...key, pageId: number.wabaId, accountName: number.displayPhoneNumber ?? number.verifiedName ?? undefined, contact: { name, phone: `+${waId}` }, profileFetchedAt: new Date() } }, { upsert: true, new: true })) ??
    (await Conversation.findOne(key));
  if (!conversation) throw new AppError('Could not start the conversation.', 500);
  await Conversation.updateOne(
    { _id: conversation._id },
    { $set: { status: 'OPEN', ...(conversation.leadId ? {} : { leadId: lead._id }), ...(conversation.assignedTo ? {} : { assignedTo: lead.assignedTo ?? userId }) }, $unset: { closedAt: 1, closedBy: 1 } },
  );
  if (!conversation.leadId) await activity(lead._id, userId, 'CONVERSATION_LINKED', { platform: 'WHATSAPP', name });
  const message = await saveOutgoing(conversation._id, result.messages?.[0]?.id, { text: prepared.text, template: prepared.template.name }, userId);
  return { conversationId: String(conversation._id), message };
}
