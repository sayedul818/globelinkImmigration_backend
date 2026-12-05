import type { AppConfig } from '../config/env.js';
import { AppError } from '../middleware/error-handler.js';
import { Conversation, InboxMessage, type InboxPlatform } from '../models/inbox.js';
import { MetaConnection, MetaPage } from '../models/meta.js';
import { graph, graphList, MetaApiError } from './graph.js';
import { logIntegration, nextAssignee } from './leads.js';
import { pageToken } from './service.js';

/* =====================================================================
   Messenger and Instagram Direct messages: receive (webhook), backfill
   (sync) and reply. Meta's messaging rules apply to every reply:
   - within 24 hours of the customer's last message: a normal reply;
   - up to 7 days: only with the HUMAN_AGENT tag (needs Meta approval);
   - after that: no reply until the customer writes again.
   ===================================================================== */

const HOUR = 3600_000;
export const STANDARD_WINDOW_MS = 24 * HOUR;
export const HUMAN_AGENT_WINDOW_MS = 7 * 24 * HOUR;

/** Longest reply Meta accepts: 2,000 characters on Messenger, 1,000 bytes on Instagram, 4,096 on WhatsApp. */
export const MAX_REPLY_LENGTH: Record<InboxPlatform, number> = { MESSENGER: 2000, INSTAGRAM: 1000, WHATSAPP: 4096 };

/**
 * STANDARD: a normal reply. HUMAN_AGENT: Messenger/Instagram 24 hours to 7 days, tagged reply.
 * CLOSED: no reply until the person writes. TEMPLATE: WhatsApp after 24 hours, approved templates only.
 */
export type ReplyWindow = { mode: 'STANDARD' | 'HUMAN_AGENT' | 'CLOSED' | 'TEMPLATE'; closesAt?: Date };

export function replyWindow(lastInboundAt: Date | null | undefined, now = Date.now(), platform: InboxPlatform = 'MESSENGER'): ReplyWindow {
  if (platform === 'WHATSAPP') {
    // WhatsApp has no human-agent extension: after 24 hours only an approved template can be sent.
    if (lastInboundAt && now - lastInboundAt.getTime() < STANDARD_WINDOW_MS) return { mode: 'STANDARD', closesAt: new Date(lastInboundAt.getTime() + STANDARD_WINDOW_MS) };
    return { mode: 'TEMPLATE' };
  }
  if (!lastInboundAt) return { mode: 'CLOSED' };
  const since = lastInboundAt.getTime();
  if (now - since < STANDARD_WINDOW_MS) return { mode: 'STANDARD', closesAt: new Date(since + STANDARD_WINDOW_MS) };
  if (now - since < HUMAN_AGENT_WINDOW_MS) return { mode: 'HUMAN_AGENT', closesAt: new Date(since + HUMAN_AGENT_WINDOW_MS) };
  return { mode: 'CLOSED' };
}

type MetaPageDoc = { pageId: string; name?: string | null; instagram?: { id?: string | null; username?: string | null; name?: string | null } | null };

function account(page: MetaPageDoc, platform: InboxPlatform): { accountId: string; accountName: string | undefined } {
  if (platform === 'INSTAGRAM') {
    const username = page.instagram?.username;
    return { accountId: page.instagram?.id ?? '', accountName: username ? `@${username}` : (page.instagram?.name ?? undefined) };
  }
  return { accountId: page.pageId, accountName: page.name ?? undefined };
}

type ProfileHint = { name?: string | undefined; username?: string | undefined };

/** Reads the person's name and picture. Meta only shares these once they have messaged the Page. */
async function fetchProfile(config: AppConfig, pageId: string, platform: InboxPlatform, participantId: string): Promise<{ name?: string; username?: string; pictureUrl?: string }> {
  const { token } = await pageToken(config, pageId);
  if (platform === 'INSTAGRAM') {
    const profile = await graph.get<{ name?: string; username?: string; profile_pic?: string }>(config, participantId, { fields: 'name,username,profile_pic' }, token);
    return { ...(profile.name ? { name: profile.name } : {}), ...(profile.username ? { username: profile.username } : {}), ...(profile.profile_pic ? { pictureUrl: profile.profile_pic } : {}) };
  }
  const profile = await graph.get<{ first_name?: string; last_name?: string; profile_pic?: string }>(config, participantId, { fields: 'first_name,last_name,profile_pic' }, token);
  const name = [profile.first_name, profile.last_name].filter(Boolean).join(' ');
  return { ...(name ? { name } : {}), ...(profile.profile_pic ? { pictureUrl: profile.profile_pic } : {}) };
}

/** Finds the conversation with this person, or starts one (with their profile and a counsellor). */
async function findOrCreateConversation(config: AppConfig, page: MetaPageDoc, platform: InboxPlatform, participantId: string, hint: ProfileHint = {}) {
  const { accountId, accountName } = account(page, platform);
  const existing = await Conversation.findOne({ platform, accountId, participantId });
  if (existing) {
    if (!existing.contact?.name && (hint.name || hint.username)) {
      await Conversation.updateOne({ _id: existing._id }, { $set: { ...(hint.name ? { 'contact.name': hint.name } : {}), ...(hint.username ? { 'contact.username': hint.username } : {}) } });
    }
    return existing;
  }
  let contact: { name?: string; username?: string; pictureUrl?: string } = { ...(hint.name ? { name: hint.name } : {}), ...(hint.username ? { username: hint.username } : {}) };
  if (!contact.name) {
    contact = { ...contact, ...(await fetchProfile(config, page.pageId, platform, participantId).catch(() => ({}))) };
  }
  try {
    const conversation = await Conversation.create({ platform, pageId: page.pageId, accountId, accountName, participantId, contact, profileFetchedAt: new Date() });
    // Same round-robin as Meta leads, when it is switched on.
    const assignedTo = await nextAssignee();
    if (assignedTo) await Conversation.updateOne({ _id: conversation._id }, { assignedTo });
    return conversation;
  } catch (error) {
    // Two webhook calls for the same new person at once.
    if ((error as { code?: number }).code === 11000) {
      const conversation = await Conversation.findOne({ platform, accountId, participantId });
      if (conversation) return conversation;
    }
    throw error;
  }
}

export type Attachment = { type?: string | undefined; url?: string | undefined; title?: string | undefined; mediaId?: string | undefined; mimeType?: string | undefined };

const ATTACHMENT_LABELS: Record<string, string> = {
  image: 'Photo',
  video: 'Video',
  audio: 'Voice message',
  file: 'File',
  sticker: 'Sticker',
  location: 'Location',
  story_mention: 'Mentioned you in a story',
  share: 'Shared a post',
  ig_reel: 'Shared a reel',
  reel: 'Shared a reel',
  template: 'Message',
  fallback: 'Link',
};

function preview(message: { text?: string | null; attachments?: readonly { type?: string | null }[] | null; context?: string | null } | null): string {
  if (!message) return '';
  if (message.text) return message.text.slice(0, 160);
  const first = message.attachments?.[0];
  if (first) return `[${ATTACHMENT_LABELS[first.type ?? ''] ?? 'Attachment'}]`;
  return message.context ?? '';
}

/** Recomputes the list preview and reply window from the stored messages. */
export async function refreshConversationSummary(conversationId: unknown): Promise<void> {
  const [last, lastIn, lastOut] = await Promise.all([
    InboxMessage.findOne({ conversationId, deleted: { $ne: true } }).sort({ sentAt: -1 }).lean(),
    InboxMessage.findOne({ conversationId, direction: 'IN' }).sort({ sentAt: -1 }).select('sentAt').lean(),
    InboxMessage.findOne({ conversationId, direction: 'OUT' }).sort({ sentAt: -1 }).select('sentAt').lean(),
  ]);
  await Conversation.updateOne(
    { _id: conversationId },
    {
      $set: {
        lastMessageAt: last?.sentAt ?? lastIn?.sentAt ?? lastOut?.sentAt,
        lastMessageText: last ? preview(last) : 'Message removed',
        ...(last ? { lastDirection: last.direction } : {}),
        ...(lastIn ? { lastInboundAt: lastIn.sentAt } : {}),
        ...(lastOut ? { lastOutboundAt: lastOut.sentAt } : {}),
      },
    },
  );
}

/** Saves a message once (Meta's message ID is unique). Returns false for a repeat. */
export async function storeMessage(doc: Record<string, unknown> & { mid: string }): Promise<boolean> {
  try {
    const result = await InboxMessage.updateOne({ mid: doc.mid }, { $setOnInsert: doc }, { upsert: true });
    return result.upsertedCount > 0;
  } catch (error) {
    if ((error as { code?: number }).code === 11000) return false;
    throw error;
  }
}

type MessagingEvent = {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    is_deleted?: boolean;
    is_unsupported?: boolean;
    attachments?: { type?: string; payload?: { url?: string; title?: string } }[];
    reply_to?: { mid?: string; story?: { url?: string; id?: string } };
    quick_reply?: { payload?: string };
  };
  postback?: { mid?: string; title?: string; payload?: string };
};
export type MessagingPayload = { object?: string; entry?: { id?: string; time?: number; messaging?: MessagingEvent[] }[] };

async function handleEvent(config: AppConfig, page: MetaPageDoc, platform: InboxPlatform, event: MessagingEvent): Promise<boolean> {
  const { message, postback } = event;
  // Read receipts, deliveries and reactions carry neither.
  if (!message && !postback) return false;
  const { accountId } = account(page, platform);
  const echo = Boolean(message?.is_echo) || event.sender?.id === accountId;
  const participantId = echo ? event.recipient?.id : event.sender?.id;
  if (!participantId || participantId === accountId) return false;

  if (message?.is_deleted && message.mid) {
    // The person unsent the message (Instagram).
    const removed = await InboxMessage.findOneAndUpdate({ mid: message.mid }, { $set: { deleted: true, text: '', attachments: [] } });
    if (removed) await refreshConversationSummary(removed.conversationId);
    return false;
  }

  const sentAt = event.timestamp ? new Date(event.timestamp) : new Date();
  const mid = message?.mid ?? postback?.mid ?? `postback:${participantId}:${sentAt.getTime()}`;
  const conversation = await findOrCreateConversation(config, page, platform, participantId);
  const attachments = (message?.attachments ?? []).slice(0, 10).map((item) => ({ type: item.type, url: item.payload?.url, title: item.payload?.title }));
  const context = message?.reply_to?.story
    ? 'Replied to your story'
    : postback
      ? `Tapped “${postback.title ?? postback.payload ?? 'a button'}”`
      : message?.is_unsupported
        ? 'Sent something the inbox cannot show. Open it in Meta Business Suite.'
        : undefined;
  const inserted = await storeMessage({
    conversationId: conversation._id,
    mid,
    direction: echo ? 'OUT' : 'IN',
    text: message?.text?.slice(0, 5000),
    attachments,
    ...(context ? { context } : {}),
    sentAt,
    via: echo ? 'META' : 'WEBHOOK',
  });
  if (!inserted) return false;
  if (!echo) {
    // A new message from the customer reopens a finished conversation.
    await Conversation.updateOne({ _id: conversation._id }, { $inc: { unreadCount: 1 }, $set: { status: 'OPEN' }, $unset: { closedAt: 1, closedBy: 1 } });
  }
  await refreshConversationSummary(conversation._id);
  return true;
}

/** Handles Messenger ("page") and Instagram ("instagram") message webhooks. */
export async function processMessagingWebhook(config: AppConfig, payload: MessagingPayload): Promise<{ messages: number; skipped: number; failed: number }> {
  const totals = { messages: 0, skipped: 0, failed: 0 };
  if (payload.object !== 'page' && payload.object !== 'instagram') return totals;
  const platform: InboxPlatform = payload.object === 'instagram' ? 'INSTAGRAM' : 'MESSENGER';
  for (const entry of payload.entry ?? []) {
    const events = entry.messaging ?? [];
    if (!events.length || !entry.id) continue;
    const page = await MetaPage.findOne(platform === 'INSTAGRAM' ? { 'instagram.id': entry.id } : { pageId: entry.id }).lean();
    if (!page?.inbox) {
      totals.skipped += events.length;
      continue;
    }
    for (const event of events) {
      try {
        if (await handleEvent(config, page, platform, event)) totals.messages += 1;
      } catch (error) {
        totals.failed += 1;
        await logIntegration('ERROR', 'MESSAGE_FAILED', `Could not save a ${platform === 'INSTAGRAM' ? 'Instagram' : 'Messenger'} message: ${(error as Error).message}. "Sync messages" will load it.`, { pageId: page.pageId });
      }
    }
  }
  if (totals.messages) await MetaConnection.updateOne({ key: 'default' }, { lastWebhookAt: new Date() });
  return totals;
}

type GraphMessage = {
  id: string;
  message?: string;
  created_time?: string;
  from?: { id?: string; name?: string; username?: string };
  attachments?: { data?: { mime_type?: string; name?: string; file_url?: string; image_data?: { url?: string }; video_data?: { url?: string } }[] };
};
type GraphConversation = {
  id: string;
  updated_time?: string;
  participants?: { data?: { id: string; name?: string; username?: string }[] };
  messages?: { data?: GraphMessage[] };
};

function attachmentType(mime: string | undefined): string {
  if (!mime) return 'file';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'file';
}

/** Loads recent conversations from Meta, e.g. ones from before the inbox was switched on. */
export async function syncConversations(config: AppConfig, actorId?: string): Promise<{ conversations: number; messages: number; errors: string[] }> {
  const totals = { conversations: 0, messages: 0, errors: [] as string[] };
  const pages = await MetaPage.find({ inbox: true }).lean();
  for (const page of pages) {
    const { token } = await pageToken(config, page.pageId);
    const platforms: InboxPlatform[] = page.instagram?.id ? ['MESSENGER', 'INSTAGRAM'] : ['MESSENGER'];
    for (const platform of platforms) {
      const { accountId } = account(page, platform);
      let conversations: GraphConversation[];
      try {
        conversations = await graphList<GraphConversation>(
          config,
          `${page.pageId}/conversations`,
          { platform: platform === 'INSTAGRAM' ? 'instagram' : 'messenger', fields: 'id,updated_time,participants,messages.limit(25){id,message,created_time,from,attachments}' },
          token,
          50,
        );
      } catch (error) {
        if (error instanceof MetaApiError && error.isAuthError) throw error;
        totals.errors.push(`${platform === 'INSTAGRAM' ? 'Instagram' : page.name ?? page.pageId}: ${(error as Error).message}`);
        continue;
      }
      for (const item of conversations) {
        const person = item.participants?.data?.find((participant) => participant.id !== accountId && participant.id !== page.pageId);
        if (!person) continue;
        const conversation = await findOrCreateConversation(config, page, platform, person.id, { name: person.name, username: person.username });
        totals.conversations += 1;
        for (const message of item.messages?.data ?? []) {
          const inserted = await storeMessage({
            conversationId: conversation._id,
            mid: message.id,
            direction: message.from?.id === person.id ? 'IN' : 'OUT',
            text: message.message?.slice(0, 5000) || undefined,
            attachments: (message.attachments?.data ?? []).slice(0, 10).map((file) => ({
              type: attachmentType(file.mime_type),
              url: file.image_data?.url ?? file.video_data?.url ?? file.file_url,
              title: file.name,
            })),
            sentAt: message.created_time ? new Date(message.created_time) : new Date(),
            via: 'SYNC',
          });
          if (inserted) totals.messages += 1;
        }
        await refreshConversationSummary(conversation._id);
      }
    }
  }
  await logIntegration(totals.errors.length ? 'WARN' : 'INFO', 'INBOX_SYNC', `Message sync: ${totals.messages} new message${totals.messages === 1 ? '' : 's'} in ${totals.conversations} conversation${totals.conversations === 1 ? '' : 's'}${totals.errors.length ? `, ${totals.errors.length} problem${totals.errors.length === 1 ? '' : 's'}` : ''}.`, { ...totals }, actorId);
  return totals;
}

/** Sends a text reply through Meta, within the messaging window. */
export async function sendReply(config: AppConfig, conversationId: unknown, text: string, userId: string) {
  const conversation = await Conversation.findById(conversationId);
  if (!conversation) throw new AppError('Conversation was not found.', 404);
  const platform = conversation.platform as InboxPlatform;
  const limit = MAX_REPLY_LENGTH[platform];
  if (Buffer.byteLength(text, 'utf8') > (platform === 'INSTAGRAM' ? limit : limit * 4) || text.length > limit) {
    throw new AppError(`Instagram and Messenger limit replies to ${limit.toLocaleString('en')} characters. Shorten the message or send it in parts.`, 400);
  }
  const window = replyWindow(conversation.lastInboundAt);
  if (window.mode === 'CLOSED') {
    throw new AppError(
      conversation.lastInboundAt
        ? 'More than 7 days have passed since this person last wrote. Meta only allows a reply after they message again.'
        : 'Meta only allows replies after the person has written to you.',
      400,
    );
  }
  const { token } = await pageToken(config, conversation.pageId);
  let result: { message_id?: string };
  try {
    result = await graph.post<{ message_id?: string }>(
      config,
      `${conversation.pageId}/messages`,
      {
        recipient: JSON.stringify({ id: conversation.participantId }),
        messaging_type: window.mode === 'STANDARD' ? 'RESPONSE' : 'MESSAGE_TAG',
        ...(window.mode === 'HUMAN_AGENT' ? { tag: 'HUMAN_AGENT' } : {}),
        message: JSON.stringify({ text }),
      },
      token,
    );
  } catch (error) {
    if (error instanceof MetaApiError) {
      await logIntegration('WARN', 'MESSAGE_NOT_SENT', `Reply not sent: ${error.message}`, { conversationId: String(conversation._id), code: error.code, subcode: error.subcode }, userId);
      const hint = window.mode === 'HUMAN_AGENT' ? ' Replies after 24 hours need Meta’s Human Agent approval.' : '';
      throw new AppError(`Meta did not send the message: ${error.message}${hint}`, error.isAuthError ? 400 : 502);
    }
    throw error;
  }
  const sentAt = new Date();
  const fields = { conversationId: conversation._id, direction: 'OUT', text, sentAt };
  const extra = { sentBy: userId, via: 'CRM', ...(window.mode === 'HUMAN_AGENT' ? { tag: 'HUMAN_AGENT' } : {}) };
  // Meta also sends the reply back as an "echo"; the shared message ID keeps one copy.
  if (result.message_id) await InboxMessage.updateOne({ mid: result.message_id }, { $set: extra, $setOnInsert: fields }, { upsert: true });
  else await InboxMessage.create({ ...fields, ...extra });
  await Conversation.updateOne(
    { _id: conversation._id },
    { $set: { unreadCount: 0, ...(conversation.assignedTo ? {} : { assignedTo: userId }) } },
  );
  await refreshConversationSummary(conversation._id);
  return InboxMessage.findOne(result.message_id ? { mid: result.message_id } : { conversationId: conversation._id, sentBy: userId }).sort({ sentAt: -1 }).populate('sentBy', 'firstName lastName').lean();
}
