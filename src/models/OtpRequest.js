import mongoose from "mongoose"

// SCHEMA.md §16 `otp_requests` — ephemeral one-time-password challenges for
// phone-based registration and login. Short-lived by design: a TTL index
// expires documents shortly after `expiresAt`.
const OtpRequestSchema = new mongoose.Schema(
  {
    phoneNumber: { type: String, required: true, index: true },
    codeHash: { type: String, required: true }, // hashed OTP — never stored in plaintext
    channel: { type: String, enum: ["whatsapp", "sms"], required: true },
    purpose: { type: String, enum: ["registration", "login"], required: true },
    attempts: { type: Number, default: 0 }, // failed-verify counter, for lockout
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date, default: null }, // set once verified; prevents replay
  },
  { timestamps: true }
)

OtpRequestSchema.index({ phoneNumber: 1, purpose: 1 })
// TTL index: Mongo auto-deletes each document once its own expiresAt passes.
OtpRequestSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

export default mongoose.models.OtpRequest || mongoose.model("OtpRequest", OtpRequestSchema)
