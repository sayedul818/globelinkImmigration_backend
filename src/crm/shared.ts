import type { Request } from 'express';
import { Types } from 'mongoose';
import { AppError } from '../middleware/error-handler.js';
import { CrmActivity, Lead, META_LEAD_SOURCE, SOCIAL_SOURCES, type LeadStatus } from '../models/crm.js';

/** Source label for leads created by the public "Book a consultation" form. */
export const WEBSITE_CONSULTATION_SOURCE = 'Website consultation';

/** These roles work only on leads assigned to them (or that they created). */
export const OWN_LEADS_ONLY = ['EDUCATION_COUNSELLOR', 'SENIOR_EDUCATION_COUNSELLOR', 'MARKETING_INTERN'];

export const STATUS_LABELS: Record<LeadStatus, string> = {
  NEW: 'New',
  CONTACTED: 'Contacted',
  QUALIFIED: 'Interested',
  PROFILE_ASSESSMENT: 'Profile assessment',
  UNIVERSITY_SELECTED: 'University selected',
  APPLICATION_PROCESSING: 'Application processing',
  DOCUMENTS_COLLECTION: 'Documents collection',
  VISA_PROCESSING: 'Visa processing',
  CONVERTED: 'Converted',
  LOST: 'Lost',
};

export const objectIdPattern = /^[a-f\d]{24}$/i;

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function activity(leadId: unknown, actorId: string | undefined, action: string, details?: unknown) {
  await CrmActivity.create({ leadId, actorId, action, details });
}

export function isOwnLeadsOnly(request: Request): boolean {
  return OWN_LEADS_ONLY.includes(request.auth!.role);
}

/** Query filter limiting counsellors to their own leads (empty for everyone else). */
export function ownFilter(request: Request): Record<string, unknown> {
  if (!isOwnLeadsOnly(request)) return {};
  return { $or: [{ assignedTo: request.auth!.userId }, { createdBy: request.auth!.userId }] };
}

/** The same as ownFilter, with real ObjectIds for aggregation pipelines. */
export function ownMatch(request: Request): Record<string, unknown> {
  if (!isOwnLeadsOnly(request)) return {};
  const me = new Types.ObjectId(request.auth!.userId);
  return { $or: [{ assignedTo: me }, { createdBy: me }] };
}

/** Loads a lead the current person may work on, or fails with 404. */
export async function findOwnLead(request: Request) {
  const id = String(request.params['id']);
  if (!Types.ObjectId.isValid(id)) throw new AppError('Lead was not found.', 404);
  const lead = await Lead.findOne({ _id: id, ...ownFilter(request) });
  if (!lead) throw new AppError('Lead was not found.', 404);
  return lead;
}

/** Every word must match one of the fields, so "Nadia Islam" finds first name + last name. */
export function wordSearch(text: string, fields: string[]): Record<string, unknown> {
  const words = text.trim().split(/\s+/).filter(Boolean).slice(0, 6);
  return { $and: words.map((word) => ({ $or: fields.map((field) => ({ [field]: new RegExp(escapeRegex(word), 'i') })) })) };
}

export function startOfDay(offsetDays = 0): Date {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + offsetDays);
  return date;
}

export type SourceGroup = 'website' | 'meta' | 'social' | 'manual';

export function sourceFilter(source: SourceGroup): Record<string, unknown> {
  if (source === 'website') return { source: WEBSITE_CONSULTATION_SOURCE };
  if (source === 'meta') return { source: META_LEAD_SOURCE };
  if (source === 'social') return { source: { $in: SOCIAL_SOURCES } };
  return { source: { $nin: [WEBSITE_CONSULTATION_SOURCE, META_LEAD_SOURCE, ...SOCIAL_SOURCES] } };
}
