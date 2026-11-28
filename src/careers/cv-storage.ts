import type { AppConfig } from '../config/env.js';
import {
  deletePrivateFile,
  findPrivateFile,
  isPrivateFileIn,
  privateDownloadUrl,
  privateUploadSignature,
  signParameters,
} from '../lib/private-files.js';

/* =====================================================================
   Private CV storage for job applications (see lib/private-files.ts).
   ===================================================================== */

export const CV_FOLDER = 'globelink/careers/cv';
export const CV_FORMATS = 'pdf,doc,docx';
export const CV_MAX_BYTES = 5 * 1024 * 1024;

type CloudinaryConfig = Pick<AppConfig, 'CLOUDINARY_CLOUD_NAME' | 'CLOUDINARY_API_KEY' | 'CLOUDINARY_API_SECRET'>;

export { signParameters };

/** Signature for one private CV upload. */
export function cvUploadSignature(config: CloudinaryConfig) {
  return privateUploadSignature(config, CV_FOLDER, CV_FORMATS, CV_MAX_BYTES);
}

/** True when the public ID points inside the CV folder (blocks references to other files). */
export function isCvPublicId(publicId: string): boolean {
  return isPrivateFileIn(CV_FOLDER, publicId, ['pdf', 'docx?']);
}

export const findCv = findPrivateFile;
export const cvDownloadUrl = privateDownloadUrl;
export const deleteCv = deletePrivateFile;
