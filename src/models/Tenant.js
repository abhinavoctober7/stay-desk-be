import mongoose from "mongoose"

// SCHEMA.md §1 `tenants` — hotel business accounts, root of the tenant hierarchy.
const TenantSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true }, // "ABC Hotel"
    ownerUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    status: { type: String, enum: ["active", "suspended", "disabled"], default: "active" },

    contactPhone: { type: String, required: true, trim: true },
    contactEmail: { type: String, lowercase: true, trim: true, default: null },

    billingAddress: {
      line1: { type: String, trim: true, default: null },
      line2: { type: String, trim: true, default: null },
      city: { type: String, trim: true, default: null },
      state: { type: String, trim: true, default: null },
      country: { type: String, trim: true, default: null },
      postalCode: { type: String, trim: true, default: null },
    },

    settings: {
      defaultCurrency: { type: String, default: null },
      defaultTimezone: { type: String, default: null },
    },
  },
  { timestamps: true }
)

export default mongoose.models.Tenant || mongoose.model("Tenant", TenantSchema)
