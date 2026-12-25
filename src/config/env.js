import "dotenv/config"

// Fail fast at startup rather than throwing a confusing error deep inside a
// request handler the first time a secret is read.
function required(name) {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  isProduction: process.env.NODE_ENV === "production",
  port: Number(process.env.PORT) || 4000,
  mongodbUri: process.env.USE_MEMORY_DB === "true" ? null : required("MONGODB_URI"),
  useMemoryDb: process.env.USE_MEMORY_DB === "true",
  jwtSecret: required("JWT_SECRET"),
  clientOrigins: (process.env.CLIENT_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean),
  devTestPhone: process.env.DEV_TEST_PHONE || null,
  devTestOtp: process.env.DEV_TEST_OTP || null,
  // n8n workflow (GPT-4o Vision) that extracts name/Aadhaar number/phone/
  // address from an Aadhaar card image — see guest.controller.js
  // scanAadhaarDocument. Optional: unset simply disables that one endpoint
  // rather than failing startup.
  n8nAadhaarWebhookUrl: process.env.N8N_AADHAAR_WEBHOOK_URL || null,
}
