import { Schema, model, type InferSchemaType } from 'mongoose';

/* =====================================================================
   HR letters on the Globelink letterhead:
   - NOC: No Objection Certificate for an employee's travel.
   - COVER_LETTER: the employee's visa cover letter to an embassy.
   - OFFER_LETTER: an offer of employment (several A4 pages).
   The letter text is a template ({name}, {passport}, {from}, ...) that is
   filled with the fields below when the letter is shown or printed.
   ===================================================================== */

export const HR_LETTER_TYPES = ['NOC', 'COVER_LETTER', 'OFFER_LETTER'] as const;
export const HR_LETTER_GENDERS = ['MALE', 'FEMALE'] as const;

const hrLetterSchema = new Schema(
  {
    type: { type: String, enum: HR_LETTER_TYPES, required: true, index: true },
    refNumber: { type: String, required: true, unique: true, trim: true },
    letterDate: { type: Date, required: true },

    // Employee
    personName: { type: String, required: true, trim: true },
    gender: { type: String, enum: HR_LETTER_GENDERS, default: 'MALE' },
    relation: { type: String, trim: true },
    guardianName: { type: String, trim: true },
    passportNo: { type: String, trim: true },
    nid: { type: String, trim: true },
    employeeId: { type: String, trim: true },
    employmentType: { type: String, trim: true },
    designation: { type: String, trim: true },
    department: { type: String, trim: true },
    joiningDate: { type: Date },
    salary: { type: String, trim: true },
    mobile: { type: String, trim: true },
    email: { type: String, trim: true },

    // Travel
    country: { type: String, trim: true },
    visaType: { type: String, trim: true },
    purpose: { type: String, trim: true },
    places: { type: String, trim: true },
    travelFrom: { type: Date },
    travelTo: { type: Date },
    resumeDate: { type: Date },

    // Offer letter
    honorific: { type: String, trim: true },
    reportingTo: { type: String, trim: true },
    workLocation: { type: String, trim: true },
    workingDays: { type: String, trim: true },
    workingHours: { type: String, trim: true },
    weeklyHoliday: { type: String, trim: true },
    salaryWords: { type: String, trim: true },
    probation: { type: String, trim: true },
    responsibilities: { type: String, trim: true },
    showAcceptance: { type: Boolean, default: true },
    applicationId: { type: Schema.Types.ObjectId, ref: 'JobApplication' },

    // Letter wording
    title: { type: String, trim: true },
    subtitle: { type: String, trim: true },
    recipient: { type: String, trim: true },
    subject: { type: String, trim: true },
    salutation: { type: String, trim: true },
    body: { type: String, required: true, trim: true },
    closing: { type: String, trim: true },
    showTable: { type: Boolean, default: true },

    // Signature
    signatoryName: { type: String, trim: true },
    signatoryDesignation: { type: String, trim: true },
    signatoryOrganisation: { type: String, trim: true },
    signatureUrl: { type: String, trim: true },

    fontSize: { type: Number, default: 13.5 },

    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
hrLetterSchema.index({ type: 1, createdAt: -1 });
hrLetterSchema.index({ personName: 1 });

export type HrLetterDocument = InferSchemaType<typeof hrLetterSchema>;
export const HrLetter = model('HrLetter', hrLetterSchema);
