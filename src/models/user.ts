import { Schema, model, type InferSchemaType } from 'mongoose';

// Workspace roles (access levels). Department positions map onto these:
// Marketing: MARKETING_MANAGER (head), MARKETING_EXECUTIVE, MARKETING_INTERN
// HR: HR_MANAGER (head), HR_EXECUTIVE, HR_INTERN
// Student Counselling: EDUCATION_MANAGER (head), SENIOR_EDUCATION_COUNSELLOR, EDUCATION_COUNSELLOR, VISA_OFFICER
// Creative Content & Media: CREATIVE_HEAD, CREATIVE_STAFF
// Finance: FINANCE_HEAD, ACCOUNTANT (executive / officer), FINANCE_INTERN
// IELTS: IELTS_HEAD, IELTS_INSTRUCTOR (instructors only see their own batches)
export const USER_ROLES = [
  'SUPER_ADMIN', 'CEO', 'MANAGING_DIRECTOR',
  'MARKETING_MANAGER', 'MARKETING_EXECUTIVE', 'MARKETING_INTERN',
  'HR_MANAGER', 'HR_EXECUTIVE', 'HR_INTERN',
  'EDUCATION_MANAGER', 'SENIOR_EDUCATION_COUNSELLOR', 'EDUCATION_COUNSELLOR', 'VISA_OFFICER',
  'CREATIVE_HEAD', 'CREATIVE_STAFF',
  'FINANCE_HEAD', 'ACCOUNTANT', 'FINANCE_INTERN',
  'IELTS_HEAD', 'IELTS_INSTRUCTOR',
  'SUPPORT_AGENT', 'CUSTOMER',
] as const;
export const EMPLOYMENT_TYPES = ['PERMANENT', 'PROBATION', 'CONTRACT', 'PART_TIME', 'INTERN'] as const;

// HR record for staff accounts (managed in HR Management -> Employees).
const hrProfileSchema = new Schema(
  {
    employeeId: { type: String, trim: true },
    designation: { type: String, trim: true },
    department: { type: String, trim: true },
    employmentType: { type: String, enum: EMPLOYMENT_TYPES },
    joiningDate: { type: Date },
    phone: { type: String, trim: true },
    gender: { type: String, enum: ['MALE', 'FEMALE'] },
    dateOfBirth: { type: Date },
    fatherName: { type: String, trim: true },
    nid: { type: String, trim: true },
    passportNo: { type: String, trim: true },
    salary: { type: String, trim: true },
    address: { type: String, trim: true },
    emergencyContactName: { type: String, trim: true },
    emergencyContactPhone: { type: String, trim: true },
    notes: { type: String, trim: true },
  },
  { _id: false },
);

const userSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true, select: false },
    firstName: { type: String, required: true, trim: true },
    // Empty only for people who signed up with Clerk without giving a last name.
    lastName: { type: String, trim: true, default: '' },
    role: { type: String, required: true, enum: USER_ROLES },
    isActive: { type: Boolean, default: true },
    // Portal (CUSTOMER) accounts: the student file this login belongs to, if any.
    studentId: { type: Schema.Types.ObjectId, ref: 'Student' },
    // Set when staff issue a temporary password; the portal asks for a new one.
    mustChangePassword: { type: Boolean, default: false },
    // The Clerk user this account last signed in as (accounts are matched by verified email).
    clerkUserId: { type: String, index: true, sparse: true },
    hrProfile: { type: hrProfileSchema },
    deactivatedAt: { type: Date },
  },
  { timestamps: true },
);

export type UserDocument = InferSchemaType<typeof userSchema> & { _id: { toString(): string } };
export const User = model('User', userSchema);
