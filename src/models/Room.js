import mongoose from "mongoose"

// SCHEMA.md §8 `rooms` — individual rooms within a property.
const RoomSchema = new mongoose.Schema(
  {
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant", required: true, index: true },
    propertyId: { type: mongoose.Schema.Types.ObjectId, ref: "Property", required: true, index: true },
    roomTypeId: { type: mongoose.Schema.Types.ObjectId, ref: "RoomType", required: true },
    roomNumber: { type: String, required: true, trim: true }, // unique within property
    floor: { type: String, trim: true, default: null },
    capacity: { type: Number, default: null, min: 1 },
    amenities: [{ type: String, trim: true }], // override/addition to the room type's amenities
    housekeepingStatus: {
      type: String,
      enum: ["available", "occupied", "dirty", "clean", "maintenance"],
      default: "available",
    },
    status: { type: String, enum: ["active", "inactive"], default: "active" },
  },
  { timestamps: true }
)

RoomSchema.index({ tenantId: 1, propertyId: 1, roomNumber: 1 }, { unique: true })
RoomSchema.index({ propertyId: 1, housekeepingStatus: 1 })

export default mongoose.models.Room || mongoose.model("Room", RoomSchema)
