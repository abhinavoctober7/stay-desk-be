import mongoose from "mongoose"

// SCHEMA.md §5 `users` — platform and tenant user accounts. `phoneNumber` is
// the login credential, verified via OTP — there is no password_hash (see
// PRD.md §13 and SCHEMA.md §5 "Auth note").
const UserSchema = new mongoose.Schema(
  {
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant", default: null, index: true }, // null for platform-level users
    name: { type: String, trim: true, default: null }, // collected at registration for the owner/Admin; filled in later for other users (e.g. invited teammates)
    phoneNumber: { type: String, required: true, unique: true, index: true, trim: true },
    phoneVerified: { type: Boolean, default: false },
    email: { type: String, lowercase: true, trim: true, unique: true, sparse: true }, // optional, secondary — never used to sign in. No `default: null`: sparse unique indexes only skip documents where the field is absent, not ones storing an explicit null.

    level: { type: String, enum: ["platform", "tenant"], default: "tenant", index: true },
    roles: [{ type: mongoose.Schema.Types.ObjectId, ref: "Role" }],
    propertyIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Property" }],

    status: { type: String, enum: ["active", "disabled"], default: "active", index: true },
    lastLoginAt: { type: Date, default: null },
  },
  { timestamps: true }
)

UserSchema.index({ tenantId: 1, propertyIds: 1 })

export default mongoose.models.User || mongoose.model("User", UserSchema)
