import fs from "fs"
import path from "path"
import Property from "../models/Property.js"
import { uploadLogo, UPLOADS_DIR } from "../middleware/upload.js"

function badRequest(res, error) {
  return res.status(400).json({ error })
}

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/ // "HH:MM", 24-hour

function isValidTime(value) {
  return !value || TIME_PATTERN.test(value)
}

const TAX_TYPES = ["percentage", "flat"]

// Validates and normalizes the tax_config[] array (SCHEMA.md §4). Returns
// { error } on the first bad entry, or { value } with rate coerced to Number.
function sanitizeTaxConfig(taxConfig) {
  if (taxConfig == null) return { value: [] }
  if (!Array.isArray(taxConfig)) return { error: "Invalid tax configuration." }

  const value = []
  for (const entry of taxConfig) {
    const name = String(entry?.name ?? "").trim()
    const rate = Number(entry?.rate)
    const type = entry?.type

    if (!name) return { error: "Enter a name for every tax." }
    if (!Number.isFinite(rate) || rate < 0) return { error: "Enter a valid tax rate." }
    if (!TAX_TYPES.includes(type)) return { error: "Select a valid tax type." }

    value.push({ name, rate, type })
  }
  return { value }
}

// Tenant-scoped: every query/create is pinned to req.auth.tenantId (from the
// session JWT) so one tenant can never see or create another's properties.

export async function listProperties(req, res) {
  const properties = await Property.find({ tenantId: req.auth.tenantId, status: "active" })
    .select("name status createdAt")
    .sort({ createdAt: 1 })
    .lean()

  res.json({ properties })
}

export async function createProperty(req, res) {
  const { name } = req.body ?? {}
  if (!name || String(name).trim().length < 2) return badRequest(res, "Enter a valid property name.")

  const property = await Property.create({
    tenantId: req.auth.tenantId,
    name: String(name).trim(),
  })

  res.json({ property: { id: property._id, name: property.name, status: property.status } })
}

export async function getProperty(req, res) {
  const property = await Property.findOne({ _id: req.params.id, tenantId: req.auth.tenantId }).lean()
  if (!property) return res.status(404).json({ error: "Property not found." })
  res.json({ property })
}

const CANCELLATION_POLICY_MAX_LENGTH = 2000
const INVOICE_FOOTER_MAX_LENGTH = 2000
const INVOICE_PREFIX_MAX_LENGTH = 20
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/

function isValidHexColor(value) {
  return !value || HEX_COLOR_PATTERN.test(value)
}

// Validates the invoice_config sub-object (not in SCHEMA.md §4 proper — see
// the comment on Property.invoiceConfig). Returns { error } or { value }.
function sanitizeInvoiceConfig(invoiceConfig) {
  const numberPrefix = invoiceConfig?.numberPrefix ? String(invoiceConfig.numberPrefix).trim() : null
  if (numberPrefix && numberPrefix.length > INVOICE_PREFIX_MAX_LENGTH) {
    return { error: `Invoice prefix must be ${INVOICE_PREFIX_MAX_LENGTH} characters or fewer.` }
  }

  let startingNumber = null
  if (invoiceConfig?.startingNumber !== "" && invoiceConfig?.startingNumber != null) {
    startingNumber = Number(invoiceConfig.startingNumber)
    if (!Number.isFinite(startingNumber) || !Number.isInteger(startingNumber) || startingNumber < 1) {
      return { error: "Enter a valid starting invoice number (a positive whole number)." }
    }
  }

  const footerText = invoiceConfig?.footerText ? String(invoiceConfig.footerText).trim() : null
  if (footerText && footerText.length > INVOICE_FOOTER_MAX_LENGTH) {
    return { error: `Invoice footer must be ${INVOICE_FOOTER_MAX_LENGTH} characters or fewer.` }
  }

  return { value: { numberPrefix, startingNumber, footerText } }
}

const PAYMENT_METHOD_KEYS = ["cash", "card", "upi", "bankTransfer", "cheque"]
const NOTIFICATION_KEYS = ["newReservation", "cancellation", "checkInReminder", "checkOutReminder", "paymentReceived"]

// Coerces a flat sub-object to booleans, ignoring unknown keys — used for
// payment_methods ("which methods accepted", not gateway credentials) and
// notification_preferences ("which events", not channel/sending config).
function sanitizeBooleanMap(keys, obj) {
  const value = {}
  for (const key of keys) value[key] = Boolean(obj?.[key])
  return value
}

// Property info & contact details (PRD.md §4.8, items 1, 2, 4, 5, 7, 8, 9 &
// 10 — info/contact, check-in/check-out timings, tax configuration,
// cancellation policy, branding color, invoice configuration, payment
// methods, notification preferences). Logo upload is a separate endpoint
// below (it's multipart, not JSON). Room management is separate too (its
// own collections).
export async function updateProperty(req, res) {
  const property = await Property.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!property) return res.status(404).json({ error: "Property not found." })

  const {
    name,
    contactEmail,
    contactPhone,
    address,
    checkInTime,
    checkOutTime,
    taxConfig,
    cancellationPolicy,
    primaryColor,
    invoiceConfig,
    paymentMethods,
    notificationPreferences,
  } = req.body ?? {}
  if (!name || String(name).trim().length < 2) return badRequest(res, "Enter a valid property name.")
  if (!isValidTime(checkInTime)) return badRequest(res, "Enter a valid check-in time.")
  if (!isValidTime(checkOutTime)) return badRequest(res, "Enter a valid check-out time.")
  if (cancellationPolicy && String(cancellationPolicy).length > CANCELLATION_POLICY_MAX_LENGTH) {
    return badRequest(res, `Cancellation policy must be ${CANCELLATION_POLICY_MAX_LENGTH} characters or fewer.`)
  }
  if (!isValidHexColor(primaryColor)) return badRequest(res, "Enter a valid color (e.g. #D97757).")

  const taxResult = sanitizeTaxConfig(taxConfig)
  if (taxResult.error) return badRequest(res, taxResult.error)

  const invoiceResult = sanitizeInvoiceConfig(invoiceConfig)
  if (invoiceResult.error) return badRequest(res, invoiceResult.error)

  property.name = String(name).trim()
  property.contactEmail = contactEmail ? String(contactEmail).trim().toLowerCase() : null
  property.contactPhone = contactPhone ? String(contactPhone).trim() : null
  property.address = {
    line1: address?.line1?.trim() || null,
    line2: address?.line2?.trim() || null,
    city: address?.city?.trim() || null,
    state: address?.state?.trim() || null,
    country: address?.country?.trim() || null,
    postalCode: address?.postalCode?.trim() || null,
  }
  property.checkInTime = checkInTime || null
  property.checkOutTime = checkOutTime || null
  property.taxConfig = taxResult.value
  property.cancellationPolicy = cancellationPolicy ? String(cancellationPolicy).trim() : null
  property.branding = {
    logoUrl: property.branding?.logoUrl ?? null,
    primaryColor: primaryColor || null,
  }
  property.invoiceConfig = invoiceResult.value
  property.paymentMethods = sanitizeBooleanMap(PAYMENT_METHOD_KEYS, paymentMethods)
  property.notificationPreferences = sanitizeBooleanMap(NOTIFICATION_KEYS, notificationPreferences)

  await property.save()
  res.json({ property })
}

function runMulter(req, res) {
  return new Promise((resolve, reject) => {
    uploadLogo(req, res, (err) => (err ? reject(err) : resolve()))
  })
}

// Deletes the file behind a `/uploads/...` URL, best-effort (ignores errors —
// e.g. the file was already removed, or this is a dev DB with stale paths).
function deleteUploadedFile(logoUrl) {
  if (!logoUrl) return
  fs.unlink(path.join(UPLOADS_DIR, logoUrl.replace(/^\/uploads\//, "")), () => {})
}

export async function uploadPropertyLogo(req, res) {
  const property = await Property.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!property) return res.status(404).json({ error: "Property not found." })

  try {
    await runMulter(req, res)
  } catch (err) {
    return badRequest(res, err.message || "Upload failed.")
  }
  if (!req.file) return badRequest(res, "No file uploaded.")

  deleteUploadedFile(property.branding?.logoUrl)
  property.branding = {
    logoUrl: `/uploads/logos/${req.file.filename}`,
    primaryColor: property.branding?.primaryColor ?? null,
  }
  await property.save()
  res.json({ property })
}

export async function removePropertyLogo(req, res) {
  const property = await Property.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!property) return res.status(404).json({ error: "Property not found." })

  deleteUploadedFile(property.branding?.logoUrl)
  property.branding = { logoUrl: null, primaryColor: property.branding?.primaryColor ?? null }
  await property.save()
  res.json({ property })
}
