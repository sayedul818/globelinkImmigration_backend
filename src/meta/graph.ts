import type { AppConfig } from '../config/env.js';
import { appSecretProof } from './crypto.js';

/* =====================================================================
   Minimal Meta Graph API client (server side only).
   Tokens are sent in the query string as Meta expects, but they are
   never written to logs or error messages.
   ===================================================================== */

export class MetaApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
    readonly subcode?: number,
  ) {
    super(message);
    this.name = 'MetaApiError';
  }

  /** The token expired or was revoked: someone must reconnect. */
  get isAuthError(): boolean {
    return this.code === 190 || this.code === 102;
  }
}

type Params = Record<string, string | number | boolean | undefined>;

export function graphBase(config: AppConfig): string {
  return `https://graph.facebook.com/${config.META_GRAPH_VERSION}`;
}

async function request<T>(config: AppConfig, method: 'GET' | 'POST' | 'DELETE', path: string, params: Params, token?: string, json?: unknown): Promise<T> {
  const url = path.startsWith('https://') ? new URL(path) : new URL(`${graphBase(config)}/${path.replace(/^\//, '')}`);
  if (url.hostname !== 'graph.facebook.com') throw new MetaApiError('Unexpected Meta API address.', 500);
  const body = new URLSearchParams();
  // JSON requests carry the token in the address; form requests carry it in the body.
  const target = method === 'GET' || json !== undefined ? url.searchParams : body;
  for (const [name, value] of Object.entries(params)) if (value !== undefined) target.set(name, String(value));
  if (token) {
    // Paging links already carry a token; replace it so the proof always matches.
    url.searchParams.delete('access_token');
    url.searchParams.delete('appsecret_proof');
    target.set('access_token', token);
    // App tokens ("id|secret") don't take a proof.
    if (config.META_APP_SECRET && !token.includes('|')) target.set('appsecret_proof', appSecretProof(config.META_APP_SECRET, token));
  }
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: method === 'GET' ? {} : { 'Content-Type': json === undefined ? 'application/x-www-form-urlencoded' : 'application/json' },
      ...(method === 'GET' ? {} : { body: json === undefined ? body : JSON.stringify(json) }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new MetaApiError('Could not reach Meta. Please try again in a moment.', 502);
  }
  const data = (await response.json().catch(() => null)) as { error?: { message?: string; code?: number; error_subcode?: number } } | null;
  if (!response.ok || data?.error) {
    const error = data?.error;
    throw new MetaApiError(error?.message ?? `Meta returned an error (${response.status}).`, response.status, error?.code, error?.error_subcode);
  }
  return data as T;
}

export const graph = {
  get: <T>(config: AppConfig, path: string, params: Params, token?: string) => request<T>(config, 'GET', path, params, token),
  post: <T>(config: AppConfig, path: string, params: Params, token?: string) => request<T>(config, 'POST', path, params, token),
  delete: <T>(config: AppConfig, path: string, params: Params, token?: string) => request<T>(config, 'DELETE', path, params, token),
  /** POST with a JSON body (the WhatsApp Cloud API expects JSON). */
  postJson: <T>(config: AppConfig, path: string, body: unknown, token: string) => request<T>(config, 'POST', path, {}, token, body),
};

/** Largest WhatsApp file the inbox passes on (WhatsApp's own limit for documents is 100 MB). */
export const MAX_MEDIA_BYTES = 25 * 1024 * 1024;

/**
 * Downloads a WhatsApp media file. Meta returns a short-lived address on its CDN that
 * only works with the same token; the file itself stays available for about 30 days.
 */
export async function downloadMedia(config: AppConfig, mediaId: string, token: string): Promise<{ data: Buffer; mimeType: string }> {
  const info = await graph.get<{ url?: string; mime_type?: string; file_size?: number }>(config, mediaId, {}, token);
  if (!info.url) throw new MetaApiError('WhatsApp did not return the file.', 404);
  if (info.file_size && info.file_size > MAX_MEDIA_BYTES) throw new MetaApiError('This file is too large to open here. Open it in WhatsApp.', 413);
  const url = new URL(info.url);
  // Only Meta's own file servers get the token.
  if (url.protocol !== 'https:' || !/(^|\.)(fbsbx\.com|whatsapp\.net|facebook\.com|fbcdn\.net)$/.test(url.hostname)) {
    throw new MetaApiError('Unexpected WhatsApp file address.', 502);
  }
  let response: Response;
  try {
    response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new MetaApiError('Could not reach WhatsApp. Please try again in a moment.', 502);
  }
  if (!response.ok) throw new MetaApiError(response.status === 404 ? 'This file is no longer available from WhatsApp.' : `WhatsApp returned an error (${response.status}).`, response.status === 404 ? 404 : 502);
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length > MAX_MEDIA_BYTES) throw new MetaApiError('This file is too large to open here. Open it in WhatsApp.', 413);
  return { data, mimeType: info.mime_type ?? response.headers.get('content-type') ?? 'application/octet-stream' };
}

/** Reads every page of a Graph list (follows paging.next), up to a limit. */
export async function graphList<T>(config: AppConfig, path: string, params: Params, token: string, max = 500): Promise<T[]> {
  const items: T[] = [];
  let page = await graph.get<{ data?: T[]; paging?: { next?: string } }>(config, path, { limit: 100, ...params }, token);
  for (;;) {
    items.push(...(page.data ?? []));
    const next = page.paging?.next;
    if (!next || items.length >= max) break;
    page = await graph.get(config, next, {}, token);
  }
  return items.slice(0, max);
}

export function appToken(config: AppConfig): string {
  return `${config.META_APP_ID}|${config.META_APP_SECRET}`;
}
