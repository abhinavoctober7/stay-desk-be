import Guest from "../models/Guest.js"
import { env } from "../config/env.js"

function badRequest(res, error) {
  return res.status(400).json({ error })
}

const AADHAAR_PATTERN = /^\d{12}$/
const PHONE_PATTERN = /^\d{10}$/

// Normalizes "1234 5678 9012" / "1234-5678-9012" style input down to 12
// bare digits before validating — how Aadhaar numbers are usually displayed.
// Required (not optional) — createGuest's only caller (Create Booking's
// guest form) always collects it alongside the scan.
function sanitizeAadhaarNumber(value) {
  const digits = String(value ?? "").replace(/[\s-]/g, "")
  if (!AADHAAR_PATTERN.test(digits)) return { error: "Enter a valid 12-digit Aadhaar number." }
  return { value: digits }
}

// Reservations search-or-create a guest by phone/name rather than picking
// from a fixed list — this powers that typeahead (PRD.md §4.4 "Capture guest
// information and contact details").
export async function searchGuests(req, res) {
  const { search = "" } = req.query
  const query = { tenantId: req.auth.tenantId }

  const term = String(search).trim()
  if (term) {
    const regex = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
    query.$or = [{ name: regex }, { phone: regex }, { email: regex }]
  }

  const guests = await Guest.find(query).sort({ updatedAt: -1 }).limit(20).lean()
  res.json({ guests })
}

export async function getGuest(req, res) {
  const guest = await Guest.findOne({ _id: req.params.id, tenantId: req.auth.tenantId }).lean()
  if (!guest) return res.status(404).json({ error: "Guest not found." })
  res.json({ guest })
}

export async function createGuest(req, res) {
  const { name, email, phone, nationality, address, aadhaarNumber } = req.body ?? {}
  if (!name || String(name).trim().length < 2) return badRequest(res, "Enter a valid guest name.")

  if (!PHONE_PATTERN.test(String(phone ?? "").trim())) return badRequest(res, "Enter a valid 10-digit phone number.")
  if (!address || String(address).trim().length < 5) return badRequest(res, "Enter the guest's address.")

  const aadhaarResult = sanitizeAadhaarNumber(aadhaarNumber)
  if (aadhaarResult.error) return badRequest(res, aadhaarResult.error)

  // multer (guestDocumentUpload.js, .fields()) — req.files.idScanFront/Back
  // are each present only when that side was attached; one document entry
  // per side actually uploaded, same Aadhaar number on both.
  const frontFile = req.files?.idScanFront?.[0]
  const backFile = req.files?.idScanBack?.[0]
  const documents = [frontFile, backFile]
    .map((file, i) => (file ? { side: i === 0 ? "front" : "back", file } : null))
    .filter(Boolean)
    .map(({ side, file }) => ({
      type: "aadhaar",
      number: aadhaarResult.value,
      side,
      fileUrl: `/uploads/guest-documents/${file.filename}`,
    }))
  if (documents.length === 0) {
    documents.push({ type: "aadhaar", number: aadhaarResult.value, fileUrl: null })
  }

  const guest = await Guest.create({
    tenantId: req.auth.tenantId,
    name: String(name).trim(),
    email: email ? String(email).trim().toLowerCase() : null,
    phone: String(phone).trim(),
    nationality: nationality ? String(nationality).trim() : null,
    address: String(address).trim(),
    documents,
  })

  res.json({ guest })
}

// Proxies one Aadhaar card image (front or back) to the n8n workflow that
// extracts name/Aadhaar number/phone/address via GPT-4o Vision — replaces
// the old in-browser tesseract.js OCR. Kept server-side so the n8n webhook
// URL (and whatever auth it needs) never reaches the browser bundle.
export async function scanAadhaarDocument(req, res) {
  if (!env.n8nAadhaarWebhookUrl) {
    return res.status(500).json({ error: "Aadhaar scanning isn't configured on this server." })
  }
  if (!req.file) return badRequest(res, "Attach an image to scan.")

  const forwardForm = new FormData()
  forwardForm.append("image", new Blob([req.file.buffer], { type: req.file.mimetype }), req.file.originalname)
  if (req.body?.side) forwardForm.append("side", String(req.body.side))

  const timeout = AbortSignal.timeout(30_000)
  let n8nResponse
  try {
    n8nResponse = await fetch(env.n8nAadhaarWebhookUrl, { method: "POST", body: forwardForm, signal: timeout })
  } catch (err) {
    console.error("[scanAadhaarDocument] fetch to n8n failed:", err)
    return res.status(502).json({ error: "Couldn't reach the Aadhaar scanning service. Enter the details manually." })
  }

  if (!n8nResponse.ok) {
    const bodyText = await n8nResponse.text().catch(() => "<unreadable>")
    console.error(`[scanAadhaarDocument] n8n responded ${n8nResponse.status}:`, bodyText)
    return res.status(502).json({ error: "The Aadhaar scanning service couldn't read this image. Enter the details manually." })
  }

  let payload
  try {
    payload = await n8nResponse.json()
  } catch {
    return res.status(502).json({ error: "The Aadhaar scanning service returned an unexpected response." })
  }

  const fields = payload?.fields ?? payload ?? {}
  res.json({
    fields: {
      name: fields.name || null,
      aadhaarNumber: fields.aadhaarNumber || null,
      phone: fields.phone || null,
      address: fields.address || null,
    },
  })
}

export async function updateGuest(req, res) {
  const guest = await Guest.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!guest) return res.status(404).json({ error: "Guest not found." })

  const { name, email, phone, nationality, address } = req.body ?? {}
  if (name !== undefined) {
    if (String(name).trim().length < 2) return badRequest(res, "Enter a valid guest name.")
    guest.name = String(name).trim()
  }
  if (email !== undefined) guest.email = email ? String(email).trim().toLowerCase() : null
  if (phone !== undefined) guest.phone = phone ? String(phone).trim() : null
  if (nationality !== undefined) guest.nationality = nationality ? String(nationality).trim() : null
  if (address !== undefined) guest.address = address ? String(address).trim() : null

  await guest.save()
  res.json({ guest })
}
