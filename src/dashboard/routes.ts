import { Router, type Request, type RequestHandler, type Response } from 'express';
import { Types } from 'mongoose';
import type { AppConfig } from '../config/env.js';
import { requireAuth } from '../auth/middleware.js';
import { Lead, Consultation } from '../models/crm.js';
import { Student } from '../models/education.js';
import { Application } from '../models/application.js';
import { VisaCase } from '../models/visa.js';
import { Invoice, Payment, Expense } from '../models/finance.js';
import { SupportTicket } from '../models/communication.js';
import { User } from '../models/user.js';
import { JobApplication, JobPost } from '../models/careers.js';
import { Certificate } from '../models/certificate.js';
import { HrLetter } from '../models/hr-letter.js';
import { IdCard } from '../models/id-card.js';

/* =====================================================================
   Workspace dashboard (/api/v1/dashboard/overview)
   One request returns the sections for the departments a person works
   in: Executive Management and the super admin get every department;
   everyone else gets their own. Counsellors and marketing interns see
   numbers for their own records only.
   ===================================================================== */

const wrap = (handler: (request: Request, response: Response) => Promise<void>): RequestHandler =>
  (request, response, next) => { handler(request, response).catch(next); };

export const DEPARTMENT_ROLES: Record<string, string[]> = {
  marketing: ['MARKETING_MANAGER', 'MARKETING_EXECUTIVE', 'MARKETING_INTERN'],
  hr: ['HR_MANAGER', 'HR_EXECUTIVE', 'HR_INTERN'],
  counselling: ['EDUCATION_MANAGER', 'SENIOR_EDUCATION_COUNSELLOR', 'EDUCATION_COUNSELLOR', 'VISA_OFFICER'],
  creative: ['CREATIVE_HEAD', 'CREATIVE_STAFF'],
  finance: ['FINANCE_HEAD', 'ACCOUNTANT', 'FINANCE_INTERN'],
  ielts: ['IELTS_HEAD', 'IELTS_INSTRUCTOR'],
};
const EXECUTIVE = ['SUPER_ADMIN', 'CEO', 'MANAGING_DIRECTOR'];

/** The dashboard sections a role sees. */
export function dashboardSections(role: string): string[] {
  if (EXECUTIVE.includes(role)) return Object.keys(DEPARTMENT_ROLES);
  return Object.entries(DEPARTMENT_ROLES).filter(([, roles]) => roles.includes(role)).map(([section]) => section);
}

const DAY = 86_400_000;
const startOfMonth = (offset = 0) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
};
const monthKey = (date: Date) => `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;

/** Last `count` months as { key: '2026-07', label: 'Jul' } (oldest first). */
function lastMonths(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const date = startOfMonth(index - count + 1);
    return { key: monthKey(date), label: date.toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }), start: date };
  });
}

/** Last `count` weeks (Monday-based) as { start, label } (oldest first). */
function lastWeeks(count: number) {
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY;
  return Array.from({ length: count }, (_, index) => {
    const start = new Date(monday - (count - 1 - index) * 7 * DAY);
    return { start, label: start.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }) };
  });
}

function bucketWeeks(dates: Date[], weeks: ReturnType<typeof lastWeeks>) {
  return weeks.map((week, index) => {
    const end = weeks[index + 1]?.start.getTime() ?? Number.POSITIVE_INFINITY;
    return { label: week.label, value: dates.filter((date) => date.getTime() >= week.start.getTime() && date.getTime() < end).length };
  });
}

function bucketMonths<T>(items: T[], date: (item: T) => Date | undefined, value: (item: T) => number, months: ReturnType<typeof lastMonths>) {
  const totals = new Map(months.map((month) => [month.key, 0]));
  for (const item of items) {
    const when = date(item);
    if (!when) continue;
    const key = monthKey(when);
    if (totals.has(key)) totals.set(key, (totals.get(key) ?? 0) + value(item));
  }
  return months.map((month) => ({ label: month.label, value: totals.get(month.key) ?? 0 }));
}

const countBy = async (model: { aggregate: (pipeline: object[]) => Promise<{ _id: string | null; count: number }[]> }, match: object, field: string) =>
  Object.fromEntries(
    (await model.aggregate([{ $match: match }, { $group: { _id: `$${field}`, count: { $sum: 1 } } }])).map((row) => [row._id ?? 'NONE', row.count]),
  ) as Record<string, number>;

/* ---------------- Sections ---------------- */

async function marketingSection(role: string, userId: string) {
  const own = role === 'MARKETING_INTERN' ? { $or: [{ assignedTo: new Types.ObjectId(userId) }, { createdBy: new Types.ObjectId(userId) }] } : {};
  const weeks = lastWeeks(12);
  const [total, thisMonth, lastMonth, byStatus, bySource, recent, consultations] = await Promise.all([
    Lead.countDocuments(own),
    Lead.countDocuments({ ...own, createdAt: { $gte: startOfMonth() } }),
    Lead.countDocuments({ ...own, createdAt: { $gte: startOfMonth(-1), $lt: startOfMonth() } }),
    countBy(Lead as never, own, 'status'),
    Lead.aggregate<{ _id: string; count: number }>([{ $match: own }, { $group: { _id: '$source', count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 6 }]),
    Lead.find({ ...own, createdAt: { $gte: weeks[0]!.start } }).select('createdAt').lean(),
    Consultation.countDocuments({ status: 'SCHEDULED' }),
  ]);
  const converted = byStatus['CONVERTED'] ?? 0;
  return {
    scope: role === 'MARKETING_INTERN' ? 'own' : 'all',
    total,
    thisMonth,
    lastMonth,
    converted,
    conversionRate: total ? Math.round((converted / total) * 1000) / 10 : 0,
    byStatus,
    bySource: bySource.map((row) => ({ label: row._id || 'Unknown', value: row.count })),
    weekly: bucketWeeks(recent.map((lead) => lead.createdAt as Date), weeks),
    scheduledConsultations: consultations,
  };
}

async function counsellingSection(role: string, userId: string) {
  const ownStudents = ['EDUCATION_COUNSELLOR', 'SENIOR_EDUCATION_COUNSELLOR'].includes(role);
  const studentFilter = ownStudents ? { counsellorId: new Types.ObjectId(userId) } : {};
  const studentIds = ownStudents ? (await Student.find(studentFilter).select('_id').lean()).map((student) => student._id) : null;
  const byStudent = studentIds ? { studentId: { $in: studentIds } } : {};
  const months = lastMonths(6);
  const visaOnly = role === 'VISA_OFFICER';
  const [students, newThisMonth, byStage, applicationsByStatus, visaByStatus, recentStudents, openTickets] = await Promise.all([
    visaOnly ? 0 : Student.countDocuments(studentFilter),
    visaOnly ? 0 : Student.countDocuments({ ...studentFilter, createdAt: { $gte: startOfMonth() } }),
    visaOnly ? {} : countBy(Student as never, studentFilter, 'journey.stage'),
    visaOnly ? {} : countBy(Application as never, byStudent, 'status'),
    countBy(VisaCase as never, byStudent, 'status'),
    visaOnly ? [] : Student.find({ ...studentFilter, createdAt: { $gte: months[0]!.start } }).select('createdAt').lean(),
    visaOnly ? 0 : SupportTicket.countDocuments({ status: { $in: ['OPEN', 'IN_PROGRESS'] }, ...(ownStudents ? { assignedTo: new Types.ObjectId(userId) } : {}) }),
  ]);
  return {
    scope: ownStudents ? 'own' : 'all',
    visaOnly,
    students,
    newThisMonth,
    byStage,
    applicationsByStatus,
    visaByStatus,
    monthlyStudents: bucketMonths(recentStudents, (student) => student.createdAt as Date, () => 1, months),
    openTickets,
  };
}

async function financeSection(role: string) {
  const months = lastMonths(6);
  const yearStart = new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1));
  const [invoices, payments, expensesThisMonth] = await Promise.all([
    Invoice.find({ status: { $ne: 'VOID' } }).select('currency totalMinor status createdAt').lean(),
    Payment.find({ receivedAt: { $gte: months[0]!.start < yearStart ? months[0]!.start : yearStart } }).select('currency amountMinor receivedAt invoiceId').lean(),
    role === 'FINANCE_INTERN' ? Promise.resolve(null) : Expense.find({ createdAt: { $gte: startOfMonth() } }).select('currency amountMinor').lean(),
  ]);
  // Report in the most used currency (Globelink mostly bills in BDT).
  const currencyCounts = new Map<string, number>();
  for (const invoice of invoices) currencyCounts.set(invoice.currency, (currencyCounts.get(invoice.currency) ?? 0) + 1);
  const currency = [...currencyCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'BDT';
  const inCurrency = <T extends { currency: string }>(items: T[]) => items.filter((item) => item.currency === currency);
  const billed = inCurrency(invoices);
  const allPayments = await Payment.find({ currency }).select('invoiceId amountMinor').lean();
  const paidPerInvoice = new Map<string, number>();
  for (const payment of allPayments) paidPerInvoice.set(String(payment.invoiceId), (paidPerInvoice.get(String(payment.invoiceId)) ?? 0) + payment.amountMinor);
  const outstanding = billed
    .filter((invoice) => ['ISSUED', 'PARTIALLY_PAID'].includes(invoice.status))
    .reduce((sum, invoice) => sum + Math.max(0, invoice.totalMinor - (paidPerInvoice.get(String(invoice._id)) ?? 0)), 0);
  const received = inCurrency(payments);
  return {
    currency,
    invoicedThisYear: billed.filter((invoice) => (invoice.createdAt as Date) >= yearStart).reduce((sum, invoice) => sum + invoice.totalMinor, 0),
    collectedThisYear: received.filter((payment) => payment.receivedAt >= yearStart).reduce((sum, payment) => sum + payment.amountMinor, 0),
    collectedThisMonth: received.filter((payment) => payment.receivedAt >= startOfMonth()).reduce((sum, payment) => sum + payment.amountMinor, 0),
    outstanding,
    expensesThisMonth: expensesThisMonth ? inCurrency(expensesThisMonth).reduce((sum, expense) => sum + expense.amountMinor, 0) : null,
    invoicesByStatus: Object.fromEntries(['DRAFT', 'ISSUED', 'PARTIALLY_PAID', 'PAID'].map((status) => [status, billed.filter((invoice) => invoice.status === status).length])),
    monthlyCollected: bucketMonths(received, (payment) => payment.receivedAt, (payment) => payment.amountMinor, months),
  };
}

async function hrSection() {
  const months = lastMonths(6);
  const staff = { role: { $ne: 'CUSTOMER' } };
  const [active, byDepartment, openJobs, applicationsByStatus, recentApplications, certificates, letters, idCards] = await Promise.all([
    User.countDocuments({ ...staff, isActive: true }),
    User.aggregate<{ _id: string | null; count: number }>([
      { $match: { ...staff, isActive: true } },
      { $group: { _id: '$hrProfile.department', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]),
    JobPost.countDocuments({ status: 'PUBLISHED' }),
    countBy(JobApplication as never, {}, 'status'),
    JobApplication.find({ createdAt: { $gte: months[0]!.start } }).select('createdAt').lean(),
    Certificate.countDocuments({ status: 'VALID' }),
    HrLetter.countDocuments({ createdAt: { $gte: startOfMonth() } }),
    IdCard.countDocuments({ status: 'ACTIVE' }),
  ]);
  return {
    active,
    byDepartment: byDepartment.map((row) => ({ label: row._id || 'Not set', value: row.count })),
    openJobs,
    applicationsByStatus,
    monthlyApplications: bucketMonths(recentApplications, (item) => item.createdAt as Date, () => 1, months),
    certificates,
    lettersThisMonth: letters,
    idCards,
  };
}

export function createDashboardRouter(config: AppConfig): Router {
  const router = Router();
  router.get('/overview', requireAuth(config), wrap(async (request, response) => {
    const { role, userId } = request.auth!;
    const sections = dashboardSections(role);
    const [marketing, counselling, finance, hr] = await Promise.all([
      sections.includes('marketing') ? marketingSection(role, userId) : null,
      sections.includes('counselling') ? counsellingSection(role, userId) : null,
      sections.includes('finance') ? financeSection(role) : null,
      sections.includes('hr') ? hrSection() : null,
    ]);
    response.json({ sections, marketing, counselling, finance, hr, generatedAt: new Date().toISOString() });
  }));
  return router;
}
