import mongoose from "mongoose"

// SCHEMA.md §4 `properties.tax_config[]` — embedded, small, property-specific.
const TaxConfigSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true }, // "GST", "Service Charge"
    rate: { type: Number, required: true, min: 0 },
    type: { type: String, enum: ["percentage", "flat"], required: true },
  },
  { _id: false }
)

// SCHEMA.md §4 `properties` — hotel properties under a tenant.
const PropertySchema = new mongoose.Schema(
  {
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant", required: true, index: true },
    name: { type: String, required: true, trim: true }, // "ABC Hotel Delhi"

    address: {
      line1: { type: String, trim: true, default: null },
      city: { type: String, trim: true, default: null },
      state: { type: String, trim: true, default: null },
      postalCode: { type: String, trim: true, default: null },
    },

    checkInTime: { type: String, default: null }, // "14:00"
    checkOutTime: { type: String, default: null }, // "11:00"
    currency: { type: String, default: null },
    taxConfig: [TaxConfigSchema],

    // Not in SCHEMA.md §4 — added for Property Settings §8 "Invoice
    // configuration" (PRD.md §4.8). Pre-dates the Invoices module (SCHEMA.md
    // §12); these are just defaults an eventual invoice-generation step
    // would read, not invoices themselves.
    invoiceConfig: {
      numberPrefix: { type: String, trim: true, default: null }, // "INV-"
      startingNumber: { type: Number, default: null, min: 1 },
      footerText: { type: String, trim: true, default: null },
      gstNumber: { type: String, trim: true, uppercase: true, default: null }, // 15-char GSTIN
    },

    status: { type: String, enum: ["active", "inactive"], default: "active" },
  },
  { timestamps: true }
)

PropertySchema.index({ tenantId: 1, status: 1 })

export default mongoose.models.Property || mongoose.model("Property", PropertySchema)
