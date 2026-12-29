import Guest from "../models/Guest.js"
import { env } from "../config/env.js"

function badRequest(res, error) {
  return res.status(400).json({ error })
}

const AADHAAR_PATTERN = /^\d{12}$/
const PHONE_PATTERN = /^\d{10}$/

// Normalizes "1234 5678 9012" / "1234-5678-9012" style input down to 12
// bare digits before validating — how Aadhaar numbers are usually displayed.
// Optional — only the main guest's form requires it; additional guests
// (Create Booking Step 3) can be created with just a name.
function sanitizeAadhaarNumber(value) {
  const digits = String(value ?? "").replace(/[\s-]/g, "")
  if (!digits) return { value: null }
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

// Create Booking's Aadhaar scan step calls this right after OCR extracts an
// Aadhaar number — an Aadhaar card never prints a phone number, but a
// returning guest (stayed before, already has a Guest record on file) does
// have one on file already. Exact 12-digit match only, since name alone is
// too likely to collide across guests; returns the most recently updated
// match if more than one somehow shares a number.
export async function findGuestByAadhaar(req, res) {
  const digits = String(req.query.aadhaarNumber ?? "").replace(/\D/g, "")
  if (!AADHAAR_PATTERN.test(digits)) return res.json({ guest: null })

  const guest = await Guest.findOne({
    tenantId: req.auth.tenantId,
    documents: { $elemMatch: { type: "aadhaar", number: digits } },
  })
    .sort({ updatedAt: -1 })
    .lean()

  res.json({ guest: guest ?? null })
}

export async function createGuest(req, res) {
  const { name, email, phone, nationality, address, aadhaarNumber } = req.body ?? {}
  if (!name || String(name).trim().length < 2) return badRequest(res, "Enter a valid guest name.")

  // Only name is required — the main guest's own form still enforces the
  // rest client-side, but additional guests (Create Booking Step 3) can be
  // saved with just a name, so each of these only validates format when a
  // value is actually present.
  const phoneTrimmed = String(phone ?? "").trim()
  if (phoneTrimmed && !PHONE_PATTERN.test(phoneTrimmed)) return badRequest(res, "Enter a valid 10-digit phone number.")

  const addressTrimmed = String(address ?? "").trim()
  if (addressTrimmed && addressTrimmed.length < 5) return badRequest(res, "Enter the guest's address.")

  const aadhaarResult = sanitizeAadhaarNumber(aadhaarNumber)
  if (aadhaarResult.error) return badRequest(res, aadhaarResult.error)

  // multer (guestDocumentUpload.js, .fields()) — req.files.idScanFront/Back
  // are each present only when that side was attached; one document entry
  // per side actually uploaded, same Aadhaar number on both. No Aadhaar
  // number at all means no documents, scanned or not.
  const frontFile = req.files?.idScanFront?.[0]
  const backFile = req.files?.idScanBack?.[0]
  const documents = aadhaarResult.value
    ? [frontFile, backFile]
        .map((file, i) => (file ? { side: i === 0 ? "front" : "back", file } : null))
        .filter(Boolean)
        .map(({ side, file }) => ({
          type: "aadhaar",
          number: aadhaarResult.value,
          side,
          fileUrl: `/uploads/guest-documents/${file.filename}`,
        }))
    : []
  if (aadhaarResult.value && documents.length === 0) {
    documents.push({ type: "aadhaar", number: aadhaarResult.value, fileUrl: null })
  }

  const guest = await Guest.create({
    tenantId: req.auth.tenantId,
    name: String(name).trim(),
    email: email ? String(email).trim().toLowerCase() : null,
    phone: phoneTrimmed || null,
    nationality: nationality ? String(nationality).trim() : null,
    address: addressTrimmed || null,
    documents,
  })

  res.json({ guest })
}

const AADHAAR_SCAN_SYSTEM_PROMPT =
  "You are an OCR assistant that extracts structured data from photos of Indian Aadhaar cards. Always respond with ONLY a single valid JSON object - no markdown, no code fences, no extra text."

function aadhaarScanUserPrompt() {
  return (
    "Extract fields from this Aadhaar card image (it may be the front or back side). Return a JSON object " +
    'with exactly these keys: "name" (full name as printed, in Title Case, or null if not visible on this ' +
    'side), "aadhaarNumber" (the 12-digit Aadhaar number with no spaces, or null), "phone" (a phone number if ' +
    'printed or handwritten on the card, or null - most Aadhaar cards do not print one), "address" (the full ' +
    "address as a single string, usually only on the back side, or null). Use null for anything not visible " +
    "on this specific image - never guess or invent a value."
  )
}

function cleanScanField(value) {
  if (value == null) return null
  const str = String(value).trim()
  return str.length ? str : null
}

function cleanScanAadhaarNumber(value) {
  if (value == null) return null
  const digits = String(value).replace(/\D/g, "")
  return digits.length === 12 ? digits : null
}

// Calls OpenAI (GPT-4o Vision) directly with one Aadhaar card image (front
// or back) and extracts name/Aadhaar number/phone/address — replaces both
// the old in-browser tesseract.js OCR and the n8n-proxy approach. Kept
// server-side so the API key never reaches the browser bundle.
export async function scanAadhaarDocument(req, res) {
  if (!env.openAiApiKey) {
    return res.status(500).json({ error: "Aadhaar scanning isn't configured on this server." })
  }
  if (!req.file) return badRequest(res, "Attach an image to scan.")

  const base64Image = req.file.buffer.toString("base64")
  const body = {
    model: "gpt-4o",
    response_format: { type: "json_object" },
    max_tokens: 500,
    messages: [
      { role: "system", content: AADHAAR_SCAN_SYSTEM_PROMPT },
      {
        role: "user",
        content: [
          { type: "text", text: aadhaarScanUserPrompt() },
          { type: "image_url", image_url: { url: `data:${req.file.mimetype};base64,${base64Image}` } },
        ],
      },
    ],
  }

  const timeout = AbortSignal.timeout(30_000)
  let openAiResponse
  try {
    openAiResponse = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.openAiApiKey}` },
      body: JSON.stringify(body),
      signal: timeout,
    })
  } catch (err) {
    console.error("[scanAadhaarDocument] fetch to OpenAI failed:", err)
    return res.status(502).json({ error: "Couldn't reach the scanning service. Enter the details manually." })
  }

  if (!openAiResponse.ok) {
    const bodyText = await openAiResponse.text().catch(() => "<unreadable>")
    console.error(`[scanAadhaarDocument] OpenAI responded ${openAiResponse.status}:`, bodyText)
    return res.status(502).json({ error: "The scanning service couldn't read this image. Enter the details manually." })
  }

  let payload
  try {
    payload = await openAiResponse.json()
  } catch {
    return res.status(502).json({ error: "The scanning service returned an unexpected response." })
  }

  let parsed = {}
  try {
    parsed = JSON.parse(payload?.choices?.[0]?.message?.content ?? "{}")
  } catch {
    parsed = {}
  }

  res.json({
    fields: {
      name: cleanScanField(parsed.name),
      aadhaarNumber: cleanScanAadhaarNumber(parsed.aadhaarNumber),
      phone: cleanScanField(parsed.phone),
      address: cleanScanField(parsed.address),
    },
  })
}

// Attach an Aadhaar scan to an ALREADY-persisted guest — createGuest builds
// `documents[]` once, at creation, and updateGuest below deliberately never
// touches it; this is the one path that adds to it afterward. Used by
// Guest Check-in's ID-capture step (PRD.md §4.5 "capture guest
// identification details") for a returning/existing guest whose booking
// was made without a scan on file yet. Pushes new entries rather than
// replacing — same "one document per side actually uploaded" shape
// createGuest uses, just appended instead of set once.
export async function addGuestDocument(req, res) {
  const guest = await Guest.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!guest) return res.status(404).json({ error: "Guest not found." })

  const aadhaarResult = sanitizeAadhaarNumber(req.body?.aadhaarNumber)
  if (aadhaarResult.error) return badRequest(res, aadhaarResult.error)
  if (!aadhaarResult.value) return badRequest(res, "Enter a valid 12-digit Aadhaar number.")

  const frontFile = req.files?.idScanFront?.[0]
  const backFile = req.files?.idScanBack?.[0]
  if (!frontFile && !backFile) return badRequest(res, "Attach at least one scan image.")

  const newDocuments = [frontFile, backFile]
    .map((file, i) => (file ? { side: i === 0 ? "front" : "back", file } : null))
    .filter(Boolean)
    .map(({ side, file }) => ({
      type: "aadhaar",
      number: aadhaarResult.value,
      side,
      fileUrl: `/uploads/guest-documents/${file.filename}`,
    }))

  guest.documents.push(...newDocuments)
  await guest.save()

  res.json({ guest })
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
