import Guest from "../models/Guest.js"

function badRequest(res, error) {
  return res.status(400).json({ error })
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
  const { name, email, phone, nationality } = req.body ?? {}
  if (!name || String(name).trim().length < 2) return badRequest(res, "Enter a valid guest name.")

  const guest = await Guest.create({
    tenantId: req.auth.tenantId,
    name: String(name).trim(),
    email: email ? String(email).trim().toLowerCase() : null,
    phone: phone ? String(phone).trim() : null,
    nationality: nationality ? String(nationality).trim() : null,
  })

  res.json({ guest })
}

export async function updateGuest(req, res) {
  const guest = await Guest.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!guest) return res.status(404).json({ error: "Guest not found." })

  const { name, email, phone, nationality } = req.body ?? {}
  if (name !== undefined) {
    if (String(name).trim().length < 2) return badRequest(res, "Enter a valid guest name.")
    guest.name = String(name).trim()
  }
  if (email !== undefined) guest.email = email ? String(email).trim().toLowerCase() : null
  if (phone !== undefined) guest.phone = phone ? String(phone).trim() : null
  if (nationality !== undefined) guest.nationality = nationality ? String(nationality).trim() : null

  await guest.save()
  res.json({ guest })
}
