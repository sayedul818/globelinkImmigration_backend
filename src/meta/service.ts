import type { AppConfig } from '../config/env.js';
import { MetaAdAccount, MetaConnection, MetaLeadForm, MetaPage } from '../models/meta.js';
import { decryptToken, encryptToken } from './crypto.js';
import { appToken, graph, graphList, MetaApiError } from './graph.js';
import { basicLeadFieldsParam, fetchLead, importMetaLead, leadFieldsParam, logIntegration, type GraphLead } from './leads.js';

/* =====================================================================
   Meta Business integration: account data, sync and webhooks.
   ===================================================================== */

/** Permissions requested when connecting. Lead access needs App Review in live mode. */
export const META_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_metadata',
  'pages_manage_ads',
  'leads_retrieval',
  'ads_read',
  'instagram_basic',
  'business_management',
  // Unified inbox (each needs App Review for live use).
  'pages_messaging',
  'instagram_manage_messages',
  // WhatsApp in the inbox (not needed when META_WHATSAPP_TOKEN is set).
  'whatsapp_business_management',
  'whatsapp_business_messaging',
];

/** Permissions the inbox needs on top of the lead permissions. */
export const INBOX_SCOPES = ['pages_messaging', 'instagram_manage_messages'];

/** Page webhook fields for Messenger (echoes are replies sent from Meta Business Suite). */
export const MESSAGING_FIELDS = ['messages', 'messaging_postbacks', 'message_echoes'];

export function metaConfigured(config: AppConfig): boolean {
  return Boolean(config.META_APP_ID && config.META_APP_SECRET);
}

export function missingSettings(config: AppConfig): string[] {
  const missing: string[] = [];
  if (!config.META_APP_ID) missing.push('META_APP_ID');
  if (!config.META_APP_SECRET) missing.push('META_APP_SECRET');
  if (!config.META_WEBHOOK_VERIFY_TOKEN) missing.push('META_WEBHOOK_VERIFY_TOKEN');
  return missing;
}

async function userToken(config: AppConfig): Promise<string> {
  const connection = await MetaConnection.findOne({ key: 'default', status: { $ne: 'DISCONNECTED' } }).select('+userToken');
  if (!connection?.userToken) throw new MetaApiError('Meta is not connected.', 400);
  return decryptToken(config, connection.userToken);
}

export async function pageToken(config: AppConfig, pageId: string): Promise<{ token: string; name?: string | null | undefined }> {
  const page = await MetaPage.findOne({ pageId }).select('+accessToken');
  if (!page?.accessToken) throw new MetaApiError('This Page is not connected.', 404);
  return { token: decryptToken(config, page.accessToken), name: page.name };
}

/** Saves why the connection stopped working, so the settings page can show it. */
export async function recordConnectionError(error: unknown): Promise<void> {
  if (error instanceof MetaApiError && error.isAuthError) {
    await MetaConnection.updateOne({ key: 'default' }, { status: 'ERROR', lastError: 'Meta no longer accepts the saved sign-in. Please reconnect the account.' });
  }
}

/** Reads token expiry from Meta's debug_token endpoint. */
export async function inspectToken(config: AppConfig, token: string): Promise<{ expiresAt?: Date; dataAccessExpiresAt?: Date; scopes: string[]; valid: boolean }> {
  const result = await graph.get<{ data?: { is_valid?: boolean; expires_at?: number; data_access_expires_at?: number; scopes?: string[] } }>(config, 'debug_token', { input_token: token }, appToken(config));
  const data = result.data ?? {};
  return {
    valid: Boolean(data.is_valid),
    scopes: data.scopes ?? [],
    ...(data.expires_at ? { expiresAt: new Date(data.expires_at * 1000) } : {}),
    ...(data.data_access_expires_at ? { dataAccessExpiresAt: new Date(data.data_access_expires_at * 1000) } : {}),
  };
}

type GraphPage = {
  id: string;
  name?: string;
  category?: string;
  access_token?: string;
  tasks?: string[];
  picture?: { data?: { url?: string } };
  instagram_business_account?: { id: string; username?: string; name?: string; profile_picture_url?: string };
};

/** Loads the Pages, Instagram accounts and ad accounts the connected person can manage. */
export async function refreshAccount(config: AppConfig): Promise<{ pages: number; adAccounts: number; warnings: string[] }> {
  const token = await userToken(config);
  const warnings: string[] = [];
  let pages: GraphPage[];
  try {
    pages = await graphList<GraphPage>(config, 'me/accounts', { fields: 'id,name,category,access_token,tasks,picture{url},instagram_business_account{id,username,name,profile_picture_url}' }, token, 200);
  } catch (error) {
    if (error instanceof MetaApiError && !error.isAuthError) {
      // Instagram fields need instagram_basic; load the Pages without them.
      warnings.push('Instagram accounts could not be read. Check the instagram_basic permission.');
      pages = await graphList<GraphPage>(config, 'me/accounts', { fields: 'id,name,category,access_token,tasks,picture{url}' }, token, 200);
    } else throw error;
  }
  const seen: string[] = [];
  for (const page of pages) {
    seen.push(page.id);
    await MetaPage.updateOne(
      { pageId: page.id },
      {
        $set: {
          name: page.name,
          category: page.category,
          pictureUrl: page.picture?.data?.url,
          tasks: page.tasks ?? [],
          ...(page.access_token ? { accessToken: encryptToken(config, page.access_token) } : {}),
          instagram: page.instagram_business_account
            ? { id: page.instagram_business_account.id, username: page.instagram_business_account.username, name: page.instagram_business_account.name, pictureUrl: page.instagram_business_account.profile_picture_url }
            : undefined,
        },
      },
      { upsert: true },
    );
  }
  // Pages the person can no longer manage stop sending leads.
  await MetaPage.updateMany({ pageId: { $nin: seen } }, { selected: false, subscribed: false, lastError: 'This Page is no longer available to the connected account.' });

  let adAccounts = 0;
  try {
    const accounts = await graphList<{ account_id: string; name?: string; currency?: string; account_status?: number }>(config, 'me/adaccounts', { fields: 'account_id,name,currency,account_status' }, token, 200);
    for (const account of accounts) {
      await MetaAdAccount.updateOne({ accountId: account.account_id }, { $set: { name: account.name, currency: account.currency, accountStatus: account.account_status } }, { upsert: true });
    }
    adAccounts = accounts.length;
  } catch (error) {
    if (error instanceof MetaApiError && error.isAuthError) throw error;
    warnings.push('Ad accounts could not be read. Check the ads_read permission.');
  }
  return { pages: pages.length, adAccounts, warnings };
}

/**
 * Subscribes a Page to the webhook fields it needs: "leadgen" when it sends leads,
 * the messaging fields when its messages go to the inbox. Unchanged parts keep their setting.
 */
export async function updatePageSubscription(config: AppConfig, pageId: string, change: { leads?: boolean; inbox?: boolean } = {}): Promise<string[]> {
  const page = await MetaPage.findOne({ pageId }).lean();
  if (!page) throw new MetaApiError('This Page is not connected.', 404);
  const leads = change.leads ?? page.selected;
  const inbox = change.inbox ?? page.inbox ?? false;
  const fields = [...(leads ? ['leadgen'] : []), ...(inbox ? MESSAGING_FIELDS : [])];
  const { token } = await pageToken(config, pageId);
  // Posting the list replaces the Page's fields, so it always carries both parts.
  if (fields.length) await graph.post(config, `${pageId}/subscribed_apps`, { subscribed_fields: fields.join(',') }, token);
  else await graph.delete(config, `${pageId}/subscribed_apps`, {}, token);
  await MetaPage.updateOne({ pageId }, { selected: leads, inbox, subscribed: fields.length > 0, subscribedFields: fields, lastError: '' });
  return fields;
}

/** Turns a Page's lead webhook on or off. */
export async function setPageSubscription(config: AppConfig, pageId: string, on: boolean): Promise<void> {
  await updatePageSubscription(config, pageId, { leads: on });
}

type GraphForm = { id: string; name?: string; status?: string; leads_count?: number; created_time?: string };

/** Loads a Page's lead forms. New forms are selected by default. */
export async function refreshForms(config: AppConfig, pageId: string): Promise<number> {
  const { token } = await pageToken(config, pageId);
  const forms = await graphList<GraphForm>(config, `${pageId}/leadgen_forms`, { fields: 'id,name,status,leads_count,created_time' }, token, 300);
  for (const form of forms) {
    await MetaLeadForm.updateOne(
      { formId: form.id },
      {
        $set: { pageId, name: form.name, status: form.status, leadsCount: form.leads_count, ...(form.created_time ? { createdTime: new Date(form.created_time) } : {}) },
        $setOnInsert: { selected: true },
      },
      { upsert: true },
    );
  }
  return forms.length;
}

/** Imports leads Meta holds that the CRM does not have yet (e.g. sent while the webhook was down). */
export async function syncLeads(config: AppConfig, actorId?: string): Promise<{ created: number; duplicates: number; forms: number; errors: string[] }> {
  const totals = { created: 0, duplicates: 0, forms: 0, errors: [] as string[] };
  const pages = await MetaPage.find({ selected: true });
  for (const page of pages) {
    try {
      await refreshForms(config, page.pageId);
    } catch (error) {
      if (error instanceof MetaApiError && error.isAuthError) throw error;
      totals.errors.push(`${page.name ?? page.pageId}: ${(error as Error).message}`);
      continue;
    }
    const { token } = await pageToken(config, page.pageId);
    const forms = await MetaLeadForm.find({ pageId: page.pageId, selected: true });
    for (const form of forms) {
      totals.forms += 1;
      const startedAt = new Date();
      // Look back a little before the last sync so nothing on the boundary is missed.
      const since = form.lastSyncedAt ? Math.floor(form.lastSyncedAt.getTime() / 1000) - 3600 : undefined;
      const filtering = since ? JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: since }]) : undefined;
      let leads: GraphLead[];
      try {
        try {
          leads = await graphList<GraphLead>(config, `${form.formId}/leads`, { fields: leadFieldsParam(), filtering }, token, 1000);
        } catch (error) {
          if (!(error instanceof MetaApiError) || error.isAuthError) throw error;
          leads = await graphList<GraphLead>(config, `${form.formId}/leads`, { fields: basicLeadFieldsParam(), filtering }, token, 1000);
        }
      } catch (error) {
        if (error instanceof MetaApiError && error.isAuthError) throw error;
        totals.errors.push(`${form.name ?? form.formId}: ${(error as Error).message}`);
        continue;
      }
      for (const lead of leads) {
        const result = await importMetaLead({ ...lead, form_id: lead.form_id ?? form.formId }, { pageId: page.pageId, pageName: page.name ?? undefined, formName: form.name ?? undefined, pipeline: form.pipeline as 'STUDENT' | 'TOURIST' }, 'SYNC');
        if (result === 'created') totals.created += 1;
        else totals.duplicates += 1;
      }
      await MetaLeadForm.updateOne({ _id: form._id }, { lastSyncedAt: startedAt });
    }
  }
  const summary = `${totals.created} new lead${totals.created === 1 ? '' : 's'} from ${totals.forms} form${totals.forms === 1 ? '' : 's'}${totals.errors.length ? `, ${totals.errors.length} problem${totals.errors.length === 1 ? '' : 's'}` : ''}.`;
  await MetaConnection.updateOne({ key: 'default' }, { lastSyncAt: new Date(), lastSyncSummary: summary });
  await logIntegration(totals.errors.length ? 'WARN' : 'INFO', 'SYNC', `Lead sync finished: ${summary}`, { ...totals }, actorId);
  return totals;
}

type LeadgenValue = { leadgen_id?: string; page_id?: string; form_id?: string; created_time?: number };
export type WebhookPayload = { object?: string; entry?: { id?: string; changes?: { field?: string; value?: LeadgenValue }[] }[] };

/** Handles a "leadgen" webhook from Meta: fetches each new lead and saves it. */
export async function processLeadWebhook(config: AppConfig, payload: WebhookPayload): Promise<{ created: number; duplicates: number; skipped: number; failed: number }> {
  const totals = { created: 0, duplicates: 0, skipped: 0, failed: 0 };
  if (payload.object !== 'page') return totals;
  await MetaConnection.updateOne({ key: 'default' }, { lastWebhookAt: new Date() });
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== 'leadgen' || !change.value?.leadgen_id) continue;
      const { leadgen_id: leadId, form_id: formId } = change.value;
      const pageId = change.value.page_id ?? entry.id;
      try {
        const page = pageId ? await MetaPage.findOne({ pageId }) : null;
        if (!page?.selected) {
          totals.skipped += 1;
          await logIntegration('INFO', 'WEBHOOK_SKIPPED', `A lead arrived for a Page that is not selected (${pageId ?? 'unknown'}).`, { leadId, pageId });
          continue;
        }
        let form = formId ? await MetaLeadForm.findOne({ formId }) : null;
        if (form && !form.selected) {
          totals.skipped += 1;
          continue;
        }
        const { token } = await pageToken(config, page.pageId);
        if (formId && !form) {
          // A form created after the last sync: record it so it shows in settings.
          const details = await graph.get<GraphForm>(config, formId, { fields: 'id,name,status,leads_count,created_time' }, token).catch(() => ({ id: formId }) as GraphForm);
          form = await MetaLeadForm.findOneAndUpdate({ formId }, { $set: { pageId: page.pageId, name: details.name, status: details.status }, $setOnInsert: { selected: true } }, { upsert: true, new: true });
        }
        const lead = await fetchLead(config, leadId, token);
        const result = await importMetaLead({ ...lead, form_id: lead.form_id ?? formId }, { pageId: page.pageId, pageName: page.name ?? undefined, formName: form?.name ?? undefined, pipeline: (form?.pipeline as 'STUDENT' | 'TOURIST' | undefined) ?? undefined }, 'WEBHOOK');
        if (result === 'created') totals.created += 1;
        else totals.duplicates += 1;
      } catch (error) {
        totals.failed += 1;
        await recordConnectionError(error);
        await logIntegration('ERROR', 'WEBHOOK_FAILED', `Could not import lead ${leadId}: ${(error as Error).message}. "Sync now" will retry it.`, { leadId, pageId, formId });
      }
    }
  }
  if (totals.created) await logIntegration('INFO', 'WEBHOOK', `${totals.created} new lead${totals.created === 1 ? '' : 's'} received from Meta.`, { ...totals });
  return totals;
}

type AppSubscription = { object: string; callback_url?: string; active?: boolean; fields?: { name: string }[] };

/** Is the app's webhook registered with Meta, for which fields, and where does it point? */
export async function webhookStatus(config: AppConfig): Promise<{ registered: boolean; active: boolean; callbackUrl?: string | undefined; messenger: boolean; instagram: boolean; whatsapp: boolean }> {
  const result = await graph.get<{ data?: AppSubscription[] }>(config, `${config.META_APP_ID}/subscriptions`, {}, appToken(config));
  const page = (result.data ?? []).find((item) => item.object === 'page');
  const instagram = (result.data ?? []).find((item) => item.object === 'instagram');
  const whatsapp = (result.data ?? []).find((item) => item.object === 'whatsapp_business_account');
  const has = (subscription: AppSubscription | undefined, name: string) => Boolean(subscription?.active && subscription.fields?.some((field) => field.name === name));
  const hasLeadgen = Boolean(page?.fields?.some((field) => field.name === 'leadgen'));
  return { registered: hasLeadgen, active: Boolean(page?.active && hasLeadgen), callbackUrl: page?.callback_url, messenger: has(page, 'messages'), instagram: has(instagram, 'messages'), whatsapp: has(whatsapp, 'messages') };
}

/**
 * Registers the webhook URL with Meta for leads and Messenger, Instagram and WhatsApp messages.
 * Meta calls the URL right away to check the verify token. Returns warnings for parts Meta refused.
 */
export async function registerWebhook(config: AppConfig, callbackUrl: string): Promise<string[]> {
  const common = { callback_url: callbackUrl, verify_token: config.META_WEBHOOK_VERIFY_TOKEN, include_values: true };
  const warnings: string[] = [];
  try {
    await graph.post(config, `${config.META_APP_ID}/subscriptions`, { object: 'page', fields: ['leadgen', ...MESSAGING_FIELDS].join(','), ...common }, appToken(config));
  } catch (error) {
    // Apps without the Messenger product can still receive leads.
    if (!(error instanceof MetaApiError) || error.isAuthError) throw error;
    await graph.post(config, `${config.META_APP_ID}/subscriptions`, { object: 'page', fields: 'leadgen', ...common }, appToken(config));
    warnings.push(`Messenger messages: ${error.message} Add the Messenger product to the Meta app.`);
  }
  try {
    await graph.post(config, `${config.META_APP_ID}/subscriptions`, { object: 'instagram', fields: 'messages,messaging_postbacks', ...common }, appToken(config));
  } catch (error) {
    if (!(error instanceof MetaApiError) || error.isAuthError) throw error;
    warnings.push(`Instagram messages: ${error.message} Add Instagram messaging to the Meta app.`);
  }
  try {
    await graph.post(config, `${config.META_APP_ID}/subscriptions`, { object: 'whatsapp_business_account', fields: 'messages', ...common }, appToken(config));
  } catch (error) {
    if (!(error instanceof MetaApiError) || error.isAuthError) throw error;
    warnings.push(`WhatsApp messages: ${error.message} Add the WhatsApp product to the Meta app.`);
  }
  return warnings;
}
