import Tenant from "../models/Tenant.js"
import User from "../models/User.js"
import Role, { fullPermissions } from "../models/Role.js"
import { sendOtp, verifyOtp } from "../lib/otp.js"
import { issueSession, clearAuthCookie } from "../lib/auth.js"
import { patterns, isValidPhone, normalizePhone } from "../utils/validators.js"

const CHANNELS = ["whatsapp", "sms"]

function badRequest(res, error) {
  return res.status(400).json({ error })
}

// ───────────────────────── Registration ─────────────────────────
// PRD.md §6 Workflow 1: "Register Business → Create Tenant → Create Owner
// Account → Verify Owner Phone via OTP". Self-service sign-up: the tenant +
// owner user don't exist yet, so send-otp/verify-otp here also create them.

export async function registerSendOtp(req, res) {
  const { ownerName, name, contactPhone, channel } = req.body ?? {}

  if (!ownerName || String(ownerName).trim().length < 2) return badRequest(res, "Enter the Admin's name.")
  if (!name || String(name).trim().length < 2) return badRequest(res, "Enter a valid property name.")
  if (!isValidPhone(contactPhone)) return badRequest(res, "Enter a valid phone number.")
  if (!CHANNELS.includes(channel)) return badRequest(res, "Choose WhatsApp or SMS.")

  const phoneNumber = normalizePhone(contactPhone)

  const existingPhone = await User.findOne({ phoneNumber }).select("_id").lean()
  if (existingPhone) return badRequest(res, "An account with this phone number already exists. Try signing in instead.")

  await sendOtp({ phoneNumber, channel, purpose: "registration" })
  res.json({ ok: true })
}

export async function registerVerifyOtp(req, res) {
  const { ownerName, name, contactPhone, otp } = req.body ?? {}

  if (!ownerName || String(ownerName).trim().length < 2) return badRequest(res, "Enter the Admin's name.")
  if (!name || String(name).trim().length < 2) return badRequest(res, "Enter a valid property name.")
  if (!isValidPhone(contactPhone)) return badRequest(res, "Enter a valid phone number.")
  if (!otp || !patterns.otp.test(otp)) return badRequest(res, "Enter the complete 6-digit code.")

  const phoneNumber = normalizePhone(contactPhone)

  const result = await verifyOtp({ phoneNumber, purpose: "registration", code: otp })
  if (!result.ok) return badRequest(res, result.error)

  // Re-check uniqueness at the moment of creation (a slow typist could lose a
  // race to someone else registering the same phone in the meantime).
  const existingPhone = await User.findOne({ phoneNumber }).select("_id").lean()
  if (existingPhone) return badRequest(res, "An account with this phone number already exists. Try signing in instead.")

  const user = await User.create({
    phoneNumber,
    phoneVerified: true,
    name: String(ownerName).trim(),
    level: "tenant",
    status: "active",
    lastLoginAt: new Date(),
  })

  const tenant = await Tenant.create({
    name,
    contactPhone: phoneNumber,
    ownerUserId: user._id,
    status: "active",
  })

  // The registering user owns this tenant outright: full permissions, every
  // module. propertyIds stays empty — an Admin isn't scoped to specific
  // properties, they implicitly see every property under their tenant.
  const adminRole = await Role.create({
    tenantId: tenant._id,
    name: "Admin",
    description: "Full access to every module across all properties in this tenant.",
    isSystemRole: true,
    permissions: fullPermissions(),
  })

  user.tenantId = tenant._id
  user.roles = [adminRole._id]
  await user.save()

  await issueSession(res, { phone: phoneNumber })

  res.json({
    ok: true,
    tenant: { id: tenant._id, name: tenant.name },
    user: { id: user._id, phone: user.phoneNumber },
  })
}

// ───────────────────────── Login ─────────────────────────
// Unlike registration, the user must already exist.

export async function loginSendOtp(req, res) {
  const { phone, channel } = req.body ?? {}

  if (!isValidPhone(phone)) return badRequest(res, "Enter a valid phone number.")
  if (!CHANNELS.includes(channel)) return badRequest(res, "Choose WhatsApp or SMS.")

  const phoneNumber = normalizePhone(phone)
  const user = await User.findOne({ phoneNumber }).select("_id status").lean()
  if (!user) return badRequest(res, "No account found with this phone number.")
  if (user.status !== "active") return badRequest(res, "This account is disabled. Contact your administrator.")

  await sendOtp({ phoneNumber, channel, purpose: "login" })
  res.json({ ok: true })
}

export async function loginVerifyOtp(req, res) {
  const { phone, otp } = req.body ?? {}

  if (!isValidPhone(phone)) return badRequest(res, "Enter a valid phone number.")
  if (!otp || !patterns.otp.test(otp)) return badRequest(res, "Enter the complete 6-digit code.")

  const phoneNumber = normalizePhone(phone)
  const result = await verifyOtp({ phoneNumber, purpose: "login", code: otp })
  if (!result.ok) return badRequest(res, result.error)

  const user = await User.findOneAndUpdate(
    { phoneNumber },
    { $set: { lastLoginAt: new Date(), phoneVerified: true } },
    { new: true }
  )
  if (!user) return badRequest(res, "No account found with this phone number.")

  await issueSession(res, { phone: phoneNumber })

  res.json({ ok: true, user: { id: user._id, phone: user.phoneNumber } })
}

// ───────────────────────── Session lifecycle ─────────────────────────

// Logout: just clear the session cookie. There's no server-side token to
// revoke — the JWT remains technically valid until it expires, which is the
// accepted tradeoff of a single-token (no refresh/rotation) design.
export async function logout(req, res) {
  clearAuthCookie(res)
  res.json({ ok: true })
}

// Signed-in identity for the current session — used by the frontend to
// restore state on page load/refresh. `requireAuth` has already verified the
// access token and attached its claims as req.auth.
export async function me(req, res) {
  const user = await User.findOne({ phoneNumber: req.auth.phone })
    .select("-__v")
    .populate("roles", "name")
    .lean()
  if (!user) return res.status(401).json({ error: "Unauthorized" })

  let tenant = null
  if (user.tenantId) {
    tenant = await Tenant.findById(user.tenantId).select("name status").lean()
  }

  res.json({
    user: {
      id: user._id,
      phone: user.phoneNumber,
      name: user.name,
      level: user.level,
      status: user.status,
      roles: user.roles?.map((r) => r.name) ?? [],
    },
    tenant,
  })
}
