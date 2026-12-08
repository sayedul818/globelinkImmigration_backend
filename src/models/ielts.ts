import { Schema, model } from 'mongoose';

/* =====================================================================
   IELTS programme (Phase 1): courses and their lessons, batches with
   their instructors and students, live classes with attendance, study
   materials and announcements.
   ===================================================================== */

export const IELTS_TEST_TYPES = ['ACADEMIC', 'GENERAL_TRAINING', 'BOTH'] as const;
export const IELTS_MODULES = ['LISTENING', 'READING', 'WRITING', 'SPEAKING', 'GENERAL'] as const;
export const IELTS_COURSE_STATUSES = ['DRAFT', 'ACTIVE', 'ARCHIVED'] as const;
export const IELTS_BATCH_STATUSES = ['UPCOMING', 'RUNNING', 'COMPLETED', 'CANCELLED'] as const;
export const IELTS_ENROLMENT_STATUSES = ['ACTIVE', 'COMPLETED', 'WITHDRAWN'] as const;
export const IELTS_ATTENDANCE = ['PRESENT', 'LATE', 'ABSENT', 'EXCUSED'] as const;
export const IELTS_MATERIAL_CATEGORIES = ['GENERAL', 'LISTENING', 'READING', 'WRITING', 'SPEAKING', 'VOCABULARY', 'GRAMMAR'] as const;

const fileSchema = new Schema({ title: { type: String, trim: true, required: true }, url: { type: String, trim: true, required: true } }, { _id: false });

const courseSchema = new Schema(
  {
    title: { type: String, trim: true, required: true },
    testType: { type: String, enum: IELTS_TEST_TYPES, default: 'ACADEMIC' },
    description: { type: String, trim: true },
    durationWeeks: { type: Number, min: 0 },
    /** Outline shown to students: one entry per week or topic. */
    syllabus: { type: [{ _id: false, title: { type: String, trim: true }, description: { type: String, trim: true } }], default: [] },
    status: { type: String, enum: IELTS_COURSE_STATUSES, default: 'DRAFT' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

const lessonSchema = new Schema(
  {
    courseId: { type: Schema.Types.ObjectId, ref: 'IeltsCourse', required: true, index: true },
    title: { type: String, trim: true, required: true },
    module: { type: String, enum: IELTS_MODULES, default: 'GENERAL' },
    order: { type: Number, default: 0 },
    description: { type: String, trim: true },
    /** YouTube, Google Drive, Vimeo or Cloudinary link. */
    videoUrl: { type: String, trim: true },
    durationMinutes: { type: Number, min: 0 },
    materials: { type: [fileSchema], default: [] },
    published: { type: Boolean, default: false },
  },
  { timestamps: true },
);
lessonSchema.index({ courseId: 1, order: 1 });

const batchSchema = new Schema(
  {
    courseId: { type: Schema.Types.ObjectId, ref: 'IeltsCourse', required: true, index: true },
    name: { type: String, trim: true, required: true },
    startDate: { type: Date },
    endDate: { type: Date },
    /** Plain-language timetable, e.g. "Sun, Tue, Thu · 7–9 pm". */
    schedule: { type: String, trim: true },
    capacity: { type: Number, min: 0 },
    instructorIds: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [] },
    status: { type: String, enum: IELTS_BATCH_STATUSES, default: 'UPCOMING' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
batchSchema.index({ instructorIds: 1 });

const enrolmentSchema = new Schema(
  {
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    batchId: { type: Schema.Types.ObjectId, ref: 'IeltsBatch', required: true, index: true },
    courseId: { type: Schema.Types.ObjectId, ref: 'IeltsCourse', required: true },
    targetBand: { type: Number, min: 0, max: 9 },
    status: { type: String, enum: IELTS_ENROLMENT_STATUSES, default: 'ACTIVE' },
    completedLessonIds: { type: [{ type: Schema.Types.ObjectId, ref: 'IeltsLesson' }], default: [] },
    lastLessonId: { type: Schema.Types.ObjectId, ref: 'IeltsLesson' },
    enrolledBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
enrolmentSchema.index({ studentId: 1, batchId: 1 }, { unique: true });

const classSchema = new Schema(
  {
    batchId: { type: Schema.Types.ObjectId, ref: 'IeltsBatch', required: true, index: true },
    title: { type: String, trim: true, required: true },
    module: { type: String, enum: IELTS_MODULES, default: 'GENERAL' },
    startsAt: { type: Date, required: true },
    durationMinutes: { type: Number, min: 0, default: 60 },
    /** Zoom or Google Meet link. */
    meetingUrl: { type: String, trim: true },
    recordingUrl: { type: String, trim: true },
    materials: { type: [fileSchema], default: [] },
    instructorId: { type: Schema.Types.ObjectId, ref: 'User' },
    notes: { type: String, trim: true },
    cancelled: { type: Boolean, default: false },
    attendance: {
      type: [{
        _id: false,
        studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
        status: { type: String, enum: IELTS_ATTENDANCE, required: true },
      }],
      default: [],
    },
    attendanceTakenAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
classSchema.index({ batchId: 1, startsAt: 1 });
classSchema.index({ 'attendance.studentId': 1 });

const materialSchema = new Schema(
  {
    courseId: { type: Schema.Types.ObjectId, ref: 'IeltsCourse', required: true, index: true },
    title: { type: String, trim: true, required: true },
    category: { type: String, enum: IELTS_MATERIAL_CATEGORIES, default: 'GENERAL' },
    description: { type: String, trim: true },
    url: { type: String, trim: true, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

const announcementSchema = new Schema(
  {
    batchId: { type: Schema.Types.ObjectId, ref: 'IeltsBatch', required: true, index: true },
    title: { type: String, trim: true, required: true },
    message: { type: String, trim: true, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

export const IeltsCourse = model('IeltsCourse', courseSchema);
export const IeltsLesson = model('IeltsLesson', lessonSchema);
export const IeltsBatch = model('IeltsBatch', batchSchema);
export const IeltsEnrolment = model('IeltsEnrolment', enrolmentSchema);
export const IeltsClass = model('IeltsClass', classSchema);
export const IeltsMaterial = model('IeltsMaterial', materialSchema);
export const IeltsAnnouncement = model('IeltsAnnouncement', announcementSchema);
