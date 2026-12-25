import crypto from "crypto"
import Property from "../models/Property.js"
import Room from "../models/Room.js"
import RoomType from "../models/RoomType.js"
import Guest from "../models/Guest.js"
import Reservation, { BOOKING_SOURCES } from "../models/Reservation.js"

function badRequest(res, error) {
  return res.status(400).json({ error })
}

async function requireOwnedProperty(req, propertyId) {
  if (!propertyId) return null
  return Property.findOne({ _id: propertyId, tenantId: req.auth.tenantId }).lean()
}

function parseDate(value) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

// Today at UTC midnight, matching how parseDate() represents a date-only
// ISO string like "2026-12-26" — so comparing against it lines up with the
// calendar day the client actually sent, not the server's current time.
function todayDateOnly() {
  const now = new Date()
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()))
}

function nightsBetween(checkIn, checkOut) {
  return Math.round((checkOut.getTime() - checkIn.getTime()) / (1000 * 60 * 60 * 24))
}

async function generateReservationCode() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = `RES-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`
    const existing = await Reservation.findOne({ reservationCode: code }).select("_id").lean()
    if (!existing) return code
  }
  throw Object.assign(new Error("Could not generate a unique reservation code."), { status: 500 })
}

// PRD.md §4.4 "Prevent conflicting room allocations" — a room can't be
// allocated to two non-cancelled reservations over overlapping date ranges.
async function findConflictingReservation({ roomId, checkInDate, checkOutDate, excludeReservationId }) {
  const query = {
    "rooms.roomId": roomId,
    status: { $ne: "cancelled" },
    checkInDate: { $lt: checkOutDate },
    checkOutDate: { $gt: checkInDate },
  }
  if (excludeReservationId) query._id = { $ne: excludeReservationId }
  return Reservation.findOne(query).select("_id reservationCode").lean()
}

// India hotel-accommodation GST slabs (SAC 996311) — the rate is a fixed
// government bracket, not a per-property setting (property-level tax
// configuration was removed entirely). The test is per room, per night
// ("per unit per day, not total invoice value"), so each room's own
// nightlyRate decides its slab independently of every other room or the
// booking's total value. Room rent only — ad-hoc charges (room service,
// late checkout, etc.) are untaxed here by design.
//   ≤ ₹7,500/night → 5%  (2.5% CGST + 2.5% SGST), ITC not available
//   > ₹7,500/night → 18% (9% CGST + 9% SGST), ITC available
// ITC eligibility affects the property's own GST return, not what the
// guest is charged, so it isn't tracked here.
const GST_THRESHOLD_PER_NIGHT = 7500
const GST_RATE_CONCESSIONAL = 0.05
const GST_RATE_STANDARD = 0.18

function gstRateForNightlyRate(nightlyRate) {
  return nightlyRate <= GST_THRESHOLD_PER_NIGHT ? GST_RATE_CONCESSIONAL : GST_RATE_STANDARD
}

// `taxInclusive`: when true, each room's nightlyRate is treated as the
// already-tax-included price (what the guest actually pays per night) —
// the base rent and GST are back-calculated out of it rather than added on
// top. The slab test still uses the entered rate itself (the actual
// tariff charged), same as the exclusive case.
function computePricing({ rooms, nights, taxInclusive = false }) {
  let subtotal = 0
  let rawTax = 0

  for (const room of rooms) {
    const gstRate = gstRateForNightlyRate(room.nightlyRate)
    if (taxInclusive) {
      const baseRate = room.nightlyRate / (1 + gstRate)
      subtotal += baseRate * nights
      rawTax += (room.nightlyRate - baseRate) * nights
    } else {
      subtotal += room.nightlyRate * nights
      rawTax += room.nightlyRate * gstRate * nights
    }
  }

  subtotal = Math.round(subtotal * 100) / 100
  const taxAmount = Math.round(rawTax * 100) / 100
  return { subtotal, taxAmount, totalAmount: subtotal + taxAmount }
}

const PAYMENT_METHODS = ["cash", "upi", "card", "bank_transfer", "other"]

// Recomputes pricing.totalAmount and balanceDue from scratch from the
// reservation's current charges/discounts/payments — called after any ledger
// mutation so the two never drift out of sync.
function applyLedgerTotals(reservation) {
  const chargesTotal = reservation.charges.reduce((sum, c) => sum + c.amount, 0)
  const discountsTotal = reservation.discounts.reduce((sum, d) => sum + d.amount, 0)
  const paymentsTotal = reservation.payments.reduce((sum, p) => sum + p.amount, 0)
  reservation.pricing.totalAmount = Math.max(
    0,
    reservation.pricing.subtotal + reservation.pricing.taxAmount + chargesTotal - discountsTotal
  )
  reservation.balanceDue = Math.max(0, reservation.pricing.totalAmount - reservation.advancePaid - paymentsTotal)
}

// Shared by every handler that returns a full reservation (get/cancel/check-in/
// check-out) so the frontend's detail view always receives the same shape.
const RESERVATION_DETAIL_POPULATE = [
  { path: "guestId" },
  { path: "rooms.roomId", select: "roomNumber floor" },
  { path: "rooms.roomTypeId", select: "name" },
  { path: "rooms.guestIds", select: "name phone" },
  { path: "createdBy", select: "name phoneNumber" },
  { path: "history.by", select: "name phoneNumber" },
]

export async function listReservations(req, res) {
  const { propertyId, status, search = "", from, to } = req.query
  if (!(await requireOwnedProperty(req, propertyId))) return res.status(404).json({ error: "Property not found." })

  const query = { tenantId: req.auth.tenantId, propertyId }
  if (status) query.status = status

  // Overlap filter: reservations whose stay intersects [from, to].
  const fromDate = from ? parseDate(from) : null
  const toDate = to ? parseDate(to) : null
  if (toDate) query.checkInDate = { $lte: toDate }
  if (fromDate) query.checkOutDate = { $gte: fromDate }

  const term = String(search).trim()
  if (term) {
    const regex = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
    const matchingGuests = await Guest.find({ tenantId: req.auth.tenantId, $or: [{ name: regex }, { phone: regex }] })
      .select("_id")
      .lean()
    query.$or = [{ reservationCode: regex }, { guestId: { $in: matchingGuests.map((g) => g._id) } }]
  }

  const reservations = await Reservation.find(query)
    .populate("guestId", "name phone email")
    .populate("rooms.roomId", "roomNumber")
    .populate("rooms.roomTypeId", "name")
    .populate("rooms.guestIds", "name phone")
    .sort({ checkInDate: -1 })
    .lean()

  res.json({ reservations })
}

export async function getReservation(req, res) {
  const reservation = await Reservation.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
    .populate(RESERVATION_DETAIL_POPULATE)
    .lean()
  if (!reservation) return res.status(404).json({ error: "Booking not found." })
  res.json({ reservation })
}

export async function createReservation(req, res) {
  const {
    propertyId,
    guestId,
    guest,
    additionalGuestIds,
    source,
    childrenCount,
    children: childrenDetailsRaw,
    checkInDate: checkInRaw,
    checkOutDate: checkOutRaw,
    rooms,
    advancePaid,
    taxInclusive,
  } = req.body ?? {}

  const property = await requireOwnedProperty(req, propertyId)
  if (!property) return res.status(404).json({ error: "Property not found." })

  if (!BOOKING_SOURCES.includes(source)) return badRequest(res, "Select how this guest found you.")

  const children = childrenCount === "" || childrenCount == null ? 0 : Number(childrenCount)
  if (!Number.isInteger(children) || children < 0) return badRequest(res, "Enter a valid number of children.")

  // Each child's name/age is optional — only keep rows that have at least
  // one of the two filled in, same "blank row contributes nothing" rule as
  // additional guests.
  const childDetails = Array.isArray(childrenDetailsRaw)
    ? childrenDetailsRaw
        .map((c) => {
          const name = c?.name ? String(c.name).trim() : null
          const age = c?.age === "" || c?.age == null ? null : Number(c.age)
          if (age != null && (!Number.isFinite(age) || age < 0)) return undefined
          return name || age != null ? { name, age } : null
        })
        .filter((c) => c !== undefined && c !== null)
    : []

  const checkInDate = parseDate(checkInRaw)
  const checkOutDate = parseDate(checkOutRaw)
  if (!checkInDate || !checkOutDate) return badRequest(res, "Select valid check-in and check-out dates.")
  if (checkInDate < todayDateOnly()) return badRequest(res, "Check-in date can't be in the past.")
  if (checkOutDate <= checkInDate) return badRequest(res, "Check-out date must be after check-in date.")

  if (!Array.isArray(rooms) || rooms.length === 0) return badRequest(res, "Select at least one room.")

  // A booking can carry more than one guest (Create Booking's "+ Add Guest").
  // There's no per-room assignment UI, so every additional guest rides along
  // on every room in the booking — guestId itself stays the single primary
  // contact.
  let additionalGuestDocs = []
  if (Array.isArray(additionalGuestIds) && additionalGuestIds.length > 0) {
    additionalGuestDocs = await Guest.find({ _id: { $in: additionalGuestIds }, tenantId: req.auth.tenantId })
      .select("_id")
      .lean()
    if (additionalGuestDocs.length !== additionalGuestIds.length) {
      return badRequest(res, "One or more additional guests are invalid.")
    }
  }

  const roomIds = rooms.map((r) => r.roomId)
  const roomDocs = await Room.find({
    _id: { $in: roomIds },
    tenantId: req.auth.tenantId,
    propertyId,
    status: "active",
  }).lean()
  const roomDocById = new Map(roomDocs.map((r) => [String(r._id), r]))

  const reservationRooms = []
  for (const row of rooms) {
    const roomDoc = roomDocById.get(String(row.roomId))
    if (!roomDoc) return badRequest(res, "One or more selected rooms are invalid.")

    const nightlyRate = row.nightlyRate === "" || row.nightlyRate == null ? null : Number(row.nightlyRate)
    if (!Number.isFinite(nightlyRate) || nightlyRate < 0) return badRequest(res, "Enter a valid nightly rate for every room.")

    const conflict = await findConflictingReservation({ roomId: roomDoc._id, checkInDate, checkOutDate })
    if (conflict) return badRequest(res, `Room ${roomDoc.roomNumber} is already booked for these dates (${conflict.reservationCode}).`)

    reservationRooms.push({
      roomId: roomDoc._id,
      roomTypeId: roomDoc.roomTypeId,
      nightlyRate,
      guestIds: additionalGuestDocs.map((g) => g._id),
    })
  }

  // Adults (guestId + additionalGuestIds) and children can't exceed what
  // the selected rooms' room types actually hold, summed across every
  // selected room — mirrors CreateReservationModal's live Adults/Children
  // cap, re-checked here since the client could be bypassed.
  const roomTypeIds = [...new Set(reservationRooms.map((r) => String(r.roomTypeId)))]
  const roomTypeDocs = await RoomType.find({ _id: { $in: roomTypeIds } }).select("maxOccupancy maxChildOccupancy").lean()
  if (roomTypeDocs.length === roomTypeIds.length && roomTypeDocs.every((t) => t.maxOccupancy != null)) {
    const maxAdults = roomTypeDocs.reduce((sum, t) => sum + t.maxOccupancy, 0)
    const maxChildren = roomTypeDocs.reduce((sum, t) => sum + (t.maxChildOccupancy ?? 0), 0)
    const adults = 1 + additionalGuestDocs.length
    if (adults > maxAdults) return badRequest(res, `Selected room(s) hold at most ${maxAdults} adult${maxAdults === 1 ? "" : "s"}.`)
    if (children > maxChildren) {
      return badRequest(res, `Selected room(s) hold at most ${maxChildren} child${maxChildren === 1 ? "" : "ren"}.`)
    }
  }

  let guestDoc = null
  if (guestId) {
    guestDoc = await Guest.findOne({ _id: guestId, tenantId: req.auth.tenantId })
    if (!guestDoc) return badRequest(res, "Select a valid guest.")
  } else if (guest?.name) {
    guestDoc = await Guest.create({
      tenantId: req.auth.tenantId,
      name: String(guest.name).trim(),
      email: guest.email ? String(guest.email).trim().toLowerCase() : null,
      phone: guest.phone ? String(guest.phone).trim() : null,
      nationality: guest.nationality ? String(guest.nationality).trim() : null,
    })
  } else {
    return badRequest(res, "Select an existing guest or enter new guest details.")
  }

  const nights = nightsBetween(checkInDate, checkOutDate)
  const { subtotal, taxAmount, totalAmount } = computePricing({ rooms: reservationRooms, nights, taxInclusive: Boolean(taxInclusive) })

  const advance = advancePaid === "" || advancePaid == null ? 0 : Number(advancePaid)
  if (!Number.isFinite(advance) || advance < 0) return badRequest(res, "Enter a valid advance payment amount.")

  const reservationCode = await generateReservationCode()

  const reservation = await Reservation.create({
    tenantId: req.auth.tenantId,
    propertyId,
    reservationCode,
    guestId: guestDoc._id,
    source,
    childrenCount: children,
    children: childDetails,
    status: "confirmed",
    checkInDate,
    checkOutDate,
    rooms: reservationRooms,
    pricing: { subtotal, taxAmount, totalAmount, currency: property.currency || "INR" },
    taxInclusive: Boolean(taxInclusive),
    advancePaid: advance,
    balanceDue: Math.max(0, totalAmount - advance),
    createdBy: req.auth.userId ?? null,
    history: [{ action: "created", by: req.auth.userId ?? null }],
  })

  await reservation.populate(RESERVATION_DETAIL_POPULATE)
  res.json({ reservation })
}

export async function cancelReservation(req, res) {
  const reservation = await Reservation.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!reservation) return res.status(404).json({ error: "Booking not found." })
  // Once checked in, the guest is in the room — that's a checkout, not a
  // cancellation (and PRD.md §7 "A reservation cannot be checked out without
  // an appropriate check-in" implies the reverse direction is final too).
  if (reservation.status !== "confirmed") return badRequest(res, "Only a confirmed booking can be cancelled.")

  const { reason } = req.body ?? {}
  reservation.status = "cancelled"
  reservation.cancellationReason = reason ? String(reason).trim() : null
  reservation.history.push({ action: "cancelled", by: req.auth.userId ?? null, note: reservation.cancellationReason })
  await reservation.save()

  // Populate the same shape as getReservation — the frontend reuses the same
  // detail view/component for both the initial load and the post-action state.
  await reservation.populate(RESERVATION_DETAIL_POPULATE)

  res.json({ reservation })
}

// PRD.md §4.2's two narrow automatic room-status exceptions — everything
// else about housekeeping status stays authorized-user-manual (see Room.js /
// room.controller.js updateRoomStatus). Minimal check-in/check-out actions
// only; the full Guest Check-in/Out module (PRD.md §4.5 — ID capture, stay
// extensions, additional charges, final invoices) is a separate, unbuilt
// feature, not part of this slice.
export async function checkInReservation(req, res) {
  const reservation = await Reservation.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!reservation) return res.status(404).json({ error: "Booking not found." })
  if (reservation.status !== "confirmed") return badRequest(res, "Only a confirmed booking can be checked in.")

  const now = new Date()
  const userId = req.auth.userId ?? null

  reservation.status = "checked_in"
  for (const room of reservation.rooms) {
    room.checkIn.actualDatetime = now
    room.checkIn.checkedInBy = userId
  }
  reservation.history.push({ action: "checked_in", by: userId })
  await reservation.save()

  await Room.updateMany({ _id: { $in: reservation.rooms.map((r) => r.roomId) } }, { housekeepingStatus: "occupied" })

  await reservation.populate(RESERVATION_DETAIL_POPULATE)
  res.json({ reservation })
}

export async function checkOutReservation(req, res) {
  const reservation = await Reservation.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!reservation) return res.status(404).json({ error: "Booking not found." })
  if (reservation.status !== "checked_in") return badRequest(res, "Only a checked-in booking can be checked out.")

  const now = new Date()
  const userId = req.auth.userId ?? null

  reservation.status = "checked_out"
  for (const room of reservation.rooms) {
    room.checkOut.actualDatetime = now
    room.checkOut.checkedOutBy = userId
  }
  reservation.history.push({ action: "checked_out", by: userId })
  await reservation.save()

  // Dirty, never Available directly — housekeeping must clean the room first.
  await Room.updateMany({ _id: { $in: reservation.rooms.map((r) => r.roomId) } }, { housekeepingStatus: "dirty" })

  await reservation.populate(RESERVATION_DETAIL_POPULATE)
  res.json({ reservation })
}

// Booking Module payment ledger — "Cash In" plus ad-hoc post-booking
// charges/discounts. Additive-only (no edit/delete) and blocked once a
// booking is cancelled, since there's nothing left to settle.
export async function addPayment(req, res) {
  const reservation = await Reservation.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!reservation) return res.status(404).json({ error: "Booking not found." })
  if (reservation.status === "cancelled") return badRequest(res, "Cannot record a payment on a cancelled booking.")

  const { amount, method = "cash", note } = req.body ?? {}
  const amountNum = Number(amount)
  if (!Number.isFinite(amountNum) || amountNum <= 0) return badRequest(res, "Enter a valid payment amount.")
  if (!PAYMENT_METHODS.includes(method)) return badRequest(res, "Select a valid payment method.")

  reservation.payments.push({
    amount: amountNum,
    method,
    note: note ? String(note).trim() : null,
    recordedBy: req.auth.userId ?? null,
  })
  applyLedgerTotals(reservation)
  reservation.history.push({ action: "payment_recorded", by: req.auth.userId ?? null, note: `₹${amountNum} via ${method}` })
  await reservation.save()

  await reservation.populate(RESERVATION_DETAIL_POPULATE)
  res.json({ reservation })
}

export async function addCharge(req, res) {
  const reservation = await Reservation.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!reservation) return res.status(404).json({ error: "Booking not found." })
  if (reservation.status === "cancelled") return badRequest(res, "Cannot add a charge to a cancelled booking.")

  const label = String(req.body?.label ?? "").trim()
  const amountNum = Number(req.body?.amount)
  if (!label) return badRequest(res, "Enter a label for the charge.")
  if (!Number.isFinite(amountNum) || amountNum <= 0) return badRequest(res, "Enter a valid charge amount.")

  reservation.charges.push({ label, amount: amountNum })
  applyLedgerTotals(reservation)
  reservation.history.push({ action: "charge_added", by: req.auth.userId ?? null, note: `${label}: ₹${amountNum}` })
  await reservation.save()

  await reservation.populate(RESERVATION_DETAIL_POPULATE)
  res.json({ reservation })
}

export async function addDiscount(req, res) {
  const reservation = await Reservation.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!reservation) return res.status(404).json({ error: "Booking not found." })
  if (reservation.status === "cancelled") return badRequest(res, "Cannot add a discount to a cancelled booking.")

  const label = String(req.body?.label ?? "").trim()
  const amountNum = Number(req.body?.amount)
  if (!label) return badRequest(res, "Enter a label for the discount.")
  if (!Number.isFinite(amountNum) || amountNum <= 0) return badRequest(res, "Enter a valid discount amount.")

  reservation.discounts.push({ label, amount: amountNum })
  applyLedgerTotals(reservation)
  reservation.history.push({ action: "discount_added", by: req.auth.userId ?? null, note: `${label}: ₹${amountNum}` })
  await reservation.save()

  await reservation.populate(RESERVATION_DETAIL_POPULATE)
  res.json({ reservation })
}
