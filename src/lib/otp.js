import bcrypt from "bcryptjs"
import { randomInt } from "crypto"
import OtpRequest from "../models/OtpRequest.js"
import { env } from "../config/env.js"

const OTP_LENGTH = 6
const OTP_TTL_MS = 5 * 60 * 1000 // 5 minutes
const MAX_ATTEMPTS = 5

function generateCode(phoneNumber, purpose) {
  // Dev convenience: registration always gets a fixed code (any phone number),
  // and a fixed test number always gets a fixed code too — so the flow can be
  // exercised without a real WhatsApp/SMS provider wired up.
  if (!env.isProduction && purpose === "registration") return env.devTestOtp || "123456"
  if (!env.isProduction && env.devTestPhone && phoneNumber === env.devTestPhone) {
    return env.devTestOtp
  }
  return String(randomInt(100000, 1000000))
}

// Sends (dev: logs) a fresh OTP for `phoneNumber`/`purpose`, replacing any
// previous unconsumed code for that pair — only the latest code is ever valid.
export async function sendOtp({ phoneNumber, channel, purpose }) {
  const code = generateCode(phoneNumber, purpose)
  const codeHash = await bcrypt.hash(code, 10)

  await OtpRequest.deleteMany({ phoneNumber, purpose })
  await OtpRequest.create({
    phoneNumber,
    codeHash,
    channel,
    purpose,
    expiresAt: new Date(Date.now() + OTP_TTL_MS),
  })

  // TODO: integrate a real WhatsApp Business API / SMS provider. Until then,
  // the code is just logged so the flow is testable end-to-end locally.
  if (!env.isProduction) {
    console.log(`\n[OTP] via ${channel} to ${phoneNumber} -> ${code}\n`)
  }
}

// Verifies `code` against the latest unconsumed, unexpired OTP for
// phoneNumber/purpose. Returns { ok: true } or { ok: false, error }.
export async function verifyOtp({ phoneNumber, purpose, code }) {
  const record = await OtpRequest.findOne({
    phoneNumber,
    purpose,
    consumedAt: null,
    expiresAt: { $gt: new Date() },
  }).sort({ createdAt: -1 })

  if (!record) return { ok: false, error: "Invalid or expired code." }

  if (record.attempts >= MAX_ATTEMPTS) {
    await OtpRequest.deleteOne({ _id: record._id })
    return { ok: false, error: "Too many attempts. Request a new code." }
  }

  const matches = await bcrypt.compare(code, record.codeHash)
  if (!matches) {
    record.attempts += 1
    await record.save()
    return { ok: false, error: "Invalid or expired code." }
  }

  record.consumedAt = new Date()
  await record.save()
  return { ok: true }
}

export const OTP_CODE_LENGTH = OTP_LENGTH
