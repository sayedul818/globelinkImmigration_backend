import { Schema, model, type InferSchemaType } from 'mongoose';

/* =====================================================================
   Employee ID cards (CR80, 54 × 85.6 mm, front and back).
   The QR code on the front opens /verify-id/<cardNumber>.
   ===================================================================== */

export const ID_CARD_STATUSES = ['ACTIVE', 'REVOKED'] as const;

const idCardSchema = new Schema(
  {
    cardNumber: { type: String, required: true, unique: true, trim: true, uppercase: true },
    status: { type: String, enum: ID_CARD_STATUSES, default: 'ACTIVE', index: true },
    revokedAt: { type: Date },
    employeeUserId: { type: Schema.Types.ObjectId, ref: 'User', index: true },

    name: { type: String, required: true, trim: true },
    designation: { type: String, required: true, trim: true },
    department: { type: String, trim: true },
    employeeId: { type: String, required: true, trim: true },
    bloodGroup: { type: String, trim: true },
    photoUrl: { type: String, trim: true },
    // Photo framing inside the circle: offset in % of the circle; zoom 1 = whole photo fits.
    photoX: { type: Number, default: 0 },
    photoY: { type: Number, default: 0 },
    photoZoom: { type: Number, default: 1 },
    issueDate: { type: Date, required: true },
    validThru: { type: Date, required: true },

    email: { type: String, trim: true },
    phone: { type: String, trim: true },
    address: { type: String, trim: true },
    website: { type: String, trim: true },
    terms: { type: [String], default: [] },
    signatureUrl: { type: String, trim: true },
    signatureName: { type: String, trim: true },

    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
idCardSchema.index({ createdAt: -1 });

export type IdCardDocument = InferSchemaType<typeof idCardSchema>;
export const IdCard = model('IdCard', idCardSchema);
