import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AppConfig } from '../config/env.js';

/* =====================================================================
   Token encryption (AES-256-GCM) and webhook signature checks.
   ===================================================================== */

const VERSION = 'v1';

function key(config: AppConfig): Buffer {
  const secret = config.META_TOKEN_ENCRYPTION_KEY || config.JWT_REFRESH_SECRET;
  return createHash('sha256').update(`globelink-meta-token:${secret}`).digest();
}

/** Encrypts a token for storage. Output: v1.<iv>.<tag>.<ciphertext> (base64url). */
export function encryptToken(config: AppConfig, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(config), iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64url'), tag.toString('base64url'), encrypted.toString('base64url')].join('.');
}

/** Decrypts a stored token. Throws when the key changed or the value was tampered with. */
export function decryptToken(config: AppConfig, stored: string): string {
  const [version, iv, tag, data] = stored.split('.');
  if (version !== VERSION || !iv || !tag || !data) throw new Error('Stored token has an unknown format.');
  const decipher = createDecipheriv('aes-256-gcm', key(config), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}

/** Checks Meta's X-Hub-Signature-256 header against the raw request body. */
export function verifyWebhookSignature(appSecret: string, rawBody: Buffer, header: string | undefined): boolean {
  if (!appSecret || !header?.startsWith('sha256=')) return false;
  const expected = Buffer.from(createHmac('sha256', appSecret).update(rawBody).digest('hex'), 'utf8');
  const received = Buffer.from(header.slice('sha256='.length), 'utf8');
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/** appsecret_proof: proves API calls come from the app's own server. */
export function appSecretProof(appSecret: string, accessToken: string): string {
  return createHmac('sha256', appSecret).update(accessToken).digest('hex');
}

/** Compares two strings without leaking timing. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}
