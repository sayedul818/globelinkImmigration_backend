import type { AppConfig } from '../config/env.js';
import { AppError } from '../middleware/error-handler.js';
import { removeClerkAccounts } from '../auth/clerk.js';
import { Consultation, CrmActivity, CustomerProfile, FollowUp } from '../models/crm.js';
import { Conversation } from '../models/inbox.js';
import { Student } from '../models/education.js';
import { Application, StudentDocument } from '../models/application.js';
import { Assessment } from '../models/assessment.js';
import { StudentWorkflow } from '../models/student-workflow.js';
import { Notification, SupportTicket } from '../models/communication.js';
import { VisaAppointment, VisaCase, VisaChecklist } from '../models/visa.js';
import { Commission, Invoice, Payment, Refund } from '../models/finance.js';
import { User } from '../models/user.js';
import { RefreshToken } from '../models/refresh-token.js';
import { IeltsClass, IeltsEnrolment } from '../models/ielts.js';

type LeadToRemove = {
  _id: unknown;
  email?: string | null;
  studentId?: unknown;
  convertedCustomerId?: unknown;
  deleteOne: () => Promise<unknown>;
};

type Account = { _id: unknown; email?: string | null; role?: string | null; studentId?: unknown; clerkUserId?: string | null };

const idsOf = (rows: { _id: unknown }[]) => rows.map((row) => row._id);
const same = (left: unknown, right: unknown) => String(left) === String(right);

/**
 * Deletes a lead and everything that belongs to that person: CRM history, the customer profile,
 * the student file (applications, documents, assessment, workflow, support tickets, visa cases,
 * IELTS enrolments and attendance),
 * invoices and payments, the student portal account(s) and their Clerk sign-in. The same email
 * can then sign up again from scratch. Staff accounts are never touched.
 *
 * Children are removed before parents and the lead last, so if something fails half-way the
 * lead is still there and deleting it again finishes the job.
 */
export async function removeLeadCompletely(config: AppConfig, lead: LeadToRemove) {
  const email = lead.email?.trim().toLowerCase() || undefined;

  // 1. Everything that belongs to this lead.
  const customerIds = idsOf(
    await CustomerProfile.find({
      $or: [{ leadId: lead._id }, ...(lead.convertedCustomerId ? [{ _id: lead.convertedCustomerId }] : [])],
    }).select('_id').lean(),
  );
  const studentIds = idsOf(
    await Student.find({
      $or: [{ customerId: { $in: customerIds } }, ...(lead.studentId ? [{ _id: lead.studentId }] : [])],
    }).select('_id').lean(),
  );
  const accountFilters = [...(email ? [{ email }] : []), ...(studentIds.length ? [{ studentId: { $in: studentIds } }] : [])];
  const accounts: Account[] = accountFilters.length
    ? await User.find({ $or: accountFilters }).select('email role studentId clerkUserId').lean()
    : [];

  // 2. Never delete staff, or another lead's student file.
  if (accounts.some((account) => account.role !== 'CUSTOMER')) {
    throw new AppError('This email belongs to a staff account, so the lead cannot be deleted with it. Change the lead’s email first.', 409);
  }
  if (accounts.some((account) => account.studentId && !studentIds.some((id) => same(id, account.studentId)))) {
    throw new AppError('This email’s portal account is linked to a student file from another lead. Delete that lead first, or change this lead’s email.', 409);
  }

  // 3. Student file and money, from the leaves up.
  const visaCaseIds = idsOf(await VisaCase.find({ studentId: { $in: studentIds } }).select('_id').lean());
  const invoiceIds = idsOf(await Invoice.find({ customerId: { $in: customerIds } }).select('_id').lean());
  const paymentIds = idsOf(await Payment.find({ invoiceId: { $in: invoiceIds } }).select('_id').lean());
  await Promise.all([
    VisaChecklist.deleteMany({ visaCaseId: { $in: visaCaseIds } }),
    VisaAppointment.deleteMany({ visaCaseId: { $in: visaCaseIds } }),
    Refund.deleteMany({ paymentId: { $in: paymentIds } }),
    Commission.deleteMany({ paymentId: { $in: paymentIds } }),
  ]);
  await Promise.all([
    VisaCase.deleteMany({ _id: { $in: visaCaseIds } }),
    Payment.deleteMany({ _id: { $in: paymentIds } }),
  ]);
  await Promise.all([
    Application.deleteMany({ studentId: { $in: studentIds } }),
    StudentDocument.deleteMany({ studentId: { $in: studentIds } }),
    Assessment.deleteMany({ studentId: { $in: studentIds } }),
    StudentWorkflow.deleteMany({ studentId: { $in: studentIds } }),
    SupportTicket.deleteMany({ studentId: { $in: studentIds } }),
    IeltsEnrolment.deleteMany({ studentId: { $in: studentIds } }),
    IeltsClass.updateMany({ 'attendance.studentId': { $in: studentIds } }, { $pull: { attendance: { studentId: { $in: studentIds } } } }),
    Invoice.deleteMany({ _id: { $in: invoiceIds } }),
  ]);
  await Student.deleteMany({ _id: { $in: studentIds } });

  // 4. CRM history. Inbox chats stay (they belong to the Page), just no longer linked.
  await Promise.all([
    CrmActivity.deleteMany({ leadId: lead._id }),
    FollowUp.deleteMany({ leadId: lead._id }),
    Consultation.deleteMany({ leadId: lead._id }),
    Conversation.updateMany({ leadId: lead._id }, { $unset: { leadId: 1 } }),
  ]);
  await CustomerProfile.deleteMany({ _id: { $in: customerIds } });

  // 5. Portal accounts.
  const accountIds = idsOf(accounts);
  if (accountIds.length) {
    await Promise.all([
      RefreshToken.deleteMany({ userId: { $in: accountIds } }),
      Notification.deleteMany({ userId: { $in: accountIds } }),
    ]);
    await User.deleteMany({ _id: { $in: accountIds }, role: 'CUSTOMER' });
  }

  await lead.deleteOne();

  // 6. Clerk sign-in, so the email can sign up fresh. Not fatal if Clerk is unreachable.
  const signIns = new Map<string, string | undefined>();
  if (email) signIns.set(email, undefined);
  for (const account of accounts) {
    const accountEmail = account.email?.trim().toLowerCase();
    if (accountEmail) signIns.set(accountEmail, account.clerkUserId ?? signIns.get(accountEmail));
  }
  let clerkAccountRemoved = true;
  for (const [address, clerkUserId] of signIns) {
    if (!(await removeClerkAccounts(config, address, clerkUserId))) clerkAccountRemoved = false;
  }

  return {
    deleted: true,
    studentFilesRemoved: studentIds.length,
    portalAccountRemoved: accounts.length > 0,
    clerkAccountRemoved,
  };
}
