import type { AppConfig } from '../config/env.js';
import { CrmActivity, Lead, META_LEAD_SOURCE, type LeadPipeline } from '../models/crm.js';
import { IntegrationLog, MetaConnection, MetaLeadForm } from '../models/meta.js';
import { User } from '../models/user.js';
import { graph, MetaApiError } from './graph.js';

/* =====================================================================
   Turning a Meta lead-form submission into a CRM lead.
   ===================================================================== */

export type GraphLead = {
  id: string;
  created_time?: string;
  field_data?: { name: string; values?: string[] }[];
  ad_id?: string;
  ad_name?: string;
  adset_id?: string;
  adset_name?: string;
  campaign_id?: string;
  campaign_name?: string;
  form_id?: string | undefined;
  platform?: string;
  is_organic?: boolean;
};

const FULL_FIELDS = 'id,created_time,field_data,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,platform,is_organic';
const BASIC_FIELDS = 'id,created_time,field_data,ad_id,adset_id,campaign_id,form_id,platform,is_organic';

/** Fetches one lead. Ad and campaign names need ads permissions, so it falls back without them. */
export async function fetchLead(config: AppConfig, leadId: string, pageToken: string): Promise<GraphLead> {
  try {
    return await graph.get<GraphLead>(config, leadId, { fields: FULL_FIELDS }, pageToken);
  } catch (error) {
    if (error instanceof MetaApiError && !error.isAuthError) return graph.get<GraphLead>(config, leadId, { fields: BASIC_FIELDS }, pageToken);
    throw error;
  }
}

export function leadFieldsParam(): string {
  return FULL_FIELDS;
}

export function basicLeadFieldsParam(): string {
  return BASIC_FIELDS;
}

/** "which_country_are_you_interested_in?" → "Which country are you interested in?" */
export function humanize(name: string): string {
  const text = name.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

type Mapped = {
  firstName: string;
  lastName: string;
  email?: string;
  phone?: string;
  interestedService?: string;
  budget?: string;
  inquiry: { destination?: string; studyLevel?: string; currentEducation?: string; intake?: string; message?: string };
  answers: { name: string; label: string; value: string }[];
};

/** Maps Meta's standard fields and the usual custom questions onto lead fields. */
export function mapLeadFields(fieldData: GraphLead['field_data'] = []): Mapped {
  const answers = fieldData
    .map((field) => ({ name: field.name, label: humanize(field.name), value: (field.values ?? []).join(', ').trim() }))
    .filter((field) => field.value);
  const result: Mapped = { firstName: '', lastName: '', inquiry: {}, answers };
  let fullName = '';
  const extra: string[] = [];
  for (const { name, value } of answers) {
    const key = name.toLowerCase();
    if (key === 'full_name' || key === 'name') fullName = value;
    else if (key === 'first_name') result.firstName = value;
    else if (key === 'last_name') result.lastName = value;
    else if (key === 'email' || key.includes('email')) result.email ??= value.toLowerCase().slice(0, 200);
    else if (key === 'phone_number' || key.includes('phone') || key.includes('mobile') || key.includes('whatsapp')) result.phone ??= value.slice(0, 40);
    else if (/country|destination/.test(key)) result.inquiry.destination ??= value;
    else if (/service|visa_type|visa type|interested_in/.test(key)) result.interestedService ??= value;
    else if (/education|qualification|degree|academic|last_exam|ssc|hsc/.test(key)) result.inquiry.currentEducation ??= value;
    else if (/budget/.test(key)) result.budget ??= value;
    else if (/intake|session|semester/.test(key)) result.inquiry.intake ??= value;
    else if (/level|program|course|subject/.test(key)) result.inquiry.studyLevel ??= value;
    else if (!['city', 'state', 'zip_code', 'post_code', 'street_address', 'gender', 'date_of_birth'].includes(key)) extra.push(`${humanize(name)}: ${value}`);
  }
  if (!result.firstName && fullName) {
    const parts = fullName.split(/\s+/);
    result.firstName = parts.shift() ?? '';
    result.lastName = result.lastName || parts.join(' ');
  }
  if (!result.firstName) result.firstName = 'Meta lead';
  if (extra.length) result.inquiry.message = extra.join('\n').slice(0, 2000);
  return result;
}

export function guessPipeline(...texts: (string | undefined)[]): LeadPipeline {
  return texts.some((text) => text && /touris|tour\b|visit visa|visit|travel/i.test(text)) ? 'TOURIST' : 'STUDENT';
}

/** Picks the next counsellor in the round-robin, if auto-assignment is on. */
export async function nextAssignee(): Promise<string | undefined> {
  const connection = await MetaConnection.findOneAndUpdate({ key: 'default', autoAssign: true, 'assignees.0': { $exists: true } }, { $inc: { assignCursor: 1 } }, { new: false });
  if (!connection?.assignees.length) return undefined;
  const ids = connection.assignees.map(String);
  // Skip people who were deactivated since they were added.
  const active = new Set((await User.find({ _id: { $in: ids }, isActive: true }).select('_id').lean()).map((user) => String(user._id)));
  for (let step = 0; step < ids.length; step += 1) {
    const id = ids[(connection.assignCursor + step) % ids.length]!;
    if (active.has(id)) return id;
  }
  return undefined;
}

export type ImportResult = 'created' | 'duplicate';

/** Saves a Meta lead to the CRM. Meta's lead ID is unique, so repeats are ignored. */
export async function importMetaLead(
  graphLead: GraphLead,
  context: { pageId?: string | undefined; pageName?: string | undefined; formName?: string | undefined; pipeline?: LeadPipeline | undefined },
  via: 'WEBHOOK' | 'SYNC',
): Promise<ImportResult> {
  if (await Lead.exists({ 'meta.leadId': graphLead.id })) return 'duplicate';
  const mapped = mapLeadFields(graphLead.field_data);
  const pipeline = context.pipeline ?? guessPipeline(mapped.interestedService, context.formName, graphLead.campaign_name);
  const createdTime = graphLead.created_time ? new Date(graphLead.created_time) : undefined;
  try {
    const lead = await Lead.create({
      firstName: mapped.firstName,
      lastName: mapped.lastName,
      email: mapped.email,
      phone: mapped.phone,
      source: META_LEAD_SOURCE,
      pipeline,
      status: 'NEW',
      interestedService: mapped.interestedService,
      budget: mapped.budget,
      inquiry: mapped.inquiry,
      notes: mapped.inquiry.message,
      meta: {
        leadId: graphLead.id,
        formId: graphLead.form_id,
        formName: context.formName,
        pageId: context.pageId,
        pageName: context.pageName,
        adId: graphLead.ad_id,
        adName: graphLead.ad_name,
        adsetId: graphLead.adset_id,
        adsetName: graphLead.adset_name,
        campaignId: graphLead.campaign_id,
        campaignName: graphLead.campaign_name,
        platform: graphLead.platform,
        isOrganic: graphLead.is_organic,
        createdTime: createdTime && !Number.isNaN(createdTime.getTime()) ? createdTime : undefined,
        answers: mapped.answers,
      },
      ...(createdTime && !Number.isNaN(createdTime.getTime()) ? { createdAt: createdTime } : {}),
    });
    await CrmActivity.create({ leadId: lead._id, action: 'META_LEAD_IMPORTED', details: { via, form: context.formName, campaign: graphLead.campaign_name } });
    // Assigned only once the lead is saved, so duplicate deliveries don't use up a turn.
    const assignedTo = await nextAssignee();
    if (assignedTo) {
      await Lead.updateOne({ _id: lead._id }, { assignedTo });
      await CrmActivity.create({ leadId: lead._id, action: 'LEAD_ASSIGNED', details: { to: assignedTo, automatic: true } });
    }
    if (graphLead.form_id) await MetaLeadForm.updateOne({ formId: graphLead.form_id }, { $inc: { importedCount: 1 } });
    return 'created';
  } catch (error) {
    // Another request imported the same lead a moment earlier.
    if ((error as { code?: number }).code === 11000) return 'duplicate';
    throw error;
  }
}

export async function logIntegration(level: 'INFO' | 'WARN' | 'ERROR', action: string, message: string, details?: Record<string, unknown>, actorId?: string): Promise<void> {
  try {
    await IntegrationLog.create({ provider: 'META', level, action, message: message.slice(0, 1000), details, actorId });
  } catch (error) {
    console.error('Could not write the integration log', error);
  }
}
