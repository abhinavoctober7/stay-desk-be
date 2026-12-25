import mongoose from "mongoose"

// SCHEMA.md §9 `guests` — guest profiles, reusable across reservations.
const GuestSchema = new mongoose.Schema(
  {
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant", required: true, index: true },
    name: { type: String, required: true, trim: true },
    email: { type: String, trim: true, lowercase: true, default: null },
    phone: { type: String, trim: true, default: null },
    nationality: { type: String, trim: true, default: null },
    address: { type: String, trim: true, default: null },
    documents: [
      {
        type: { type: String, enum: ["passport", "national_id", "driving_license", "aadhaar"], required: true },
        number: { type: String, trim: true, required: true },
        issuingCountry: { type: String, trim: true, default: null },
        fileUrl: { type: String, default: null },
        // Aadhaar scans come in a front (photo/name/DOB) and back (address/QR)
        // pair — one document entry per side uploaded, sharing the same number.
        side: { type: String, enum: ["front", "back"], default: null },
        verified: { type: Boolean, default: false },
      },
    ],
  },
  { timestamps: true }
)

GuestSchema.index({ tenantId: 1, phone: 1 })
GuestSchema.index({ tenantId: 1, email: 1 })

export default mongoose.models.Guest || mongoose.model("Guest", GuestSchema)
