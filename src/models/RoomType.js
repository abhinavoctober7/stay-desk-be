import mongoose from "mongoose"

// SCHEMA.md §7 `room_types` — room categories per property.
const RoomTypeSchema = new mongoose.Schema(
  {
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant", required: true, index: true },
    propertyId: { type: mongoose.Schema.Types.ObjectId, ref: "Property", required: true, index: true },
    name: { type: String, required: true, trim: true }, // "Deluxe", "Suite"
    basePrice: { type: Number, default: null, min: 0 },
    maxOccupancy: { type: Number, default: null, min: 1 },
    maxChildOccupancy: { type: Number, default: null, min: 0 },
    amenities: [{ type: String, trim: true }], // "AC", "WiFi", "TV"
    description: { type: String, trim: true, default: null },
    status: { type: String, enum: ["active", "inactive"], default: "active" },
  },
  { timestamps: true }
)

RoomTypeSchema.index({ tenantId: 1, propertyId: 1 })

export default mongoose.models.RoomType || mongoose.model("RoomType", RoomTypeSchema)
