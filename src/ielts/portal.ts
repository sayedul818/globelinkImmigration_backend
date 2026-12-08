import type { Router } from 'express';
import { z } from 'zod';
import { requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { IeltsAnnouncement, IeltsClass, IeltsEnrolment, IeltsLesson, IeltsMaterial } from '../models/ielts.js';
import { findStudentForUser, portalTypeOf, showsIelts } from '../portal/access.js';

/* =====================================================================
   The student's IELTS pages in the portal: courses and lessons, live
   classes and recordings, study materials, announcements, attendance.
   ===================================================================== */

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid identifier.');
type Person = { firstName?: string | null; lastName?: string | null } | null;
const fullName = (person: Person) => (person ? `${person.firstName ?? ''} ${person.lastName ?? ''}`.trim() : '');

export function registerIeltsPortalRoutes(router: Router): void {
  router.get('/ielts', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const student = await findStudentForUser(request.auth!.userId);
      if (!student || !showsIelts(portalTypeOf(student))) {
        response.json({ enabled: false });
        return;
      }
      const enrolments = await IeltsEnrolment.find({ studentId: student._id, status: { $ne: 'WITHDRAWN' } })
        .populate('courseId', 'title testType description durationWeeks syllabus')
        .populate({ path: 'batchId', select: 'name startDate endDate schedule status instructorIds', populate: { path: 'instructorIds', select: 'firstName lastName' } })
        .sort({ createdAt: -1 })
        .lean();
      const courseIds = enrolments.map((enrolment) => (enrolment.courseId as unknown as { _id: unknown } | null)?._id).filter(Boolean);
      const batchIds = enrolments.map((enrolment) => (enrolment.batchId as unknown as { _id: unknown } | null)?._id).filter(Boolean);
      const now = new Date();
      const [lessons, classes, materials, announcements] = await Promise.all([
        IeltsLesson.find({ courseId: { $in: courseIds }, published: true }).sort({ order: 1, createdAt: 1 }).lean(),
        IeltsClass.find({ batchId: { $in: batchIds } }).populate('instructorId', 'firstName lastName').sort({ startsAt: 1 }).lean(),
        IeltsMaterial.find({ courseId: { $in: courseIds } }).sort({ category: 1, createdAt: -1 }).lean(),
        IeltsAnnouncement.find({ batchId: { $in: batchIds } }).populate('createdBy', 'firstName lastName').sort({ createdAt: -1 }).limit(30).lean(),
      ]);
      const batchName = new Map(enrolments.map((enrolment) => {
        const batch = enrolment.batchId as unknown as { _id: unknown; name?: string } | null;
        return [String(batch?._id), batch?.name ?? ''];
      }));
      const courseTitle = new Map(enrolments.map((enrolment) => {
        const course = enrolment.courseId as unknown as { _id: unknown; title?: string } | null;
        return [String(course?._id), course?.title ?? ''];
      }));
      const mine = String(student._id);

      // A class counts as "live" until it has ended.
      const endsAt = (item: { startsAt: Date; durationMinutes?: number | null }) => new Date(item.startsAt.getTime() + (item.durationMinutes ?? 60) * 60_000);
      const shapeClass = (item: (typeof classes)[number]) => ({
        id: String(item._id),
        title: item.title,
        module: item.module,
        startsAt: item.startsAt,
        durationMinutes: item.durationMinutes ?? 60,
        batch: batchName.get(String(item.batchId)) ?? '',
        instructor: fullName(item.instructorId as unknown as Person),
        cancelled: Boolean(item.cancelled),
        notes: item.notes ?? '',
        materials: item.materials ?? [],
      });
      const upcoming = classes.filter((item) => endsAt(item) >= now).map((item) => ({
        ...shapeClass(item),
        // The join link is only needed until the class ends.
        meetingUrl: item.cancelled ? '' : item.meetingUrl ?? '',
      }));
      const past = classes.filter((item) => endsAt(item) < now).reverse().map((item) => {
        const record = item.attendance.find((entry) => String(entry.studentId) === mine);
        return { ...shapeClass(item), recordingUrl: item.recordingUrl ?? '', attendance: item.attendanceTakenAt ? record?.status ?? 'ABSENT' : null };
      });
      const taken = past.filter((item) => !item.cancelled && item.attendance);
      const attended = taken.filter((item) => item.attendance === 'PRESENT' || item.attendance === 'LATE').length;

      response.json({
        enabled: true,
        student: { firstName: student.firstName, lastName: student.lastName, clientId: student.clientId ?? '' },
        courses: enrolments.map((enrolment) => {
          const course = enrolment.courseId as unknown as { _id: unknown; title: string; testType: string; description?: string; durationWeeks?: number; syllabus?: { title: string; description?: string }[] } | null;
          const batch = enrolment.batchId as unknown as { _id: unknown; name: string; startDate?: Date; endDate?: Date; schedule?: string; status: string; instructorIds?: Person[] } | null;
          const courseLessons = lessons.filter((lesson) => String(lesson.courseId) === String(course?._id));
          const done = new Set(enrolment.completedLessonIds.map(String));
          return {
            enrolmentId: String(enrolment._id),
            status: enrolment.status,
            targetBand: enrolment.targetBand ?? null,
            lastLessonId: enrolment.lastLessonId ? String(enrolment.lastLessonId) : null,
            course: course
              ? { id: String(course._id), title: course.title, testType: course.testType, description: course.description ?? '', durationWeeks: course.durationWeeks ?? null, syllabus: course.syllabus ?? [] }
              : null,
            batch: batch
              ? { name: batch.name, startDate: batch.startDate ?? null, endDate: batch.endDate ?? null, schedule: batch.schedule ?? '', status: batch.status, instructors: (batch.instructorIds ?? []).map(fullName).filter(Boolean) }
              : null,
            progress: { completed: courseLessons.filter((lesson) => done.has(String(lesson._id))).length, total: courseLessons.length },
            lessons: courseLessons.map((lesson) => ({
              id: String(lesson._id),
              title: lesson.title,
              module: lesson.module,
              description: lesson.description ?? '',
              videoUrl: lesson.videoUrl ?? '',
              durationMinutes: lesson.durationMinutes ?? null,
              materials: lesson.materials ?? [],
              completed: done.has(String(lesson._id)),
            })),
          };
        }),
        upcomingClasses: upcoming,
        pastClasses: past,
        materials: materials.map((item) => ({ id: String(item._id), title: item.title, category: item.category, description: item.description ?? '', url: item.url, course: courseTitle.get(String(item.courseId)) ?? '' })),
        announcements: announcements.map((item) => ({ id: String(item._id), title: item.title, message: item.message, batch: batchName.get(String(item.batchId)) ?? '', author: fullName(item.createdBy as unknown as Person), createdAt: item.createdAt })),
        attendance: { attended, total: taken.length },
      });
    } catch (error) { next(error); }
  });

  /** Marks a lesson done (or not done) for the course this student is enrolled in. */
  router.post('/ielts/lessons/:id/progress', requirePermission('portal.self.read'), async (request, response, next) => {
    try {
      const { completed } = z.object({ completed: z.boolean() }).parse(request.body);
      const lesson = await IeltsLesson.findOne({ _id: objectId.parse(request.params['id']), published: true }).select('courseId').lean();
      if (!lesson) throw new AppError('Lesson was not found.', 404);
      const student = await findStudentForUser(request.auth!.userId);
      if (!student) throw new AppError('Student profile was not found.', 404);
      const update = completed
        ? { $addToSet: { completedLessonIds: lesson._id }, $set: { lastLessonId: lesson._id } }
        : { $pull: { completedLessonIds: lesson._id } };
      const enrolment = await IeltsEnrolment.findOneAndUpdate({ studentId: student._id, courseId: lesson.courseId, status: { $ne: 'WITHDRAWN' } }, update, { new: true });
      if (!enrolment) throw new AppError('You are not enrolled in this course.', 403);
      response.json({ completed, completedLessons: enrolment.completedLessonIds.length });
    } catch (error) { next(error); }
  });
}
