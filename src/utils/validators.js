// Mirrors the patterns in frontend/src/lib/validators.js so client and server
// agree on what a valid phone/slug/OTP code looks like.
export const patterns = {
  slug: /^[a-z0-9]+(-[a-z0-9]+)*$/,
  otp: /^\d{6}$/,
}

export function normalizePhone(phone) {
  return String(phone ?? "").replace(/\D/g, "")
}

export function isValidPhone(phone) {
  const digits = normalizePhone(phone)
  return digits.length >= 7 && digits.length <= 15
}
