import { createHash } from 'node:crypto';
import type { AppConfig } from '../config/env.js';
import { AppError } from '../middleware/error-handler.js';

/* =====================================================================
   Private files in Cloudinary (CVs, student documents).
   Browsers upload straight to Cloudinary with a short-lived signature
   (type=private, raw files), so files never pass through the API and
   are not publicly listed. Staff (or the owner) open a file through a
   signed download link that expires after a few minutes.
   ===================================================================== */

type CloudinaryConfig = Pick<AppConfig, 'CLOUDINARY_CLOUD_NAME' | 'CLOUDINARY_API_KEY' | 'CLOUDINARY_API_SECRET'>;
const DOWNLOAD_LINK_SECONDS = 5 * 60;

function requireCloudinary(config: CloudinaryConfig) {
  if (!config.CLOUDINARY_CLOUD_NAME || !config.CLOUDINARY_API_KEY || !config.CLOUDINARY_API_SECRET) {
    throw new AppError('File storage is not configured. Please try again later.', 503);
  }
  return { cloud: config.CLOUDINARY_CLOUD_NAME, key: config.CLOUDINARY_API_KEY, secret: config.CLOUDINARY_API_SECRET };
}

export function signParameters(parameters: Record<string, string>, secret: string): string {
  const payload = Object.keys(parameters)
    .sort()
    .map((key) => `${key}=${parameters[key]}`)
    .join('&');
  return createHash('sha1').update(`${payload}${secret}`).digest('hex');
}

const now = () => Math.floor(Date.now() / 1000).toString();

/** Signature for one private upload into `folder`. */
export function privateUploadSignature(config: CloudinaryConfig, folder: string, allowedFormats: string, maxBytes: number) {
  const { cloud, key, secret } = requireCloudinary(config);
  const parameters = { allowed_formats: allowedFormats, folder, timestamp: now(), type: 'private' };
  return {
    cloudName: cloud,
    apiKey: key,
    uploadUrl: `https://api.cloudinary.com/v1_1/${cloud}/raw/upload`,
    folder,
    timestamp: parameters.timestamp,
    type: parameters.type,
    allowedFormats,
    maxBytes,
    signature: signParameters(parameters, secret),
  };
}

/** True when the public ID sits inside `folder` and has one of the allowed extensions. */
export function isPrivateFileIn(folder: string, publicId: string, extensions: string[]): boolean {
  const pattern = new RegExp(`\\.(${extensions.join('|')})$`, 'i');
  return publicId.startsWith(`${folder}/`) && pattern.test(publicId) && !publicId.includes('..');
}

/** Confirms an uploaded private file exists and returns its size, or null. */
export async function findPrivateFile(config: CloudinaryConfig, publicId: string): Promise<{ bytes: number } | null> {
  const { cloud, key, secret } = requireCloudinary(config);
  const auth = Buffer.from(`${key}:${secret}`).toString('base64');
  const response = await fetch(
    `https://api.cloudinary.com/v1_1/${cloud}/resources/raw/private/${encodeURIComponent(publicId).replaceAll('%2F', '/')}`,
    { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(10_000) },
  );
  if (response.status === 404) return null;
  if (!response.ok) throw new AppError('Could not confirm the uploaded file. Please try again.', 502);
  const data = (await response.json()) as { bytes?: number };
  return { bytes: data.bytes ?? 0 };
}

/** Short-lived download link. */
export function privateDownloadUrl(config: CloudinaryConfig, publicId: string): string {
  const { cloud, key, secret } = requireCloudinary(config);
  const parameters = {
    attachment: 'true',
    expires_at: String(Math.floor(Date.now() / 1000) + DOWNLOAD_LINK_SECONDS),
    public_id: publicId,
    timestamp: now(),
    type: 'private',
  };
  const query = new URLSearchParams({ ...parameters, api_key: key, signature: signParameters(parameters, secret) });
  return `https://api.cloudinary.com/v1_1/${cloud}/raw/download?${query}`;
}

/** Deletes a private file. Failures are logged, not thrown. */
export async function deletePrivateFile(config: CloudinaryConfig, publicId: string): Promise<void> {
  try {
    const { cloud, key, secret } = requireCloudinary(config);
    const parameters = { public_id: publicId, timestamp: now(), type: 'private' };
    const body = new FormData();
    for (const [name, value] of Object.entries(parameters)) body.append(name, value);
    body.append('api_key', key);
    body.append('signature', signParameters(parameters, secret));
    await fetch(`https://api.cloudinary.com/v1_1/${cloud}/raw/destroy`, { method: 'POST', body, signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    console.error('Could not delete private file from storage', error);
  }
}
