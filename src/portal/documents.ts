import type { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { objectId } from '../lib/validation.js';
import {
  deletePrivateFile,
  findPrivateFile,
  isPrivateFileIn,
  privateDownloadUrl,
  privateUploadSignature,
} from '../lib/private-files.js';
import { StudentDocument } from '../models/application.js';
import { StudentWorkflow } from '../models/student-workflow.js';
import { User } from '../models/user.js';
import { notifyStudent } from './notify.js';

/* =====================================================================
   Student documents in the applicant portal.
   Students upload files against their checklist; staff open, verify or
   reject them. Verifying ticks the item in the student's file.
   ===================================================================== */

export const PORTAL_DOCUMENT_FOLDER = 'globelink/portal/documents';
const DOCUMENT_FORMATS = 'pdf,jpg,jpeg,png,doc,docx';
const DOCUMENT_EXTENSIONS = ['pdf', 'jpe?g', 'png', 'docx?'];
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
const MAX_PENDING_UPLOADS = 30;

/** Shown when staff have not set a checklist for the student yet. */
export const SUGGESTED_DOCUMENTS = [
  { name: 'Passport (valid for at least 18 months)', category: 'Identity' },
  { name: 'Academic certificates and transcripts', category: 'Academic' },
  { name: 'English test result (IELTS / PTE / Duolingo)', category: 'English' },
  { name: 'Passport-size photographs', category: 'Identity' },
  { name: 'Bank statement or solvency certificate', category: 'Financial' },
  { name: 'Sponsor documents', category: 'Financial' },
  { name: 'Statement of purpose', category: 'Application' },
  { name: 'CV / resume', category: 'Application' },
];

const MIME_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

type Upload = {
  _id: unknown;
  checklistItem?: string | null;
  originalName: string;
  status: string;
  reviewNote?: string | null;
  createdAt?: Date;
  sizeBytes?: number;
};
type ChecklistRow = { name: string; category?: string | null; required?: boolean | null; received?: boolean | null; receivedAt?: Date | null };

export type PortalDocumentStatus = 'VERIFIED' | 'IN_REVIEW' | 'REJECTED' | 'NEEDED';

/** Combines the staff checklist (or suggestions) with the student's uploads. */
export function buildDocumentChecklist(checklist: ChecklistRow[], uploads: Upload[]) {
  const rows = checklist.filter((item) => item.required || item.received);
  const usingSuggestions = rows.length === 0;
  const base = usingSuggestions
    ? SUGGESTED_DOCUMENTS.map((item) => ({ name: item.name, category: item.category, required: true, received: false, receivedAt: null }))
    : rows;
  const latestFor = (name: string) => uploads.find((upload) => (upload.checklistItem ?? '').toLowerCase() === name.toLowerCase());
  const toUpload = (upload: Upload | undefined) =>
    upload
      ? {
          id: String(upload._id),
          fileName: upload.originalName,
          status: upload.status,
          reviewNote: upload.reviewNote ?? '',
          uploadedAt: upload.createdAt ?? null,
          sizeBytes: upload.sizeBytes ?? 0,
        }
      : null;
  const statusOf = (received: boolean, upload: Upload | undefined): PortalDocumentStatus => {
    if (received || upload?.status === 'VERIFIED') return 'VERIFIED';
    if (upload?.status === 'UPLOADED' || upload?.status === 'UNDER_REVIEW') return 'IN_REVIEW';
    if (upload?.status === 'REJECTED') return 'REJECTED';
    return 'NEEDED';
  };
  const items = base.map((item) => {
    const upload = latestFor(item.name);
    return {
      name: item.name,
      category: item.category ?? '',
      required: Boolean(item.required),
      status: statusOf(Boolean(item.received), upload),
      receivedAt: item.receivedAt ?? null,
      upload: toUpload(upload),
    };
  });
  // Files uploaded under "Other" or for items that are not on the list.
  const known = new Set(base.map((item) => item.name.toLowerCase()));
  const extraNames = [...new Set(uploads.map((upload) => upload.checklistItem ?? 'Other document').filter((name) => !known.has(name.toLowerCase())))];
  for (const name of extraNames) {
    const upload = uploads.find((item) => (item.checklistItem ?? 'Other document') === name);
    items.push({ name, category: 'Other', required: false, status: statusOf(false, upload), receivedAt: null, upload: toUpload(upload) });
  }
  return { items, usingSuggestions };
}

async function studentIdForLogin(userId: string): Promise<Types.ObjectId> {
  const user = await User.findById(userId).select('studentId').lean();
  if (!user?.studentId) throw new AppError('Your student file is not linked yet. Your counsellor will link it, then you can upload documents.', 403);
  return user.studentId as Types.ObjectId;
}

/** Ticks (or adds) the checklist item in the student's file. */
async function markReceived(studentId: Types.ObjectId, name: string, staffId: string) {
  const workflow = await StudentWorkflow.findOne({ studentId });
  const receivedAt = new Date();
  if (!workflow) {
    await StudentWorkflow.create({ studentId, documentChecklist: [{ name, required: true, received: true, receivedAt }], updatedBy: staffId });
    return;
  }
  const item = workflow.documentChecklist.find((row) => row.name.toLowerCase() === name.toLowerCase());
  if (item) {
    item.received = true;
    item.receivedAt = receivedAt;
  } else {
    workflow.documentChecklist.push({ name, required: true, received: true, receivedAt });
  }
  workflow.updatedBy = new Types.ObjectId(staffId);
  await workflow.save();
}

export function registerPortalDocumentRoutes(router: Router, config: AppConfig): void {
  /* ---------- Student ---------- */

  router.post('/documents/upload-signature', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      await studentIdForLogin(request.auth!.userId);
      response.json(privateUploadSignature(config, PORTAL_DOCUMENT_FOLDER, DOCUMENT_FORMATS, DOCUMENT_MAX_BYTES));
    } catch (error) { next(error); }
  });

  const uploadSchema = z.object({
    checklistItem: z.string().trim().min(1).max(200),
    publicId: z.string().trim().min(1).max(300),
    originalName: z.string().trim().min(1).max(200),
  });

  router.post('/documents', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const studentId = await studentIdForLogin(request.auth!.userId);
      const input = uploadSchema.parse(request.body);
      if (!isPrivateFileIn(PORTAL_DOCUMENT_FOLDER, input.publicId, DOCUMENT_EXTENSIONS)) throw new AppError('Please upload the file again.', 400);
      if ((await StudentDocument.countDocuments({ studentId, status: 'UPLOADED' })) >= MAX_PENDING_UPLOADS) {
        throw new AppError('You have many documents waiting for review. Please wait for your counsellor to check them first.', 429);
      }
      const stored = await findPrivateFile(config, input.publicId);
      if (!stored) throw new AppError('We could not find your uploaded file. Please upload it again.', 400);
      if (stored.bytes > DOCUMENT_MAX_BYTES) {
        await deletePrivateFile(config, input.publicId);
        throw new AppError('Files must be 10 MB or smaller.', 400);
      }
      const extension = input.publicId.split('.').pop()?.toLowerCase() ?? '';
      const document = await StudentDocument.create({
        studentId,
        uploadedBy: request.auth!.userId,
        documentType: 'OTHER',
        originalName: input.originalName,
        storageKey: input.publicId,
        mimeType: MIME_TYPES[extension] ?? 'application/octet-stream',
        sizeBytes: Math.max(1, stored.bytes),
        status: 'UPLOADED',
        checklistItem: input.checklistItem,
        uploadedVia: 'PORTAL',
      });
      response.status(201).json({ id: String(document._id), status: document.status });
    } catch (error) { next(error); }
  });

  router.get('/documents/:id/link', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const studentId = await studentIdForLogin(request.auth!.userId);
      const document = await StudentDocument.findOne({ _id: objectId.parse(request.params['id']), studentId }).select('storageKey').lean();
      if (!document) throw new AppError('Document was not found.', 404);
      response.json({ url: privateDownloadUrl(config, document.storageKey) });
    } catch (error) { next(error); }
  });

  router.delete('/documents/:id', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const studentId = await studentIdForLogin(request.auth!.userId);
      const document = await StudentDocument.findOne({ _id: objectId.parse(request.params['id']), studentId, uploadedVia: 'PORTAL' });
      if (!document) throw new AppError('Document was not found.', 404);
      if (document.status === 'VERIFIED') throw new AppError('Verified documents cannot be removed. Contact your counsellor.', 409);
      await document.deleteOne();
      await deletePrivateFile(config, document.storageKey);
      response.status(204).end();
    } catch (error) { next(error); }
  });

  /* ---------- Staff ---------- */

  router.get('/staff/students/:id/documents', requirePermission('student.read'), async (request, response, next) => {
    try {
      const studentId = objectId.parse(request.params['id']);
      const documents = await StudentDocument.find({ studentId })
        .select('checklistItem originalName sizeBytes status reviewNote reviewedAt uploadedVia createdAt')
        .populate('reviewedBy', 'firstName lastName')
        .sort({ createdAt: -1 })
        .lean();
      response.json({ data: documents });
    } catch (error) { next(error); }
  });

  router.get('/staff/documents/:id/link', requirePermission('student.read'), async (request, response, next) => {
    try {
      const document = await StudentDocument.findById(objectId.parse(request.params['id'])).select('storageKey uploadedVia').lean();
      if (!document) throw new AppError('Document was not found.', 404);
      if (document.uploadedVia !== 'PORTAL') throw new AppError('This document was not uploaded through the portal.', 400);
      response.json({ url: privateDownloadUrl(config, document.storageKey) });
    } catch (error) { next(error); }
  });

  const reviewSchema = z.object({
    status: z.enum(['VERIFIED', 'REJECTED']),
    reviewNote: z.string().trim().max(500).optional().default(''),
  });

  router.patch('/staff/documents/:id', requirePermission('student.update'), async (request, response, next) => {
    try {
      const input = reviewSchema.parse(request.body);
      if (input.status === 'REJECTED' && !input.reviewNote) throw new AppError('Add a short note so the student knows what to fix.', 400);
      const document = await StudentDocument.findById(objectId.parse(request.params['id']));
      if (!document) throw new AppError('Document was not found.', 404);
      document.status = input.status;
      document.reviewNote = input.reviewNote || null;
      document.reviewedBy = new Types.ObjectId(request.auth!.userId);
      document.reviewedAt = new Date();
      await document.save();
      const item = document.checklistItem || 'Your document';
      if (input.status === 'VERIFIED') {
        if (document.checklistItem) await markReceived(document.studentId as Types.ObjectId, document.checklistItem, request.auth!.userId);
        await notifyStudent(document.studentId as Types.ObjectId, 'DOCUMENT_UPDATE', 'Document verified', `${item} has been checked and verified.`);
      } else {
        await notifyStudent(document.studentId as Types.ObjectId, 'DOCUMENT_UPDATE', 'Please upload again', `${item}: ${input.reviewNote}`);
      }
      response.json(document);
    } catch (error) { next(error); }
  });
}

/** Number of portal uploads waiting for review, per student. */
export async function pendingUploadCounts(studentIds: Types.ObjectId[]): Promise<Map<string, number>> {
  const rows = await StudentDocument.aggregate<{ _id: Types.ObjectId; count: number }>([
    { $match: { studentId: { $in: studentIds }, status: 'UPLOADED', uploadedVia: 'PORTAL' } },
    { $group: { _id: '$studentId', count: { $sum: 1 } } },
  ]);
  return new Map(rows.map((row) => [String(row._id), row.count]));
}

