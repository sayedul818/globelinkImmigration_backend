import { Schema, model, type InferSchemaType } from 'mongoose';

export const USER_ROLES = ['SUPER_ADMIN', 'CEO', 'MANAGING_DIRECTOR', 'HR_MANAGER', 'EDUCATION_MANAGER', 'SENIOR_EDUCATION_COUNSELLOR', 'EDUCATION_COUNSELLOR', 'VISA_OFFICER', 'ACCOUNTANT', 'MARKETING_MANAGER', 'SUPPORT_AGENT', 'CUSTOMER'] as const;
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
    lastName: { type: String, required: true, trim: true },
    role: { type: String, required: true, enum: USER_ROLES },
    isActive: { type: Boolean, default: true },
    // Portal (CUSTOMER) accounts: the student file this login belongs to, if any.
    studentId: { type: Schema.Types.ObjectId, ref: 'Student' },
    // Set when staff issue a temporary password; the portal asks for a new one.
    mustChangePassword: { type: Boolean, default: false },
    hrProfile: { type: hrProfileSchema },
    deactivatedAt: { type: Date },
  },
  { timestamps: true },
);

export type UserDocument = InferSchemaType<typeof userSchema> & { _id: { toString(): string } };
export const User = model('User', userSchema);
