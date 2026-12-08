import { Router, type Request } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { hasPermission, requireAuth, requirePermission } from '../auth/middleware.js';
import { AppError } from '../middleware/error-handler.js';
import {
  IELTS_ATTENDANCE, IELTS_BATCH_STATUSES, IELTS_COURSE_STATUSES, IELTS_ENROLMENT_STATUSES, IELTS_MATERIAL_CATEGORIES,
  IELTS_MODULES, IELTS_TEST_TYPES, IeltsAnnouncement, IeltsBatch, IeltsClass, IeltsCourse, IeltsEnrolment, IeltsLesson, IeltsMaterial,
} from '../models/ielts.js';
import { Student } from '../models/education.js';
import { User } from '../models/user.js';
import { allocateClientId } from '../education/routes.js';
import { grantPortalAccess, portalTypeOf, showsIelts, withIelts } from '../portal/access.js';
import { notifyStudent } from '../portal/notify.js';
import { attemptsToMark, registerIeltsTestRoutes } from './tests.js';

/* =====================================================================
   IELTS Department (staff). The Head of IELTS (ielts.manage) runs
   courses, lessons, materials, batches and enrolments. Instructors
   (ielts.teach) see only the batches they are assigned to, where they
   schedule classes, take attendance and post announcements.
   ===================================================================== */

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid identifier.');
const text = (max: number) => z.string().trim().max(max);
const link = z.string().trim().max(2000).refine((value) => /^https?:\/\/\S+$/i.test(value), 'Use a full link starting with https://');
/** An optional link; an empty value clears it. */
const optionalLink = z.union([z.literal(''), link]).optional();
const files = z.array(z.object({ title: text(200).min(1, 'Name each file.'), url: link })).max(30).optional();
const optionalDate = z.union([z.literal(''), z.coerce.date()]).optional().transform((value) => (value === '' ? undefined : value));
const band = z.coerce.number().min(0).max(9).multipleOf(0.5, 'Use a band such as 6.5 or 7.').optional();

const courseInput = z.object({
  title: text(160).min(1, 'Give the course a title.'),
  testType: z.enum(IELTS_TEST_TYPES).default('ACADEMIC'),
  description: text(4000).optional(),
  durationWeeks: z.coerce.number().int().min(0).max(104).optional(),
  syllabus: z.array(z.object({ title: text(200).min(1, 'Name each syllabus topic.'), description: text(1000).optional() })).max(60).optional(),
  status: z.enum(IELTS_COURSE_STATUSES).default('DRAFT'),
});

const lessonInput = z.object({
  title: text(200).min(1, 'Give the lesson a title.'),
  module: z.enum(IELTS_MODULES).default('GENERAL'),
  order: z.coerce.number().int().min(0).max(10_000).optional(),
  description: text(4000).optional(),
  videoUrl: optionalLink,
  durationMinutes: z.coerce.number().int().min(0).max(1000).optional(),
  materials: files,
  published: z.boolean().default(false),
});

const materialInput = z.object({
  title: text(200).min(1, 'Give the material a title.'),
  category: z.enum(IELTS_MATERIAL_CATEGORIES).default('GENERAL'),
  description: text(1000).optional(),
  url: link,
});

const batchInput = z.object({
  courseId: objectId,
  name: text(160).min(1, 'Give the batch a name, e.g. "December 2026 · Evening".'),
  startDate: optionalDate,
  endDate: optionalDate,
  schedule: text(300).optional(),
  capacity: z.coerce.number().int().min(0).max(10_000).optional(),
  instructorIds: z.array(objectId).max(20).default([]),
  status: z.enum(IELTS_BATCH_STATUSES).default('UPCOMING'),
});

const classInput = z.object({
  title: text(200).min(1, 'Give the class a title.'),
  module: z.enum(IELTS_MODULES).default('GENERAL'),
  startsAt: z.coerce.date({ message: 'Choose the class date and time.' }),
  durationMinutes: z.coerce.number().int().min(5).max(600).default(60),
  meetingUrl: optionalLink,
  recordingUrl: optionalLink,
  materials: files,
  notes: text(2000).optional(),
  cancelled: z.boolean().optional(),
});

const studentInput = z.object({
  firstName: text(80).min(1, 'Enter the first name.'),
  lastName: text(80).min(1, 'Enter the last name.'),
  email: z.string().trim().toLowerCase().email('Enter a valid email address.').max(200),
  mobile: text(40).optional(),
  batchId: objectId.optional(),
  targetBand: band,
});

const isManager = (request: Request) => hasPermission(request.auth?.role ?? '', 'ielts.manage');
const me = (request: Request) => new Types.ObjectId(request.auth!.userId);
const fullName = (person: { firstName?: string | null; lastName?: string | null } | null | undefined) =>
  person ? `${person.firstName ?? ''} ${person.lastName ?? ''}`.trim() : '';

/** The batch, if this person may work on it (managers: any; instructors: their own). */
async function batchFor(request: Request, id: unknown) {
  // A URL parameter (string) or a stored reference (ObjectId) — both become the same id string.
  const batch = await IeltsBatch.findById(objectId.parse(id == null ? id : String(id)));
  if (!batch) throw new AppError('Batch was not found.', 404);
  if (!isManager(request) && !batch.instructorIds.some((instructor) => String(instructor) === request.auth!.userId)) {
    throw new AppError('This batch is assigned to other instructors.', 403);
  }
  return batch;
}

async function classFor(request: Request, id: unknown) {
  const item = await IeltsClass.findById(objectId.parse(id));
  if (!item) throw new AppError('Class was not found.', 404);
  await batchFor(request, item.batchId);
  return item;
}

/** Only IELTS staff can be a batch's instructors. */
async function checkInstructors(ids: string[]) {
  if (!ids.length) return;
  const found = await User.countDocuments({ _id: { $in: ids }, role: { $in: ['IELTS_HEAD', 'IELTS_INSTRUCTOR'] }, isActive: true });
  if (found !== new Set(ids).size) throw new AppError('Choose instructors from the IELTS Department.', 400);
}

/** Tells every active student in a batch (who has a portal login). */
async function notifyBatch(batchId: unknown, title: string, message: string) {
  const enrolments = await IeltsEnrolment.find({ batchId, status: 'ACTIVE' }).select('studentId').lean();
  await Promise.all(enrolments.map((enrolment) => notifyStudent(enrolment.studentId, 'IELTS_UPDATE', title, message)));
}

const when = (date: Date) => date.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Dhaka' });

export function createIeltsRouter(config: AppConfig): Router {
  const router = Router();
  router.use(requireAuth(config), requirePermission('ielts.teach'));
  const manage = requirePermission('ielts.manage');

  /* ---------- Overview for the workspace home ---------- */

  router.get('/summary', async (request, response, next) => {
    try {
      const batchFilter = isManager(request) ? {} : { instructorIds: me(request) };
      const batches = await IeltsBatch.find({ ...batchFilter, status: { $in: ['UPCOMING', 'RUNNING'] } }).select('_id status').lean();
      const batchIds = batches.map((batch) => batch._id);
      const now = new Date();
      const weekAhead = new Date(now.getTime() + 7 * 86_400_000);
      const [courses, students, classesThisWeek, nextClasses, toMark] = await Promise.all([
        isManager(request) ? IeltsCourse.countDocuments({ status: 'ACTIVE' }) : Promise.resolve(null),
        IeltsEnrolment.countDocuments({ batchId: { $in: batchIds }, status: 'ACTIVE' }),
        IeltsClass.countDocuments({ batchId: { $in: batchIds }, cancelled: { $ne: true }, startsAt: { $gte: now, $lt: weekAhead } }),
        IeltsClass.find({ batchId: { $in: batchIds }, cancelled: { $ne: true }, startsAt: { $gte: new Date(now.getTime() - 2 * 3_600_000) } })
          .populate('batchId', 'name')
          .sort({ startsAt: 1 })
          .limit(5)
          .lean(),
        attemptsToMark(request),
      ]);
      response.json({
        scope: isManager(request) ? 'all' : 'own',
        activeCourses: courses,
        runningBatches: batches.filter((batch) => batch.status === 'RUNNING').length,
        upcomingBatches: batches.filter((batch) => batch.status === 'UPCOMING').length,
        activeStudents: students,
        classesThisWeek,
        toMark,
        nextClasses: nextClasses.map((item) => ({
          _id: item._id,
          title: item.title,
          startsAt: item.startsAt,
          durationMinutes: item.durationMinutes,
          batch: (item.batchId as unknown as { name?: string } | null)?.name ?? '',
          batchId: (item.batchId as unknown as { _id?: unknown } | null)?._id ?? null,
        })),
      });
    } catch (error) { next(error); }
  });

  /* ---------- Practice and mock tests, marking ---------- */
  registerIeltsTestRoutes(router);

  /* ---------- Instructors ---------- */

  router.get('/instructors', async (_request, response, next) => {
    try {
      const people = await User.find({ role: { $in: ['IELTS_HEAD', 'IELTS_INSTRUCTOR'] }, isActive: true }).select('firstName lastName email role').sort({ firstName: 1 }).lean();
      response.json(people);
    } catch (error) { next(error); }
  });

  /* ---------- Courses, lessons and study materials ---------- */

  router.get('/courses', async (_request, response, next) => {
    try {
      const courses = await IeltsCourse.find().sort({ status: 1, updatedAt: -1 }).lean();
      const ids = courses.map((course) => course._id);
      const [lessons, batches] = await Promise.all([
        IeltsLesson.aggregate<{ _id: Types.ObjectId; total: number; published: number }>([
          { $match: { courseId: { $in: ids } } },
          { $group: { _id: '$courseId', total: { $sum: 1 }, published: { $sum: { $cond: ['$published', 1, 0] } } } },
        ]),
        IeltsBatch.aggregate<{ _id: Types.ObjectId; count: number }>([{ $match: { courseId: { $in: ids } } }, { $group: { _id: '$courseId', count: { $sum: 1 } } }]),
      ]);
      const lessonCount = new Map(lessons.map((item) => [String(item._id), item]));
      const batchCount = new Map(batches.map((item) => [String(item._id), item.count]));
      response.json(courses.map((course) => ({
        ...course,
        lessons: lessonCount.get(String(course._id))?.total ?? 0,
        publishedLessons: lessonCount.get(String(course._id))?.published ?? 0,
        batches: batchCount.get(String(course._id)) ?? 0,
      })));
    } catch (error) { next(error); }
  });

  router.post('/courses', manage, async (request, response, next) => {
    try {
      const input = courseInput.parse(request.body);
      const course = await IeltsCourse.create({ ...input, createdBy: request.auth!.userId, updatedBy: request.auth!.userId });
      response.status(201).json(course);
    } catch (error) { next(error); }
  });

  router.get('/courses/:id', async (request, response, next) => {
    try {
      const course = await IeltsCourse.findById(objectId.parse(request.params['id'])).lean();
      if (!course) throw new AppError('Course was not found.', 404);
      const [lessons, materials] = await Promise.all([
        IeltsLesson.find({ courseId: course._id }).sort({ order: 1, createdAt: 1 }).lean(),
        IeltsMaterial.find({ courseId: course._id }).sort({ category: 1, createdAt: -1 }).lean(),
      ]);
      response.json({ course, lessons, materials, canManage: isManager(request) });
    } catch (error) { next(error); }
  });

  router.patch('/courses/:id', manage, async (request, response, next) => {
    try {
      const input = courseInput.partial().parse(request.body);
      const course = await IeltsCourse.findByIdAndUpdate(objectId.parse(request.params['id']), { ...input, updatedBy: request.auth!.userId }, { new: true, runValidators: true });
      if (!course) throw new AppError('Course was not found.', 404);
      response.json(course);
    } catch (error) { next(error); }
  });

  router.post('/courses/:id/lessons', manage, async (request, response, next) => {
    try {
      const courseId = objectId.parse(request.params['id']);
      if (!(await IeltsCourse.exists({ _id: courseId }))) throw new AppError('Course was not found.', 404);
      const input = lessonInput.parse(request.body);
      const order = input.order ?? (await IeltsLesson.countDocuments({ courseId }));
      response.status(201).json(await IeltsLesson.create({ ...input, order, courseId }));
    } catch (error) { next(error); }
  });

  router.patch('/lessons/:id', manage, async (request, response, next) => {
    try {
      const input = lessonInput.partial().parse(request.body);
      const lesson = await IeltsLesson.findByIdAndUpdate(objectId.parse(request.params['id']), input, { new: true, runValidators: true });
      if (!lesson) throw new AppError('Lesson was not found.', 404);
      response.json(lesson);
    } catch (error) { next(error); }
  });

  router.delete('/lessons/:id', manage, async (request, response, next) => {
    try {
      const lesson = await IeltsLesson.findByIdAndDelete(objectId.parse(request.params['id']));
      if (!lesson) throw new AppError('Lesson was not found.', 404);
      await IeltsEnrolment.updateMany({ courseId: lesson.courseId }, { $pull: { completedLessonIds: lesson._id } });
      response.status(204).end();
    } catch (error) { next(error); }
  });

  router.post('/courses/:id/materials', manage, async (request, response, next) => {
    try {
      const courseId = objectId.parse(request.params['id']);
      if (!(await IeltsCourse.exists({ _id: courseId }))) throw new AppError('Course was not found.', 404);
      const input = materialInput.parse(request.body);
      response.status(201).json(await IeltsMaterial.create({ ...input, courseId, createdBy: request.auth!.userId }));
    } catch (error) { next(error); }
  });

  router.delete('/materials/:id', manage, async (request, response, next) => {
    try {
      const material = await IeltsMaterial.findByIdAndDelete(objectId.parse(request.params['id']));
      if (!material) throw new AppError('Study material was not found.', 404);
      response.status(204).end();
    } catch (error) { next(error); }
  });

  /* ---------- Batches ---------- */

  router.get('/batches', async (request, response, next) => {
    try {
      const filter: Record<string, unknown> = isManager(request) ? {} : { instructorIds: me(request) };
      const batches = await IeltsBatch.find(filter)
        .populate('courseId', 'title testType')
        .populate('instructorIds', 'firstName lastName')
        .sort({ startDate: -1, createdAt: -1 })
        .lean();
      const ids = batches.map((batch) => batch._id);
      const [students, upcoming] = await Promise.all([
        IeltsEnrolment.aggregate<{ _id: Types.ObjectId; count: number }>([{ $match: { batchId: { $in: ids }, status: 'ACTIVE' } }, { $group: { _id: '$batchId', count: { $sum: 1 } } }]),
        IeltsClass.aggregate<{ _id: Types.ObjectId; startsAt: Date }>([
          { $match: { batchId: { $in: ids }, cancelled: { $ne: true }, startsAt: { $gte: new Date() } } },
          { $group: { _id: '$batchId', startsAt: { $min: '$startsAt' } } },
        ]),
      ]);
      const studentCount = new Map(students.map((item) => [String(item._id), item.count]));
      const nextClass = new Map(upcoming.map((item) => [String(item._id), item.startsAt]));
      response.json({
        canManage: isManager(request),
        data: batches.map((batch) => ({
          ...batch,
          students: studentCount.get(String(batch._id)) ?? 0,
          nextClassAt: nextClass.get(String(batch._id)) ?? null,
        })),
      });
    } catch (error) { next(error); }
  });

  router.post('/batches', manage, async (request, response, next) => {
    try {
      const input = batchInput.parse(request.body);
      if (!(await IeltsCourse.exists({ _id: input.courseId }))) throw new AppError('Course was not found.', 404);
      await checkInstructors(input.instructorIds);
      response.status(201).json(await IeltsBatch.create({ ...input, createdBy: request.auth!.userId }));
    } catch (error) { next(error); }
  });

  router.patch('/batches/:id', manage, async (request, response, next) => {
    try {
      const input = batchInput.partial().parse(request.body);
      if (input.courseId && !(await IeltsCourse.exists({ _id: input.courseId }))) throw new AppError('Course was not found.', 404);
      if (input.instructorIds) await checkInstructors(input.instructorIds);
      const batch = await IeltsBatch.findByIdAndUpdate(objectId.parse(request.params['id']), input, { new: true, runValidators: true });
      if (!batch) throw new AppError('Batch was not found.', 404);
      response.json(batch);
    } catch (error) { next(error); }
  });

  /** Everything about one batch: students and their progress, classes and announcements. */
  router.get('/batches/:id', async (request, response, next) => {
    try {
      const batch = await batchFor(request, request.params['id']);
      await batch.populate([{ path: 'courseId', select: 'title testType' }, { path: 'instructorIds', select: 'firstName lastName email' }]);
      const [enrolments, classes, announcements, publishedLessons] = await Promise.all([
        IeltsEnrolment.find({ batchId: batch._id }).populate('studentId', 'clientId firstName lastName email mobile portalType').sort({ createdAt: 1 }).lean(),
        IeltsClass.find({ batchId: batch._id }).populate('instructorId', 'firstName lastName').sort({ startsAt: 1 }).lean(),
        IeltsAnnouncement.find({ batchId: batch._id }).populate('createdBy', 'firstName lastName').sort({ createdAt: -1 }).limit(50).lean(),
        IeltsLesson.find({ courseId: (batch.courseId as unknown as { _id: unknown })._id, published: true }).select('_id').lean(),
      ]);
      const published = new Set(publishedLessons.map((lesson) => String(lesson._id)));
      const studentIds = enrolments.map((enrolment) => (enrolment.studentId as unknown as { _id: unknown } | null)?._id).filter(Boolean);
      const logins = await User.find({ studentId: { $in: studentIds }, role: 'CUSTOMER' }).select('studentId email isActive mustChangePassword').lean();
      const loginByStudent = new Map(logins.map((login) => [String(login.studentId), login]));
      const pastClasses = classes.filter((item) => !item.cancelled && item.attendanceTakenAt);
      response.json({
        canManage: isManager(request),
        batch,
        students: enrolments.map((enrolment) => {
          const student = enrolment.studentId as unknown as { _id: unknown; clientId?: string; firstName: string; lastName: string; email?: string; mobile?: string; portalType?: string } | null;
          const login = student ? loginByStudent.get(String(student._id)) : undefined;
          const attended = pastClasses.filter((item) => item.attendance.some((record) => String(record.studentId) === String(student?._id) && ['PRESENT', 'LATE'].includes(record.status))).length;
          return {
            enrolmentId: enrolment._id,
            status: enrolment.status,
            targetBand: enrolment.targetBand ?? null,
            enrolledAt: enrolment.createdAt,
            progress: { completed: enrolment.completedLessonIds.filter((id) => published.has(String(id))).length, total: published.size },
            attendance: { attended, total: pastClasses.length },
            student: student
              ? {
                  _id: student._id,
                  clientId: student.clientId ?? '',
                  name: fullName(student),
                  email: student.email ?? '',
                  mobile: student.mobile ?? '',
                  portalType: portalTypeOf(student),
                  portal: login ? { email: login.email, active: login.isActive, waitingForFirstLogin: Boolean(login.mustChangePassword) } : null,
                }
              : null,
          };
        }),
        classes: classes.map((item) => ({ ...item, instructor: fullName(item.instructorId as unknown as { firstName?: string; lastName?: string } | null) })),
        announcements: announcements.map((item) => ({ ...item, author: fullName(item.createdBy as unknown as { firstName?: string; lastName?: string } | null) })),
      });
    } catch (error) { next(error); }
  });

  /* ---------- Students and enrolments (Head of IELTS) ---------- */

  router.get('/students/search', manage, async (request, response, next) => {
    try {
      const query = text(100).min(2, 'Type at least two letters.').parse(request.query['q']);
      const search = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const students = await Student.find({ $or: [{ firstName: search }, { lastName: search }, { email: search }, { mobile: search }, { clientId: search }] })
        .select('clientId firstName lastName email mobile portalType')
        .sort({ updatedAt: -1 })
        .limit(10)
        .lean();
      response.json(students.map((student) => ({ _id: student._id, clientId: student.clientId ?? '', name: fullName(student), email: student.email ?? '', mobile: student.mobile ?? '', portalType: portalTypeOf(student) })));
    } catch (error) { next(error); }
  });

  /** A new IELTS-only student (for example a walk-in), optionally enrolled in a batch straight away. */
  router.post('/students', manage, async (request, response, next) => {
    try {
      const input = studentInput.parse(request.body);
      if (await Student.exists({ email: input.email })) {
        throw new AppError('A student with this email already exists. Search for them and enrol them instead.', 409);
      }
      if (await User.exists({ email: input.email, role: { $ne: 'CUSTOMER' } })) {
        throw new AppError('This email belongs to a staff account. Use a different email for the student.', 409);
      }
      const batch = input.batchId ? await IeltsBatch.findById(input.batchId) : null;
      if (input.batchId && !batch) throw new AppError('Batch was not found.', 404);
      const student = await Student.create({
        clientId: await allocateClientId(),
        firstName: input.firstName,
        lastName: input.lastName,
        email: input.email,
        mobile: input.mobile,
        portalType: 'IELTS',
        serviceRequired: ['IELTS preparation'],
        referralSource: 'IELTS Department',
        declarationAccepted: false,
      });
      if (batch) {
        await IeltsEnrolment.create({ studentId: student._id, batchId: batch._id, courseId: batch.courseId, targetBand: input.targetBand, enrolledBy: request.auth!.userId });
      }
      response.status(201).json({ _id: student._id, clientId: student.clientId, name: fullName(student), email: student.email, portalType: 'IELTS' });
    } catch (error) { next(error); }
  });

  /** Portal login for an IELTS student (their portal then shows the IELTS pages). */
  router.post('/students/:id/access', manage, async (request, response, next) => {
    try {
      const student = await Student.findById(objectId.parse(request.params['id']));
      if (!student) throw new AppError('Student was not found.', 404);
      const enrolled = await IeltsEnrolment.exists({ studentId: student._id });
      if (!enrolled && !showsIelts(portalTypeOf(student))) {
        throw new AppError('Enrol this student in an IELTS batch first.', 400);
      }
      const credentials = await grantPortalAccess(student);
      const portalType = withIelts(portalTypeOf(student));
      if (portalType !== student.portalType) await Student.updateOne({ _id: student._id }, { $set: { portalType } });
      response.status(201).json({ ...credentials, portalType });
    } catch (error) { next(error); }
  });

  router.post('/batches/:id/enrolments', manage, async (request, response, next) => {
    try {
      const batch = await batchFor(request, request.params['id']);
      const input = z.object({ studentId: objectId, targetBand: band }).parse(request.body);
      const student = await Student.findById(input.studentId).select('portalType firstName');
      if (!student) throw new AppError('Student was not found.', 404);
      if (await IeltsEnrolment.exists({ studentId: student._id, batchId: batch._id })) throw new AppError('This student is already in this batch.', 409);
      const enrolment = await IeltsEnrolment.create({ studentId: student._id, batchId: batch._id, courseId: batch.courseId, targetBand: input.targetBand, enrolledBy: request.auth!.userId });
      // Their portal now shows the IELTS pages too.
      const portalType = withIelts(portalTypeOf(student));
      if (portalType !== student.portalType) await Student.updateOne({ _id: student._id }, { $set: { portalType } });
      await notifyStudent(student._id, 'IELTS_UPDATE', 'You joined an IELTS batch', `Welcome to ${batch.name}. Your classes and lessons are in the IELTS section of your portal.`);
      response.status(201).json(enrolment);
    } catch (error) { next(error); }
  });

  router.patch('/enrolments/:id', manage, async (request, response, next) => {
    try {
      const input = z.object({ targetBand: z.union([band, z.null()]), status: z.enum(IELTS_ENROLMENT_STATUSES) }).partial().parse(request.body);
      const update: Record<string, unknown> = {};
      if (input.status) update['$set'] = { status: input.status };
      if (input.targetBand === null) update['$unset'] = { targetBand: 1 };
      else if (input.targetBand !== undefined) update['$set'] = { ...(update['$set'] as object | undefined), targetBand: input.targetBand };
      const enrolment = await IeltsEnrolment.findByIdAndUpdate(objectId.parse(request.params['id']), update, { new: true, runValidators: true });
      if (!enrolment) throw new AppError('Enrolment was not found.', 404);
      response.json(enrolment);
    } catch (error) { next(error); }
  });

  router.delete('/enrolments/:id', manage, async (request, response, next) => {
    try {
      const enrolment = await IeltsEnrolment.findByIdAndDelete(objectId.parse(request.params['id']));
      if (!enrolment) throw new AppError('Enrolment was not found.', 404);
      await IeltsClass.updateMany({ batchId: enrolment.batchId }, { $pull: { attendance: { studentId: enrolment.studentId } } });
      response.status(204).end();
    } catch (error) { next(error); }
  });

  /* ---------- Live classes and attendance (instructors of the batch) ---------- */

  router.post('/batches/:id/classes', async (request, response, next) => {
    try {
      const batch = await batchFor(request, request.params['id']);
      const input = classInput.parse(request.body);
      const item = await IeltsClass.create({ ...input, batchId: batch._id, instructorId: request.auth!.userId, createdBy: request.auth!.userId });
      await notifyBatch(batch._id, 'New class scheduled', `${input.title} · ${when(input.startsAt)} (Dhaka time). The join link is in your portal under Live Classes.`);
      response.status(201).json(item);
    } catch (error) { next(error); }
  });

  router.patch('/classes/:id', async (request, response, next) => {
    try {
      const item = await classFor(request, request.params['id']);
      const input = classInput.partial().parse(request.body);
      const wasCancelled = Boolean(item.cancelled);
      const addedRecording = Boolean(input.recordingUrl) && input.recordingUrl !== item.recordingUrl;
      item.set(input);
      await item.save();
      if (input.cancelled && !wasCancelled) await notifyBatch(item.batchId, 'Class cancelled', `${item.title} on ${when(item.startsAt)} is cancelled.`);
      else if (addedRecording) await notifyBatch(item.batchId, 'Class recording ready', `The recording of ${item.title} is in your portal under Live Classes.`);
      response.json(item);
    } catch (error) { next(error); }
  });

  router.delete('/classes/:id', async (request, response, next) => {
    try {
      const item = await classFor(request, request.params['id']);
      await item.deleteOne();
      response.status(204).end();
    } catch (error) { next(error); }
  });

  router.put('/classes/:id/attendance', async (request, response, next) => {
    try {
      const item = await classFor(request, request.params['id']);
      const input = z.object({ records: z.array(z.object({ studentId: objectId, status: z.enum(IELTS_ATTENDANCE) })).max(500) }).parse(request.body);
      const enrolled = new Set((await IeltsEnrolment.find({ batchId: item.batchId }).select('studentId').lean()).map((enrolment) => String(enrolment.studentId)));
      const outsider = input.records.find((record) => !enrolled.has(record.studentId));
      if (outsider) throw new AppError('Attendance can only be taken for students in this batch.', 400);
      item.set({ attendance: input.records, attendanceTakenAt: new Date() });
      await item.save();
      response.json({ attendance: item.attendance, attendanceTakenAt: item.attendanceTakenAt });
    } catch (error) { next(error); }
  });

  /* ---------- Announcements ---------- */

  router.post('/batches/:id/announcements', async (request, response, next) => {
    try {
      const batch = await batchFor(request, request.params['id']);
      const input = z.object({ title: text(160).min(1, 'Add a title.'), message: text(4000).min(1, 'Write the announcement.') }).parse(request.body);
      const announcement = await IeltsAnnouncement.create({ ...input, batchId: batch._id, createdBy: request.auth!.userId });
      await notifyBatch(batch._id, input.title, input.message.length > 280 ? `${input.message.slice(0, 277)}…` : input.message);
      response.status(201).json(announcement);
    } catch (error) { next(error); }
  });

  router.delete('/announcements/:id', async (request, response, next) => {
    try {
      const announcement = await IeltsAnnouncement.findById(objectId.parse(request.params['id']));
      if (!announcement) throw new AppError('Announcement was not found.', 404);
      await batchFor(request, announcement.batchId);
      await announcement.deleteOne();
      response.status(204).end();
    } catch (error) { next(error); }
  });

  return router;
}
