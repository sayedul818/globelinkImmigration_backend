import type { Types } from 'mongoose';
import { Notification } from '../models/communication.js';
import { User } from '../models/user.js';

/* =====================================================================
   Updates shown in the applicant portal's "Recent updates" feed.
   Failures never break the action that triggered them.
   ===================================================================== */

type NotificationType = 'APPLICATION_UPDATE' | 'DOCUMENT_UPDATE' | 'PAYMENT_UPDATE' | 'VISA_UPDATE' | 'IELTS_UPDATE' | 'SYSTEM';

export async function notifyUser(userId: Types.ObjectId | string | undefined | null, type: NotificationType, title: string, message: string): Promise<void> {
  if (!userId) return;
  try {
    await Notification.create({ userId, type, title, message });
  } catch (error) {
    console.error('Could not create portal notification', error);
  }
}

/** Notifies the portal login linked to a student file, if there is one. */
export async function notifyStudent(studentId: Types.ObjectId | string, type: NotificationType, title: string, message: string): Promise<void> {
  try {
    const login = await User.findOne({ studentId, role: 'CUSTOMER', isActive: true }).select('_id').lean();
    if (login) await notifyUser(login._id, type, title, message);
  } catch (error) {
    console.error('Could not notify student', error);
  }
}
