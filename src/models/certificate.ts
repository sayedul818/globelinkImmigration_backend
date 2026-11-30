import { Schema, model, type InferSchemaType } from 'mongoose';

/* =====================================================================
   Internship completion certificates.
   Each certificate has a unique public ID (e.g. GI-INT-2026-001) that the
   QR code on the certificate points to: /verify-certificate/<id>.
   ===================================================================== */

export const CERTIFICATE_STATUSES = ['VALID', 'REVOKED'] as const;
export const CERTIFICATE_ALIGNMENTS = ['center', 'justify', 'left'] as const;

const signatorySchema = new Schema(
  {
    name: { type: String, trim: true },
    designation: { type: String, trim: true },
    signatureUrl: { type: String, trim: true },
  },
  { _id: false },
);

const certificateSchema = new Schema(
  {
    certificateId: { type: String, required: true, unique: true, trim: true, uppercase: true },
    status: { type: String, enum: CERTIFICATE_STATUSES, default: 'VALID', index: true },
    revokedAt: { type: Date },
    revokeReason: { type: String, trim: true },

    // Student
    studentName: { type: String, required: true, trim: true },
    registrationNumber: { type: String, trim: true },
    position: { type: String, required: true, trim: true },
    department: { type: String, required: true, trim: true },
    duration: { type: String, required: true, trim: true },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    issueDate: { type: Date, required: true },

    // Wording (the body is a template: {name}, {duration}, {position}, ... are filled in)
    title: { type: String, required: true, trim: true },
    subtitle: { type: String, trim: true },
    presentedLine: { type: String, trim: true },
    body: { type: String, required: true, trim: true },
    achievement: { type: String, trim: true },

    // Signatures, seal and logo
    signatories: { type: [signatorySchema], default: [] },
    showSeal: { type: Boolean, default: true },
    sealUrl: { type: String, trim: true },
    logoUrl: { type: String, trim: true },

    // Layout options
    style: {
      titleSize: { type: Number, default: 54 },
      nameSize: { type: Number, default: 58 },
      bodySize: { type: Number, default: 16 },
      align: { type: String, enum: CERTIFICATE_ALIGNMENTS, default: 'center' },
    },

    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
certificateSchema.index({ studentName: 1 });
certificateSchema.index({ createdAt: -1 });

export type CertificateDocument = InferSchemaType<typeof certificateSchema>;
export const Certificate = model('Certificate', certificateSchema);
