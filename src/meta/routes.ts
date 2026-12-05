import { Router, type Request } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { hasPermission, requireAuth, requirePermission } from '../auth/middleware.js';
import { normalizeOrigin, resolveAllowedOrigins } from '../middleware/cors.js';
import { AppError } from '../middleware/error-handler.js';
import { Lead, META_LEAD_SOURCE } from '../models/crm.js';
import { IntegrationLog, MetaAdAccount, MetaConnection, MetaLeadForm, MetaPage, WhatsAppNumber } from '../models/meta.js';
import { User } from '../models/user.js';
import { rateLimit } from '../lib/rate-limit.js';
import { decryptToken, encryptToken, safeEqual, verifyWebhookSignature } from './crypto.js';
import { graph, MetaApiError } from './graph.js';
import { logIntegration } from './leads.js';
import { processMessagingWebhook, type MessagingPayload } from './messaging.js';
import { processWhatsAppWebhook, refreshWhatsAppNumbers, setWhatsAppInbox, WHATSAPP_SCOPES, type WhatsAppPayload } from './whatsapp.js';
import {
  INBOX_SCOPES,
  inspectToken,
  META_SCOPES,
  metaConfigured,
  missingSettings,
  processLeadWebhook,
  recordConnectionError,
  refreshAccount,
  refreshForms,
  registerWebhook,
  syncLeads,
  updatePageSubscription,
  webhookStatus,
  type WebhookPayload,
} from './service.js';

/* =====================================================================
   /api/v1/meta: Meta Business integration (Settings → Integrations).
   ===================================================================== */

const PERMISSION = 'integration.manage';
const DEFAULT_RETURN_PATH = '/dashboard/integrations/meta';

function publicApiUrl(config: AppConfig, request: Request): string {
  if (config.PUBLIC_API_URL) return config.PUBLIC_API_URL.replace(/\/+$/, '');
  return `${request.protocol}://${request.get('host')}/api/v1`;
}

/** Only send people back to the website's own pages after connecting. */
function safeReturnTo(config: AppConfig, value: unknown): string {
  const allowed = resolveAllowedOrigins(config.CORS_ORIGINS, config.NODE_ENV);
  if (typeof value === 'string') {
    try {
      const url = new URL(value);
      if (allowed.has(normalizeOrigin(url.origin))) return `${url.origin}${url.pathname}`;
    } catch {
      /* fall through */
    }
  }
  const [first] = [...allowed];
  return `${first ?? ''}${DEFAULT_RETURN_PATH}`;
}

function withQuery(url: string, params: Record<string, string>): string {
  const target = new URL(url);
  for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
  return target.toString();
}

function metaError(error: unknown): never {
  if (error instanceof MetaApiError) throw new AppError(`Meta: ${error.message}`, error.status >= 500 ? 502 : 400);
  throw error;
}

function requireConfigured(config: AppConfig): void {
  if (!metaConfigured(config)) throw new AppError('Meta is not set up on the server yet. Add META_APP_ID and META_APP_SECRET.', 400);
}

type StatePayload = { purpose: 'meta-connect'; sub: string; returnTo: string; redirectUri: string };

export function createMetaRouter(config: AppConfig): Router {
  const router = Router();

  /** Reloads the WhatsApp numbers; problems become warnings (WhatsApp is optional). */
  async function whatsAppRefresh(): Promise<string[]> {
    try {
      return (await refreshWhatsAppNumbers(config)).warnings;
    } catch (error) {
      if (error instanceof MetaApiError && error.isAuthError && config.META_WHATSAPP_TOKEN) return ['WhatsApp: Meta does not accept META_WHATSAPP_TOKEN. Create a new system user token.'];
      if (error instanceof MetaApiError && error.isAuthError) throw error;
      return [`WhatsApp numbers could not be read: ${(error as Error).message}`];
    }
  }

  /* ---------------- Webhook (called by Meta) ---------------- */

  // Meta checks the URL once with a GET, sending back the verify token.
  router.get('/webhook', (request, response) => {
    const mode = request.query['hub.mode'];
    const token = request.query['hub.verify_token'];
    const challenge = request.query['hub.challenge'];
    if (mode === 'subscribe' && typeof token === 'string' && config.META_WEBHOOK_VERIFY_TOKEN && safeEqual(token, config.META_WEBHOOK_VERIFY_TOKEN) && typeof challenge === 'string') {
      response.type('text/plain').send(challenge);
      return;
    }
    response.sendStatus(403);
  });

  const webhookLimiter = rateLimit({ windowMs: 60_000, max: 600, message: 'Too many webhook calls.' });

  router.post('/webhook', webhookLimiter, async (request, response, next) => {
    try {
      if (!config.META_APP_SECRET) {
        response.sendStatus(503);
        return;
      }
      const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.from('');
      // Not logged: anyone can call this URL, and the log should not fill with their noise.
      if (!verifyWebhookSignature(config.META_APP_SECRET, raw, request.header('x-hub-signature-256'))) {
        response.sendStatus(401);
        return;
      }
      let payload: WebhookPayload;
      try {
        payload = JSON.parse(raw.toString('utf8')) as WebhookPayload;
      } catch {
        response.sendStatus(400);
        return;
      }
      // Finish before replying: on serverless hosting, work after the reply may be cut off.
      // Failures are logged and picked up by "Sync now", so Meta always gets a 200.
      const result = await processLeadWebhook(config, payload);
      const messages = await processMessagingWebhook(config, payload as MessagingPayload);
      const whatsapp = await processWhatsAppWebhook(config, payload as WhatsAppPayload);
      response.json({ received: true, ...result, messages: messages.messages + whatsapp.messages, statuses: whatsapp.statuses });
    } catch (error) {
      next(error);
    }
  });

  /* ---------------- OAuth callback (browser redirect from Facebook) ---------------- */

  router.get('/oauth/callback', async (request, response) => {
    let state: StatePayload;
    try {
      state = jwt.verify(String(request.query['state'] ?? ''), config.JWT_ACCESS_SECRET) as StatePayload;
      if (state.purpose !== 'meta-connect') throw new Error('purpose');
    } catch {
      response.redirect(withQuery(safeReturnTo(config, undefined), { meta: 'error', message: 'The connection link expired. Please try again.' }));
      return;
    }
    const back = (params: Record<string, string>) => response.redirect(withQuery(safeReturnTo(config, state.returnTo), params));
    if (request.query['error']) {
      back({ meta: 'cancelled' });
      return;
    }
    try {
      requireConfigured(config);
      const user = await User.findById(state.sub).select('role isActive').lean();
      if (!user?.isActive || !hasPermission(user.role, PERMISSION)) throw new AppError('You no longer have permission to connect Meta.', 403);
      const code = String(request.query['code'] ?? '');
      if (!code) throw new AppError('Facebook did not return an authorisation code.', 400);
      const short = await graph.get<{ access_token: string }>(config, 'oauth/access_token', { client_id: config.META_APP_ID, client_secret: config.META_APP_SECRET, redirect_uri: state.redirectUri, code });
      const long = await graph.get<{ access_token: string }>(config, 'oauth/access_token', { grant_type: 'fb_exchange_token', client_id: config.META_APP_ID, client_secret: config.META_APP_SECRET, fb_exchange_token: short.access_token });
      const me = await graph.get<{ id: string; name?: string }>(config, 'me', { fields: 'id,name' }, long.access_token);
      const info = await inspectToken(config, long.access_token).catch(() => ({ scopes: [] as string[], valid: true }) as Awaited<ReturnType<typeof inspectToken>>);
      await MetaConnection.findOneAndUpdate(
        { key: 'default' },
        {
          $set: {
            status: 'CONNECTED',
            facebookUserId: me.id,
            facebookUserName: me.name,
            userToken: encryptToken(config, long.access_token),
            scopes: info.scopes,
            tokenExpiresAt: info.expiresAt ?? null,
            dataAccessExpiresAt: info.dataAccessExpiresAt ?? null,
            connectedBy: state.sub,
            connectedAt: new Date(),
            lastCheckedAt: new Date(),
            lastError: '',
          },
        },
        { upsert: true },
      );
      const result = await refreshAccount(config);
      result.warnings.push(...(await whatsAppRefresh()));
      // Pages and WhatsApp numbers that were on before a reconnect keep receiving leads and messages.
      for (const page of await MetaPage.find({ $or: [{ selected: true }, { inbox: true }] })) {
        await updatePageSubscription(config, page.pageId).catch(async (error: Error) => {
          await MetaPage.updateOne({ _id: page._id }, { lastError: error.message });
        });
      }
      for (const number of await WhatsAppNumber.find({ inbox: true })) {
        await setWhatsAppInbox(config, number.phoneNumberId, true).catch(async (error: Error) => {
          await WhatsAppNumber.updateOne({ _id: number._id }, { lastError: error.message });
        });
      }
      await logIntegration('INFO', 'CONNECTED', `Connected as ${me.name ?? me.id}: ${result.pages} Page(s), ${result.adAccounts} ad account(s).`, { warnings: result.warnings }, state.sub);
      back({ meta: 'connected' });
    } catch (error) {
      const message = error instanceof AppError || error instanceof MetaApiError ? error.message : 'Something went wrong while connecting.';
      await logIntegration('ERROR', 'CONNECT_FAILED', message, undefined, state.sub);
      back({ meta: 'error', message: message.slice(0, 200) });
    }
  });

  /* ---------------- Staff ---------------- */

  router.use(requireAuth(config), requirePermission(PERMISSION));

  router.get('/status', async (request, response, next) => {
    try {
      const [connection, pages, numbers, forms, adAccounts, metaLeads, metaThisMonth] = await Promise.all([
        MetaConnection.findOne({ key: 'default' }).populate('connectedBy', 'firstName lastName').populate('assignees', 'firstName lastName role').lean(),
        MetaPage.find().sort({ name: 1 }).lean(),
        WhatsAppNumber.find().sort({ displayPhoneNumber: 1 }).lean(),
        MetaLeadForm.find().sort({ createdTime: -1 }).lean(),
        MetaAdAccount.find().sort({ name: 1 }).lean(),
        Lead.countDocuments({ source: META_LEAD_SOURCE }),
        Lead.countDocuments({ source: META_LEAD_SOURCE, createdAt: { $gte: new Date(new Date().getFullYear(), new Date().getMonth(), 1) } }),
      ]);
      const base = publicApiUrl(config, request);
      const connected = connection && connection.status !== 'DISCONNECTED' ? connection : null;
      response.json({
        configured: metaConfigured(config),
        missing: missingSettings(config),
        graphVersion: config.META_GRAPH_VERSION,
        redirectUri: `${base}/meta/oauth/callback`,
        webhookUrl: `${base}/meta/webhook`,
        requestedScopes: META_SCOPES,
        inboxScopes: INBOX_SCOPES,
        connection: connected
          ? {
              status: connected.status,
              facebookUserName: connected.facebookUserName,
              connectedAt: connected.connectedAt,
              connectedBy: connected.connectedBy,
              scopes: connected.scopes,
              missingScopes: connected.scopes.length ? META_SCOPES.filter((scope) => !connected.scopes.includes(scope)) : [],
              tokenExpiresAt: connected.tokenExpiresAt,
              dataAccessExpiresAt: connected.dataAccessExpiresAt,
              lastCheckedAt: connected.lastCheckedAt,
              lastError: connected.lastError,
              lastSyncAt: connected.lastSyncAt,
              lastSyncSummary: connected.lastSyncSummary,
              lastWebhookAt: connected.lastWebhookAt,
              autoAssign: connected.autoAssign,
              assignees: connected.assignees,
            }
          : null,
        pages: connected
          ? pages.map((page) => ({
              pageId: page.pageId,
              name: page.name,
              category: page.category,
              pictureUrl: page.pictureUrl,
              selected: page.selected,
              subscribed: page.subscribed,
              inbox: page.inbox ?? false,
              subscribedFields: page.subscribedFields ?? [],
              instagram: page.instagram?.id ? page.instagram : null,
              lastError: page.lastError,
              forms: forms.filter((form) => form.pageId === page.pageId),
            }))
          : [],
        whatsapp: {
          systemToken: Boolean(config.META_WHATSAPP_TOKEN),
          scopes: WHATSAPP_SCOPES,
          numbers: connected
            ? numbers.map((number) => ({
                phoneNumberId: number.phoneNumberId,
                wabaId: number.wabaId,
                wabaName: number.wabaName,
                displayPhoneNumber: number.displayPhoneNumber,
                verifiedName: number.verifiedName,
                qualityRating: number.qualityRating,
                inbox: number.inbox,
                lastError: number.lastError,
              }))
            : [],
        },
        adAccounts: connected ? adAccounts : [],
        leads: { total: metaLeads, thisMonth: metaThisMonth },
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/connect', async (request, response, next) => {
    try {
      requireConfigured(config);
      const input = z.object({ returnTo: z.string().max(500).optional() }).parse(request.body ?? {});
      const redirectUri = `${publicApiUrl(config, request)}/meta/oauth/callback`;
      const payload: StatePayload = { purpose: 'meta-connect', sub: request.auth!.userId, returnTo: safeReturnTo(config, input.returnTo), redirectUri };
      const state = jwt.sign(payload, config.JWT_ACCESS_SECRET, { expiresIn: '15m' });
      const url = new URL(`https://www.facebook.com/${config.META_GRAPH_VERSION}/dialog/oauth`);
      url.searchParams.set('client_id', config.META_APP_ID);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('state', state);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', META_SCOPES.join(','));
      response.json({ url: url.toString(), redirectUri });
    } catch (error) {
      next(error);
    }
  });

  /** Re-reads Pages, Instagram accounts, ad accounts and the token's expiry. */
  router.post('/refresh', async (request, response, next) => {
    try {
      requireConfigured(config);
      const connection = await MetaConnection.findOne({ key: 'default', status: { $ne: 'DISCONNECTED' } }).select('+userToken');
      if (!connection?.userToken) throw new AppError('Meta is not connected.', 400);
      const info = await inspectToken(config, decryptToken(config, connection.userToken));
      if (!info.valid) {
        await MetaConnection.updateOne({ _id: connection._id }, { status: 'ERROR', lastError: 'Meta no longer accepts the saved sign-in. Please reconnect the account.', lastCheckedAt: new Date() });
        throw new AppError('Meta no longer accepts the saved sign-in. Please reconnect the account.', 400);
      }
      const result = await refreshAccount(config);
      result.warnings.push(...(await whatsAppRefresh()));
      await MetaConnection.updateOne({ _id: connection._id }, { status: 'CONNECTED', lastError: '', scopes: info.scopes, tokenExpiresAt: info.expiresAt ?? null, dataAccessExpiresAt: info.dataAccessExpiresAt ?? null, lastCheckedAt: new Date() });
      await logIntegration('INFO', 'REFRESHED', `Account refreshed: ${result.pages} Page(s), ${result.adAccounts} ad account(s).`, { warnings: result.warnings }, request.auth!.userId);
      response.json(result);
    } catch (error) {
      await recordConnectionError(error);
      next(error instanceof MetaApiError ? new AppError(`Meta: ${error.message}`, 400) : error);
    }
  });

  router.patch('/pages/:pageId', async (request, response, next) => {
    try {
      requireConfigured(config);
      const input = z.object({ selected: z.boolean().optional(), inbox: z.boolean().optional() }).refine((value) => value.selected !== undefined || value.inbox !== undefined, 'Nothing to change.').parse(request.body);
      const pageId = String(request.params['pageId']);
      const page = await MetaPage.findOne({ pageId }).lean();
      if (!page) throw new AppError('Page was not found.', 404);
      let fields: string[] = [];
      try {
        fields = await updatePageSubscription(config, pageId, { ...(input.selected === undefined ? {} : { leads: input.selected }), ...(input.inbox === undefined ? {} : { inbox: input.inbox }) });
        if (input.selected) await refreshForms(config, pageId).catch(() => 0);
      } catch (error) {
        await recordConnectionError(error);
        metaError(error);
      }
      const name = page.name ?? pageId;
      if (input.selected !== undefined) await logIntegration('INFO', input.selected ? 'PAGE_SELECTED' : 'PAGE_UNSELECTED', `${input.selected ? 'Receiving' : 'Stopped receiving'} leads from ${name}.`, { pageId }, request.auth!.userId);
      if (input.inbox !== undefined) await logIntegration('INFO', input.inbox ? 'INBOX_ON' : 'INBOX_OFF', `${input.inbox ? 'Messages from' : 'Stopped receiving messages from'} ${name}${page.instagram?.username ? ` and @${page.instagram.username}` : ''}${input.inbox ? ' now go to the inbox' : ''}.`, { pageId }, request.auth!.userId);
      const updated = await MetaPage.findOne({ pageId }).lean();
      response.json({ pageId, selected: updated?.selected ?? false, inbox: updated?.inbox ?? false, subscribedFields: fields });
    } catch (error) {
      next(error);
    }
  });

  /** Turns "WhatsApp messages to the inbox" on or off for one number. */
  router.patch('/whatsapp/:phoneNumberId', async (request, response, next) => {
    try {
      requireConfigured(config);
      const input = z.object({ inbox: z.boolean() }).strict().parse(request.body);
      const phoneNumberId = String(request.params['phoneNumberId']);
      const number = await WhatsAppNumber.findOne({ phoneNumberId }).lean();
      if (!number) throw new AppError('WhatsApp number was not found.', 404);
      try {
        await setWhatsAppInbox(config, phoneNumberId, input.inbox);
      } catch (error) {
        if (!config.META_WHATSAPP_TOKEN) await recordConnectionError(error);
        if (error instanceof MetaApiError) {
          await WhatsAppNumber.updateOne({ phoneNumberId }, { lastError: error.message });
          throw new AppError(`Meta: ${error.message}`, error.status >= 500 ? 502 : 400);
        }
        throw error;
      }
      const label = number.displayPhoneNumber ?? phoneNumberId;
      await logIntegration('INFO', input.inbox ? 'WHATSAPP_INBOX_ON' : 'WHATSAPP_INBOX_OFF', input.inbox ? `WhatsApp messages to ${label} now go to the inbox.` : `Stopped receiving WhatsApp messages to ${label}.`, { phoneNumberId }, request.auth!.userId);
      response.json({ phoneNumberId, inbox: input.inbox });
    } catch (error) {
      next(error);
    }
  });

  router.post('/pages/:pageId/forms/refresh', async (request, response, next) => {
    try {
      requireConfigured(config);
      const count = await refreshForms(config, String(request.params['pageId'])).catch(metaError);
      response.json({ forms: count });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/forms/:formId', async (request, response, next) => {
    try {
      const input = z.object({ selected: z.boolean().optional(), pipeline: z.enum(['STUDENT', 'TOURIST']).optional() }).parse(request.body);
      const form = await MetaLeadForm.findOneAndUpdate({ formId: String(request.params['formId']) }, input, { new: true });
      if (!form) throw new AppError('Lead form was not found.', 404);
      response.json(form);
    } catch (error) {
      next(error);
    }
  });

  router.patch('/settings', async (request, response, next) => {
    try {
      const input = z.object({ autoAssign: z.boolean().optional(), assignees: z.array(z.string().regex(/^[a-f\d]{24}$/i)).max(50).optional() }).parse(request.body);
      if (input.assignees?.length) {
        const found = await User.countDocuments({ _id: { $in: input.assignees }, isActive: true, role: { $ne: 'CUSTOMER' } });
        if (found !== new Set(input.assignees).size) throw new AppError('Choose active staff members only.', 400);
      }
      const connection = await MetaConnection.findOneAndUpdate({ key: 'default', status: { $ne: 'DISCONNECTED' } }, input, { new: true });
      if (!connection) throw new AppError('Meta is not connected.', 400);
      response.json({ autoAssign: connection.autoAssign, assignees: connection.assignees });
    } catch (error) {
      next(error);
    }
  });

  router.post('/sync', async (request, response, next) => {
    try {
      requireConfigured(config);
      if (!(await MetaConnection.exists({ key: 'default', status: { $ne: 'DISCONNECTED' } }))) throw new AppError('Meta is not connected.', 400);
      const result = await syncLeads(config, request.auth!.userId).catch(async (error: unknown) => {
        await recordConnectionError(error);
        return metaError(error);
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/webhook-status', async (request, response, next) => {
    try {
      requireConfigured(config);
      const expected = `${publicApiUrl(config, request)}/meta/webhook`;
      const status = await webhookStatus(config).catch(metaError);
      response.json({ ...status, expectedUrl: expected, matches: status.callbackUrl === expected });
    } catch (error) {
      next(error);
    }
  });

  router.post('/webhook/register', async (request, response, next) => {
    try {
      requireConfigured(config);
      if (!config.META_WEBHOOK_VERIFY_TOKEN) throw new AppError('Add META_WEBHOOK_VERIFY_TOKEN on the server first.', 400);
      const callbackUrl = `${publicApiUrl(config, request)}/meta/webhook`;
      if (!callbackUrl.startsWith('https://')) throw new AppError('Meta only sends webhooks to an https:// address. Set PUBLIC_API_URL to the live API address.', 400);
      const warnings = await registerWebhook(config, callbackUrl).catch(metaError);
      await logIntegration(warnings.length ? 'WARN' : 'INFO', 'WEBHOOK_REGISTERED', `Webhook registered: ${callbackUrl}`, { warnings }, request.auth!.userId);
      response.json({ registered: true, callbackUrl, warnings });
    } catch (error) {
      next(error);
    }
  });

  /** Runs every check and reports each one, instead of stopping at the first problem. */
  router.post('/test', async (request, response, next) => {
    try {
      const checks: { label: string; ok: boolean; detail: string }[] = [];
      let inboxPermissionsMissing: string[] = [];
      let whatsappPermissionsMissing: string[] = [];
      const add = (label: string, ok: boolean, detail: string) => checks.push({ label, ok, detail });
      const missing = missingSettings(config);
      add('Server settings', missing.length === 0, missing.length ? `Missing: ${missing.join(', ')}` : 'App ID, app secret and verify token are set.');
      const connection = await MetaConnection.findOne({ key: 'default', status: { $ne: 'DISCONNECTED' } }).select('+userToken');
      if (!metaConfigured(config) || !connection?.userToken) {
        add('Meta account', false, 'Not connected yet.');
        response.json({ ok: false, checks });
        return;
      }
      try {
        const info = await inspectToken(config, decryptToken(config, connection.userToken));
        const absent = META_SCOPES.filter((scope) => !info.scopes.includes(scope) && !INBOX_SCOPES.includes(scope) && !WHATSAPP_SCOPES.includes(scope));
        const inboxAbsent = INBOX_SCOPES.filter((scope) => !info.scopes.includes(scope));
        inboxPermissionsMissing = inboxAbsent;
        whatsappPermissionsMissing = WHATSAPP_SCOPES.filter((scope) => !info.scopes.includes(scope));
        add('Sign-in', info.valid, info.valid ? `Valid${info.expiresAt ? ` until ${info.expiresAt.toDateString()}` : ', does not expire'}.` : 'Meta no longer accepts it. Reconnect the account.');
        add('Permissions', absent.length === 0, absent.length ? `Not granted: ${absent.join(', ')}` : 'All lead permissions are granted.');
        await MetaConnection.updateOne({ _id: connection._id }, { lastCheckedAt: new Date(), scopes: info.scopes, ...(info.valid ? { status: 'CONNECTED', lastError: '' } : { status: 'ERROR', lastError: 'Meta no longer accepts the saved sign-in. Please reconnect the account.' }) });
      } catch (error) {
        add('Sign-in', false, (error as Error).message);
      }
      const inboxPages = await MetaPage.find({ inbox: true }).lean();
      if (inboxPages.length) {
        add('Inbox permissions', inboxPermissionsMissing.length === 0, inboxPermissionsMissing.length ? `Not granted: ${inboxPermissionsMissing.join(', ')}. Reconnect the account and allow messaging.` : `Messages from ${inboxPages.map((page) => page.name).join(', ')} can be read and answered.`);
      }
      const whatsappNumbers = await WhatsAppNumber.find({ inbox: true }).lean();
      if (whatsappNumbers.length) {
        const list = whatsappNumbers.map((number) => number.displayPhoneNumber ?? number.phoneNumberId).join(', ');
        if (config.META_WHATSAPP_TOKEN) add('WhatsApp', true, `Using the system user token for ${list}.`);
        else add('WhatsApp permissions', whatsappPermissionsMissing.length === 0, whatsappPermissionsMissing.length ? `Not granted: ${whatsappPermissionsMissing.join(', ')}. Reconnect the account and allow WhatsApp, or set META_WHATSAPP_TOKEN.` : `Messages to ${list} can be read and answered.`);
        const unsubscribed = whatsappNumbers.filter((number) => !number.subscribed);
        if (unsubscribed.length) add('WhatsApp subscriptions', false, `Not subscribed: ${unsubscribed.map((number) => number.displayPhoneNumber).join(', ')}. Switch the inbox off and on again.`);
      }
      const selected = await MetaPage.find({ selected: true }).lean();
      add('Pages', selected.length > 0, selected.length ? `${selected.length} Page(s) send leads: ${selected.map((page) => page.name).join(', ')}.` : 'No Page is selected yet.');
      const unsubscribed = selected.filter((page) => !page.subscribed);
      if (selected.length) add('Page subscriptions', unsubscribed.length === 0, unsubscribed.length ? `Not subscribed: ${unsubscribed.map((page) => page.name).join(', ')}` : 'Every selected Page is subscribed to lead notifications.');
      const inboxUnsubscribed = inboxPages.filter((page) => !page.subscribedFields?.includes('messages'));
      if (inboxPages.length && inboxUnsubscribed.length) add('Message subscriptions', false, `Not subscribed to messages: ${inboxUnsubscribed.map((page) => page.name).join(', ')}. Switch the inbox off and on again.`);
      try {
        const status = await webhookStatus(config);
        const expected = `${publicApiUrl(config, request)}/meta/webhook`;
        if (inboxPages.length) add('Message webhook', status.messenger, status.messenger ? `Messenger${status.instagram ? ' and Instagram' : ''} messages are delivered.${status.instagram || !inboxPages.some((page) => page.instagram?.id) ? '' : ' Instagram messages are not registered yet: press Register webhook.'}` : 'Messages are not registered with the webhook yet: press Register webhook.');
        if (whatsappNumbers.length) add('WhatsApp webhook', status.whatsapp, status.whatsapp ? 'WhatsApp messages are delivered.' : 'WhatsApp messages are not registered with the webhook yet: press Register webhook.');
        add('Webhook', status.active && status.callbackUrl === expected, status.registered ? (status.callbackUrl === expected ? 'Registered and active.' : `Registered to a different address: ${status.callbackUrl ?? 'unknown'}`) : 'Not registered with Meta yet.');
      } catch (error) {
        add('Webhook', false, (error as Error).message);
      }
      const ok = checks.every((check) => check.ok);
      await logIntegration(ok ? 'INFO' : 'WARN', 'TEST', ok ? 'Connection test passed.' : `Connection test: ${checks.filter((check) => !check.ok).map((check) => check.label).join(', ')} need attention.`, undefined, request.auth!.userId);
      response.json({ ok, checks });
    } catch (error) {
      next(error);
    }
  });

  router.get('/logs', async (_request, response, next) => {
    try {
      response.json(await IntegrationLog.find({ provider: 'META' }).sort({ createdAt: -1 }).limit(50).populate('actorId', 'firstName lastName').lean());
    } catch (error) {
      next(error);
    }
  });

  /** Stops lead delivery and deletes the saved tokens. Imported leads stay in the CRM. */
  router.delete('/connection', async (request, response, next) => {
    try {
      const connection = await MetaConnection.findOne({ key: 'default', status: { $ne: 'DISCONNECTED' } }).select('+userToken');
      if (!connection) throw new AppError('Meta is not connected.', 400);
      if (metaConfigured(config)) {
        for (const page of await MetaPage.find({ subscribed: true })) await updatePageSubscription(config, page.pageId, { leads: false, inbox: false }).catch(() => undefined);
        for (const number of await WhatsAppNumber.find({ inbox: true })) await setWhatsAppInbox(config, number.phoneNumberId, false).catch(() => undefined);
        // Also remove the app's access on Facebook's side.
        if (connection.userToken) await graph.delete(config, 'me/permissions', {}, decryptToken(config, connection.userToken)).catch(() => undefined);
      }
      await Promise.all([MetaPage.deleteMany({}), MetaLeadForm.deleteMany({}), MetaAdAccount.deleteMany({}), WhatsAppNumber.deleteMany({})]);
      await MetaConnection.updateOne({ _id: connection._id }, { $set: { status: 'DISCONNECTED', autoAssign: false }, $unset: { userToken: 1, scopes: 1, tokenExpiresAt: 1, dataAccessExpiresAt: 1, lastError: 1 } });
      await logIntegration('INFO', 'DISCONNECTED', 'Meta account disconnected. Imported leads and inbox history were kept.', undefined, request.auth!.userId);
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  return router;
}
