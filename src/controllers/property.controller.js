import Property from "../models/Property.js"

function badRequest(res, error) {
  return res.status(400).json({ error })
}

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/ // "HH:MM", 24-hour

function isValidTime(value) {
  return !value || TIME_PATTERN.test(value)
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

const INVOICE_FOOTER_MAX_LENGTH = 2000
const INVOICE_PREFIX_MAX_LENGTH = 20
const INVOICE_PREFIX_PATTERN = /^[A-Za-z0-9-]+$/ // e.g. "INV-" — letters, numbers, hyphens only
const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/

// Validates the invoice_config sub-object (not in SCHEMA.md §4 proper — see
// the comment on Property.invoiceConfig). Returns { error } or { value }.
function sanitizeInvoiceConfig(invoiceConfig) {
  const numberPrefix = invoiceConfig?.numberPrefix ? String(invoiceConfig.numberPrefix).trim() : null
  if (numberPrefix && numberPrefix.length > INVOICE_PREFIX_MAX_LENGTH) {
    return { error: `Invoice prefix must be ${INVOICE_PREFIX_MAX_LENGTH} characters or fewer.` }
  }
  if (numberPrefix && !INVOICE_PREFIX_PATTERN.test(numberPrefix)) {
    return { error: "Invoice prefix may only contain letters, numbers and hyphens." }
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

  const gstNumber = invoiceConfig?.gstNumber ? String(invoiceConfig.gstNumber).trim().toUpperCase() : null
  if (gstNumber && !GSTIN_PATTERN.test(gstNumber)) {
    return { error: "Enter a valid GST number (15-character GSTIN)." }
  }

  return { value: { numberPrefix, startingNumber, footerText, gstNumber } }
}

// Property info & contact details (PRD.md §4.8, items 1, 2, 5 & 8 —
// info/contact, check-in/check-out timings, cancellation policy, invoice
// configuration). Room management is separate (its own collections).
export async function updateProperty(req, res) {
  const property = await Property.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!property) return res.status(404).json({ error: "Property not found." })

  const { name, address, checkInTime, checkOutTime, invoiceConfig } = req.body ?? {}
  if (!name || String(name).trim().length < 2) return badRequest(res, "Enter a valid property name.")
  if (!isValidTime(checkInTime)) return badRequest(res, "Enter a valid check-in time.")
  if (!isValidTime(checkOutTime)) return badRequest(res, "Enter a valid check-out time.")

  const invoiceResult = sanitizeInvoiceConfig(invoiceConfig)
  if (invoiceResult.error) return badRequest(res, invoiceResult.error)

  property.name = String(name).trim()
  property.address = {
    line1: address?.line1?.trim() || null,
    city: address?.city?.trim() || null,
    state: address?.state?.trim() || null,
    postalCode: address?.postalCode?.trim() || null,
  }
  property.checkInTime = checkInTime || null
  property.checkOutTime = checkOutTime || null
  property.invoiceConfig = invoiceResult.value

  await property.save()
  res.json({ property })
}
