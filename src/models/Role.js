import mongoose from "mongoose"

// SCHEMA.md §6 `roles` — module-level permissions, scoped per tenant.
// Module keys match frontend/src/pages/*.jsx.
export const MODULES = [
  "dashboard",
  "roomStatus",
  "stayCalendar",
  "reservations",
  "guestCheckInOut",
  "billing",
  "usersRoles",
  "propertySettings",
]

const PermissionSchema = new mongoose.Schema(
  {
    module: { type: String, enum: MODULES, required: true },
    canView: { type: Boolean, default: false },
    canCreate: { type: Boolean, default: false },
    canEdit: { type: Boolean, default: false },
    canDelete: { type: Boolean, default: false },
  },
  { _id: false }
)

const RoleSchema = new mongoose.Schema(
  {
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant", required: true, index: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true, default: null },
    isSystemRole: { type: Boolean, default: false },
    permissions: [PermissionSchema],
    status: { type: String, enum: ["active", "disabled"], default: "active" },
  },
  { timestamps: true }
)

RoleSchema.index({ tenantId: 1, name: 1 }, { unique: true })

// Full view/create/edit/delete access to every module — the registering
// owner's role (see auth.controller.js registerVerifyOtp).
export function fullPermissions() {
  return MODULES.map((module) => ({ module, canView: true, canCreate: true, canEdit: true, canDelete: true }))
}

export default mongoose.models.Role || mongoose.model("Role", RoleSchema)
