import crypto from "crypto"
import mongoose from "mongoose"
import Property from "../models/Property.js"
import Room from "../models/Room.js"
import RoomType from "../models/RoomType.js"
import Guest from "../models/Guest.js"
import Booking, { BOOKING_SOURCES } from "../models/Booking.js"
import BookingNight from "../models/BookingNight.js"
import { markRoomsAvailableForDates } from "../lib/roomAvailability.js"
import { parsePagination, paginationMeta } from "../lib/pagination.js"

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

// One Date (UTC midnight) per night of the stay — check-in inclusive,
// check-out exclusive. These are exactly the nights BookingNight's
// unique(roomId, date) index locks per selected room.
function nightsForStay(checkInDate, checkOutDate) {
  const nights = []
  for (let d = new Date(checkInDate); d < checkOutDate; d.setUTCDate(d.getUTCDate() + 1)) {
    nights.push(new Date(d))
  }
  return nights
}

// Tells apart which unique index a duplicate-key error (code 11000) tripped
// — a `BookingNight.insertMany` under `ordered: true` surfaces as a
// MongoBulkWriteError whose first write error carries the real key info,
// while a single `Booking.create` duplicate surfaces the key directly.
function duplicateKeyTarget(err) {
  const writeError = err?.writeErrors?.[0]?.err ?? err?.writeErrors?.[0] ?? err
  const code = writeError?.code ?? err?.code
  if (code !== 11000) return null
  const keys = Object.keys(writeError?.keyPattern ?? err?.keyPattern ?? {})
  if (keys.includes("roomId") && keys.includes("date")) return "room_night"
  if (keys.includes("idempotencyKey")) return "idempotency"
  return "unknown"
}

async function generateBookingCode() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = `BK-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`
    const existing = await Booking.findOne({ bookingCode: code }).select("_id").lean()
    if (!existing) return code
  }
  throw Object.assign(new Error("Could not generate a unique booking code."), { status: 500 })
}

// PRD.md §4.4 "Prevent conflicting room allocations" — a room can't be
// allocated to two non-cancelled, non-no-show bookings over overlapping
// date ranges. Checks every room in `roomIds` in one query —
// createBooking's transactional re-check (the read-based half of the
// guard; BookingNight's unique index is the half that actually closes the
// race against a concurrent submit landing between this check and the
// commit below).
async function findConflictingBooking({ roomIds, checkInDate, checkOutDate, excludeBookingId, session }) {
  const query = {
    "rooms.roomId": { $in: roomIds },
    status: { $nin: ["cancelled", "no_show"] },
    checkInDate: { $lt: checkOutDate },
    checkOutDate: { $gt: checkInDate },
  }
  if (excludeBookingId) query._id = { $ne: excludeBookingId }
  let q = Booking.findOne(query).select("_id bookingCode rooms.roomId")
  if (session) q = q.session(session)
  return q.lean()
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
// booking's current charges/discounts/payments — called after any ledger
// mutation so the two never drift out of sync.
function applyLedgerTotals(booking) {
  const chargesTotal = booking.charges.reduce((sum, c) => sum + c.amount, 0)
  const discountsTotal = booking.discounts.reduce((sum, d) => sum + d.amount, 0)
  const paymentsTotal = booking.payments.reduce((sum, p) => sum + p.amount, 0)
  booking.pricing.totalAmount = Math.max(
    0,
    booking.pricing.subtotal + booking.pricing.taxAmount + chargesTotal - discountsTotal
  )
  booking.balanceDue = Math.max(0, booking.pricing.totalAmount - booking.advancePaid - paymentsTotal)
}

// Shared by every handler that returns a full booking (get/cancel/check-in/
// check-out) so the frontend's detail view always receives the same shape.
const BOOKING_DETAIL_POPULATE = [
  { path: "guestId" },
  { path: "rooms.roomId", select: "roomNumber floor" },
  { path: "rooms.roomTypeId", select: "name" },
  { path: "rooms.guestIds", select: "name phone" },
  { path: "createdBy", select: "name phoneNumber" },
  { path: "history.by", select: "name phoneNumber" },
]

export async function listBookings(req, res) {
  const { propertyId, status, search = "", from, to, page: pageRaw, limit: limitRaw } = req.query
  if (!(await requireOwnedProperty(req, propertyId))) return res.status(404).json({ error: "Property not found." })

  // Base filter shared by both the page of results and the status tab
  // counts below — everything EXCEPT status itself, so switching tabs
  // never changes what the other tabs' counts show.
  const baseQuery = { tenantId: req.auth.tenantId, propertyId }

  // Overlap filter: bookings whose stay intersects [from, to].
  const fromDate = from ? parseDate(from) : null
  const toDate = to ? parseDate(to) : null
  if (toDate) baseQuery.checkInDate = { $lte: toDate }
  if (fromDate) baseQuery.checkOutDate = { $gte: fromDate }

  const term = String(search).trim()
  if (term) {
    // Matches every column the Bookings table actually shows — not just
    // guest/code — so typing a room number, room type, status label, or
    // amount finds the booking too, same as scanning the table by eye would.
    const regex = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
    const [matchingGuests, matchingRooms, matchingRoomTypes] = await Promise.all([
      Guest.find({ tenantId: req.auth.tenantId, $or: [{ name: regex }, { phone: regex }] }).select("_id").lean(),
      Room.find({ tenantId: req.auth.tenantId, propertyId, roomNumber: regex }).select("_id").lean(),
      RoomType.find({ tenantId: req.auth.tenantId, propertyId, name: regex }).select("_id").lean(),
    ])
    // "Upcoming"/"Checked in"/"Checked out"/"Cancelled" — same labels
    // StatusBadge.jsx shows, so searching what's on screen actually works.
    const STATUS_LABELS = {
      confirmed: "Upcoming",
      checked_in: "Checked in",
      checked_out: "Checked out",
      cancelled: "Cancelled",
      no_show: "No Show",
    }
    const matchingStatuses = Object.entries(STATUS_LABELS)
      .filter(([, label]) => regex.test(label))
      .map(([value]) => value)

    baseQuery.$or = [
      { bookingCode: regex },
      { guestId: { $in: matchingGuests.map((g) => g._id) } },
      { "rooms.roomId": { $in: matchingRooms.map((r) => r._id) } },
      { "rooms.roomTypeId": { $in: matchingRoomTypes.map((r) => r._id) } },
      // Amount columns (Total/Due) — substring match against the plain
      // number as text, e.g. searching "21420" finds a ₹21,420 total.
      { $expr: { $regexMatch: { input: { $toString: "$pricing.totalAmount" }, regex: term } } },
      { $expr: { $regexMatch: { input: { $toString: "$balanceDue" }, regex: term } } },
      ...(matchingStatuses.length ? [{ status: { $in: matchingStatuses } }] : []),
    ]
  }

  // `status` — comma-separated (e.g. "confirmed" for Upcoming,
  // "checked_out,cancelled" for History, all four for "All").
  const statuses = status
    ? String(status)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : null
  const query = statuses ? { ...baseQuery, status: { $in: statuses } } : baseQuery

  const { page, limit, skip } = parsePagination({ page: pageRaw, limit: limitRaw }, { defaultLimit: 50, maxLimit: 200 })

  const [bookings, total, statusCounts] = await Promise.all([
    Booking.find(query)
      // `address`/`documents` included too — Edit/View Booking pre-fills its
      // Guests step straight from this list's booking objects (no second
      // fetch), not just getBooking's full detail view.
      .populate("guestId", "name phone email address documents")
      .populate("rooms.roomId", "roomNumber")
      .populate("rooms.roomTypeId", "name")
      .populate("rooms.guestIds", "name phone address documents")
      .sort({ checkInDate: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Booking.countDocuments(query),
    // Unlike .find()/.countDocuments(), aggregate()'s $match does no
    // automatic string->ObjectId casting — tenantId/propertyId have to be
    // cast explicitly or this silently matches nothing.
    Booking.aggregate([
      {
        $match: {
          ...baseQuery,
          tenantId: new mongoose.Types.ObjectId(req.auth.tenantId),
          propertyId: new mongoose.Types.ObjectId(propertyId),
        },
      },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
  ])

  const statusCountMap = Object.fromEntries(statusCounts.map((s) => [s._id, s.count]))

  res.json({ bookings, statusCounts: statusCountMap, ...paginationMeta({ page, limit, total }) })
}

export async function getBooking(req, res) {
  const booking = await Booking.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
    .populate(BOOKING_DETAIL_POPULATE)
    .lean()
  if (!booking) return res.status(404).json({ error: "Booking not found." })
  res.json({ booking })
}

export async function createBooking(req, res) {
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
    advancePaymentMethod,
    taxInclusive,
    idempotencyKey: idempotencyKeyRaw,
  } = req.body ?? {}

  const property = await requireOwnedProperty(req, propertyId)
  if (!property) return res.status(404).json({ error: "Property not found." })

  // One client-generated key per submit attempt (stable across retries of
  // THAT attempt, e.g. a double-click) — a request replaying a key that
  // already succeeded gets the same booking back instead of a duplicate.
  const idempotencyKey = idempotencyKeyRaw ? String(idempotencyKeyRaw).trim() || null : null
  if (idempotencyKey) {
    const existing = await Booking.findOne({ tenantId: req.auth.tenantId, idempotencyKey })
    if (existing) {
      await existing.populate(BOOKING_DETAIL_POPULATE)
      return res.json({ booking: existing })
    }
  }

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

  const bookingRooms = []
  for (const row of rooms) {
    const roomDoc = roomDocById.get(String(row.roomId))
    if (!roomDoc) return badRequest(res, "One or more selected rooms are invalid.")

    const nightlyRate = row.nightlyRate === "" || row.nightlyRate == null ? null : Number(row.nightlyRate)
    if (!Number.isFinite(nightlyRate) || nightlyRate < 0) return badRequest(res, "Enter a valid nightly rate for every room.")

    bookingRooms.push({
      roomId: roomDoc._id,
      roomTypeId: roomDoc.roomTypeId,
      nightlyRate,
      guestIds: additionalGuestDocs.map((g) => g._id),
    })
  }

  // Adults (guestId + additionalGuestIds) and children can't exceed what
  // the selected rooms' room types actually hold, summed across every
  // selected room — mirrors CreateBookingModal's live Adults/Children
  // cap, re-checked here since the client could be bypassed.
  const roomTypeIds = [...new Set(bookingRooms.map((r) => String(r.roomTypeId)))]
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

  if (!guestId && !guest?.name) return badRequest(res, "Select an existing guest or enter new guest details.")

  const nights = nightsBetween(checkInDate, checkOutDate)
  const { subtotal, taxAmount, totalAmount } = computePricing({ rooms: bookingRooms, nights, taxInclusive: Boolean(taxInclusive) })

  const advance = advancePaid === "" || advancePaid == null ? 0 : Number(advancePaid)
  if (!Number.isFinite(advance) || advance < 0) return badRequest(res, "Enter a valid advance payment amount.")
  if (advance > 0 && !PAYMENT_METHODS.includes(advancePaymentMethod)) return badRequest(res, "Select how the advance was paid.")

  // Every calendar night this booking occupies each selected room — exactly
  // what BookingNight's unique(roomId, date) index locks below, so two
  // concurrent submits for overlapping rooms/dates can't both commit even if
  // they both pass the read-based re-check at the same instant.
  const stayNights = nightsForStay(checkInDate, checkOutDate)
  const bookingRoomIds = bookingRooms.map((r) => r.roomId)

  const session = await mongoose.startSession()
  let booking
  try {
    await session.withTransaction(async () => {
      const conflict = await findConflictingBooking({ roomIds: bookingRoomIds, checkInDate, checkOutDate, session })
      if (conflict) {
        const conflictingRoomId = bookingRooms.find((r) =>
          conflict.rooms.some((cr) => String(cr.roomId) === String(r.roomId))
        )?.roomId
        const conflictingRoom = roomDocById.get(String(conflictingRoomId))
        throw Object.assign(
          new Error(
            conflictingRoom
              ? `Room ${conflictingRoom.roomNumber} is already booked for these dates (${conflict.bookingCode}).`
              : `One or more selected rooms are already booked for these dates (${conflict.bookingCode}).`
          ),
          { status: 409, conflict: true }
        )
      }

      let guestDoc
      if (guestId) {
        guestDoc = await Guest.findOne({ _id: guestId, tenantId: req.auth.tenantId }).session(session)
        if (!guestDoc) throw Object.assign(new Error("Select a valid guest."), { status: 400 })
      } else {
        ;[guestDoc] = await Guest.create(
          [
            {
              tenantId: req.auth.tenantId,
              name: String(guest.name).trim(),
              email: guest.email ? String(guest.email).trim().toLowerCase() : null,
              phone: guest.phone ? String(guest.phone).trim() : null,
              nationality: guest.nationality ? String(guest.nationality).trim() : null,
              address: guest.address ? String(guest.address).trim() : null,
            },
          ],
          { session }
        )
      }

      const bookingCode = await generateBookingCode()

      ;[booking] = await Booking.create(
        [
          {
            tenantId: req.auth.tenantId,
            propertyId,
            bookingCode,
            guestId: guestDoc._id,
            source,
            childrenCount: children,
            children: childDetails,
            status: "confirmed",
            checkInDate,
            checkOutDate,
            rooms: bookingRooms,
            pricing: { subtotal, taxAmount, totalAmount, currency: property.currency || "INR" },
            taxInclusive: Boolean(taxInclusive),
            advancePaid: advance,
            advancePaymentMethod: advance > 0 ? advancePaymentMethod : null,
            balanceDue: Math.max(0, totalAmount - advance),
            idempotencyKey,
            createdBy: req.auth.userId ?? null,
            history: [{ action: "created", by: req.auth.userId ?? null }],
          },
        ],
        { session }
      )

      // The atomic guard itself: if any of these nights is already taken,
      // this throws a duplicate-key error and the whole transaction —
      // including the Booking doc just created above — rolls back.
      await BookingNight.insertMany(
        stayNights.flatMap((date) =>
          bookingRoomIds.map((roomId) => ({ tenantId: req.auth.tenantId, propertyId, roomId, date, bookingId: booking._id }))
        ),
        { session, ordered: true }
      )
    })
  } catch (err) {
    await session.endSession()
    const target = duplicateKeyTarget(err)

    if (target === "idempotency") {
      // Lost a race against an identical in-flight request with the same
      // key — it won, so hand back ITS booking instead of erroring.
      const existing = await Booking.findOne({ tenantId: req.auth.tenantId, idempotencyKey })
      if (existing) {
        await existing.populate(BOOKING_DETAIL_POPULATE)
        return res.json({ booking: existing })
      }
    }

    if (target === "room_night" || err.conflict) {
      const freshRooms = await Room.find({ tenantId: req.auth.tenantId, propertyId, status: "active" })
        .populate("roomTypeId", "name basePrice maxOccupancy maxChildOccupancy")
        .sort({ createdAt: 1 })
        .lean()
      await markRoomsAvailableForDates({ rooms: freshRooms, checkInDate, checkOutDate })
      return res.status(409).json({
        error: err.conflict ? err.message : "One or more selected rooms were just booked by someone else for these dates.",
        rooms: freshRooms,
      })
    }

    if (err.status) return res.status(err.status).json({ error: err.message })
    throw err
  }
  await session.endSession()

  await booking.populate(BOOKING_DETAIL_POPULATE)
  res.json({ booking })
}

// Edit Booking — only while `confirmed` (same rule cancelBooking already
// uses: once checked in, re-shuffling rooms/dates out from under a guest
// who's already in-house doesn't make sense). Runs the exact same
// transactional guard as createBooking (re-check + BookingNight's
// unique index), since changing rooms/dates here can race a concurrent
// booking exactly the same way creating one can — PLUS it first releases
// this booking's OWN existing nights so it isn't blocked by itself.
export async function updateBooking(req, res) {
  const existing = await Booking.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!existing) return res.status(404).json({ error: "Booking not found." })
  if (existing.status !== "confirmed") return badRequest(res, "Only a confirmed booking can be edited.")

  const propertyId = String(existing.propertyId)
  const property = await requireOwnedProperty(req, propertyId)
  if (!property) return res.status(404).json({ error: "Property not found." })

  const {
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
    advancePaymentMethod,
    taxInclusive,
  } = req.body ?? {}

  if (!BOOKING_SOURCES.includes(source)) return badRequest(res, "Select how this guest found you.")

  const children = childrenCount === "" || childrenCount == null ? 0 : Number(childrenCount)
  if (!Number.isInteger(children) || children < 0) return badRequest(res, "Enter a valid number of children.")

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
  if (checkOutDate <= checkInDate) return badRequest(res, "Check-out date must be after check-in date.")

  if (!Array.isArray(rooms) || rooms.length === 0) return badRequest(res, "Select at least one room.")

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

  const bookingRooms = []
  for (const row of rooms) {
    const roomDoc = roomDocById.get(String(row.roomId))
    if (!roomDoc) return badRequest(res, "One or more selected rooms are invalid.")

    const nightlyRate = row.nightlyRate === "" || row.nightlyRate == null ? null : Number(row.nightlyRate)
    if (!Number.isFinite(nightlyRate) || nightlyRate < 0) return badRequest(res, "Enter a valid nightly rate for every room.")

    bookingRooms.push({
      roomId: roomDoc._id,
      roomTypeId: roomDoc.roomTypeId,
      nightlyRate,
      guestIds: additionalGuestDocs.map((g) => g._id),
    })
  }

  const roomTypeIds = [...new Set(bookingRooms.map((r) => String(r.roomTypeId)))]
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

  if (!guestId && !guest?.name) return badRequest(res, "Select an existing guest or enter new guest details.")

  const nights = nightsBetween(checkInDate, checkOutDate)
  const { subtotal, taxAmount } = computePricing({ rooms: bookingRooms, nights, taxInclusive: Boolean(taxInclusive) })

  const advance = advancePaid === "" || advancePaid == null ? 0 : Number(advancePaid)
  if (!Number.isFinite(advance) || advance < 0) return badRequest(res, "Enter a valid advance payment amount.")
  if (advance > 0 && !PAYMENT_METHODS.includes(advancePaymentMethod)) return badRequest(res, "Select how the advance was paid.")

  const stayNights = nightsForStay(checkInDate, checkOutDate)
  const bookingRoomIds = bookingRooms.map((r) => r.roomId)

  const session = await mongoose.startSession()
  let booking
  try {
    await session.withTransaction(async () => {
      // Free this booking's OWN current nights first — otherwise its
      // existing BookingNight rows would make the re-check below see it as
      // conflicting with itself.
      await BookingNight.deleteMany({ bookingId: existing._id }, { session })

      const conflict = await findConflictingBooking({
        roomIds: bookingRoomIds,
        checkInDate,
        checkOutDate,
        excludeBookingId: existing._id,
        session,
      })
      if (conflict) {
        const conflictingRoomId = bookingRooms.find((r) =>
          conflict.rooms.some((cr) => String(cr.roomId) === String(r.roomId))
        )?.roomId
        const conflictingRoom = roomDocById.get(String(conflictingRoomId))
        throw Object.assign(
          new Error(
            conflictingRoom
              ? `Room ${conflictingRoom.roomNumber} is already booked for these dates (${conflict.bookingCode}).`
              : `One or more selected rooms are already booked for these dates (${conflict.bookingCode}).`
          ),
          { status: 409, conflict: true }
        )
      }

      let guestDoc
      if (guestId) {
        guestDoc = await Guest.findOne({ _id: guestId, tenantId: req.auth.tenantId }).session(session)
        if (!guestDoc) throw Object.assign(new Error("Select a valid guest."), { status: 400 })
      } else {
        ;[guestDoc] = await Guest.create(
          [
            {
              tenantId: req.auth.tenantId,
              name: String(guest.name).trim(),
              email: guest.email ? String(guest.email).trim().toLowerCase() : null,
              phone: guest.phone ? String(guest.phone).trim() : null,
              nationality: guest.nationality ? String(guest.nationality).trim() : null,
              address: guest.address ? String(guest.address).trim() : null,
            },
          ],
          { session }
        )
      }

      booking = await Booking.findById(existing._id).session(session)
      booking.guestId = guestDoc._id
      booking.source = source
      booking.childrenCount = children
      booking.children = childDetails
      booking.checkInDate = checkInDate
      booking.checkOutDate = checkOutDate
      booking.rooms = bookingRooms
      booking.taxInclusive = Boolean(taxInclusive)
      booking.advancePaid = advance
      booking.advancePaymentMethod = advance > 0 ? advancePaymentMethod : null
      booking.pricing.subtotal = subtotal
      booking.pricing.taxAmount = taxAmount
      // Preserves any charges/discounts/payments already on the ledger —
      // same totals formula as applyLedgerTotals, just starting from this
      // edit's freshly computed subtotal/taxAmount instead of the old ones.
      applyLedgerTotals(booking)
      booking.history.push({ action: "updated", by: req.auth.userId ?? null })
      await booking.save({ session })

      await BookingNight.insertMany(
        stayNights.flatMap((date) =>
          bookingRoomIds.map((roomId) => ({ tenantId: req.auth.tenantId, propertyId, roomId, date, bookingId: booking._id }))
        ),
        { session, ordered: true }
      )
    })
  } catch (err) {
    await session.endSession()
    const target = duplicateKeyTarget(err)

    if (target === "room_night" || err.conflict) {
      const freshRooms = await Room.find({ tenantId: req.auth.tenantId, propertyId, status: "active" })
        .populate("roomTypeId", "name basePrice maxOccupancy maxChildOccupancy")
        .sort({ createdAt: 1 })
        .lean()
      await markRoomsAvailableForDates({ rooms: freshRooms, checkInDate, checkOutDate, excludeBookingId: existing._id })
      return res.status(409).json({
        error: err.conflict ? err.message : "One or more selected rooms were just booked by someone else for these dates.",
        rooms: freshRooms,
      })
    }

    if (err.status) return res.status(err.status).json({ error: err.message })
    throw err
  }
  await session.endSession()

  await booking.populate(BOOKING_DETAIL_POPULATE)
  res.json({ booking })
}

export async function cancelBooking(req, res) {
  const booking = await Booking.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!booking) return res.status(404).json({ error: "Booking not found." })
  // Allowed from confirmed (never arrived) or checked_in (cancel regardless
  // of how many nights have already been stayed — an explicit override of
  // the usual "checkout, not cancel" rule, so this does erase a real stay's
  // billing/history rather than converting it to a checkout).
  if (!["confirmed", "checked_in"].includes(booking.status)) {
    return badRequest(res, "Only a confirmed or checked-in booking can be cancelled.")
  }
  const wasCheckedIn = booking.status === "checked_in"

  const { reason, refunded } = req.body ?? {}
  booking.status = "cancelled"
  booking.cancellationReason = reason ? String(reason).trim() : null
  // Only meaningful when there was actually an advance to refund — recorded
  // as `null` (not false) otherwise so "no advance" and "kept the advance"
  // stay distinguishable.
  booking.advanceRefunded = booking.advancePaid > 0 ? Boolean(refunded) : null
  const refundNote = booking.advanceRefunded == null ? null : booking.advanceRefunded ? "Advance refunded" : "Advance not refunded"
  booking.history.push({
    action: "cancelled",
    by: req.auth.userId ?? null,
    note: [booking.cancellationReason, refundNote].filter(Boolean).join(" — ") || null,
  })
  await booking.save()

  // Free up this booking's nights — otherwise BookingNight's unique
  // (roomId, date) index would keep blocking those rooms/dates forever,
  // even though the booking holding them no longer exists.
  await BookingNight.deleteMany({ bookingId: booking._id })

  // A checked-in guest's room was flipped to "occupied" at check-in — same
  // "needs cleaning before it's bookable again" state checkOutBooking
  // puts it in, since cancelling here doesn't mean the room was never used.
  if (wasCheckedIn) {
    await Room.updateMany({ _id: { $in: booking.rooms.map((r) => r.roomId) } }, { housekeepingStatus: "dirty" })
  }

  // Populate the same shape as getBooking — the frontend reuses the same
  // detail view/component for both the initial load and the post-action state.
  await booking.populate(BOOKING_DETAIL_POPULATE)

  res.json({ booking })
}

// No-show — a confirmed guest who never arrived. Distinct from cancellation
// (which is a staff/guest decision made ahead of time) for reporting: a
// property wants to know how often booked guests simply didn't show up.
// Same effect as cancelling otherwise — frees the room for other bookings.
export async function markNoShow(req, res) {
  const booking = await Booking.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!booking) return res.status(404).json({ error: "Booking not found." })
  if (booking.status !== "confirmed") return badRequest(res, "Only a confirmed booking can be marked no-show.")

  booking.status = "no_show"
  booking.history.push({ action: "marked_no_show", by: req.auth.userId ?? null })
  await booking.save()

  await BookingNight.deleteMany({ bookingId: booking._id })

  await booking.populate(BOOKING_DETAIL_POPULATE)
  res.json({ booking })
}

// PRD.md §4.2's two narrow automatic room-status exceptions — everything
// else about housekeeping status stays authorized-user-manual (see Room.js /
// room.controller.js updateRoomStatus). Minimal check-in/check-out actions
// only; the full Guest Check-in/Out module (PRD.md §4.5 — ID capture, stay
// extensions, additional charges, final invoices) is a separate, unbuilt
// feature, not part of this slice.
export async function checkInBooking(req, res) {
  const booking = await Booking.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!booking) return res.status(404).json({ error: "Booking not found." })
  if (booking.status !== "confirmed") return badRequest(res, "Only a confirmed booking can be checked in.")

  const now = new Date()
  const userId = req.auth.userId ?? null

  booking.status = "checked_in"
  for (const room of booking.rooms) {
    room.checkIn.actualDatetime = now
    room.checkIn.checkedInBy = userId
  }
  booking.history.push({ action: "checked_in", by: userId })
  await booking.save()

  await Room.updateMany({ _id: { $in: booking.rooms.map((r) => r.roomId) } }, { housekeepingStatus: "occupied" })

  await booking.populate(BOOKING_DETAIL_POPULATE)
  res.json({ booking })
}

export async function checkOutBooking(req, res) {
  const booking = await Booking.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!booking) return res.status(404).json({ error: "Booking not found." })
  if (booking.status !== "checked_in") return badRequest(res, "Only a checked-in booking can be checked out.")

  const now = new Date()
  const userId = req.auth.userId ?? null

  booking.status = "checked_out"
  for (const room of booking.rooms) {
    room.checkOut.actualDatetime = now
    room.checkOut.checkedOutBy = userId
  }
  booking.history.push({ action: "checked_out", by: userId })
  await booking.save()

  // Dirty, never Available directly — housekeeping must clean the room first.
  await Room.updateMany({ _id: { $in: booking.rooms.map((r) => r.roomId) } }, { housekeepingStatus: "dirty" })

  await booking.populate(BOOKING_DETAIL_POPULATE)
  res.json({ booking })
}

// Room transfer ("room shift") — move a checked-in guest to a different
// active room of the SAME room type only (no price change / proration), so
// this is purely a housekeeping/assignment change, not a pricing one. Only
// the NIGHTS NOT YET STAYED move to the new room — nights already spent in
// the old room keep their BookingNight rows there (nothing to free, the
// stay already happened), matching how updateBooking only ever
// re-books nights that still matter going forward.
export async function transferRoom(req, res) {
  const booking = await Booking.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!booking) return res.status(404).json({ error: "Booking not found." })
  if (booking.status !== "checked_in") return badRequest(res, "Only a checked-in booking can transfer rooms.")

  const { fromRoomId, toRoomId } = req.body ?? {}
  const roomEntry = booking.rooms.find((r) => String(r.roomId) === String(fromRoomId))
  if (!roomEntry) return badRequest(res, "That room isn't part of this booking.")
  if (!toRoomId || String(fromRoomId) === String(toRoomId)) return badRequest(res, "Select a different room to transfer to.")

  const toRoom = await Room.findOne({
    _id: toRoomId,
    tenantId: req.auth.tenantId,
    propertyId: booking.propertyId,
    status: "active",
  }).lean()
  if (!toRoom) return badRequest(res, "Select a valid room.")
  if (String(toRoom.roomTypeId) !== String(roomEntry.roomTypeId)) {
    return badRequest(res, "The new room must be the same room type.")
  }

  const fromRoom = await Room.findById(fromRoomId).select("roomNumber").lean()

  const today = todayDateOnly()
  const remainingNights = nightsForStay(booking.checkInDate, booking.checkOutDate).filter((d) => d >= today)

  const session = await mongoose.startSession()
  try {
    await session.withTransaction(async () => {
      // Only the remaining nights matter here — same window `remainingNights`
      // above is built from, not the booking's original (possibly
      // already-past) check-in date.
      const conflict = await findConflictingBooking({
        roomIds: [toRoomId],
        checkInDate: today,
        checkOutDate: booking.checkOutDate,
        excludeBookingId: booking._id,
        session,
      })
      if (conflict) {
        throw Object.assign(
          new Error(`Room ${toRoom.roomNumber} is already booked for these dates (${conflict.bookingCode}).`),
          { status: 409, conflict: true }
        )
      }

      await BookingNight.deleteMany({ bookingId: booking._id, roomId: fromRoomId, date: { $gte: today } }, { session })
      if (remainingNights.length > 0) {
        await BookingNight.insertMany(
          remainingNights.map((date) => ({
            tenantId: booking.tenantId,
            propertyId: booking.propertyId,
            roomId: toRoomId,
            date,
            bookingId: booking._id,
          })),
          { session, ordered: true }
        )
      }

      roomEntry.roomId = toRoomId
      roomEntry.roomTypeId = toRoom.roomTypeId
      booking.history.push({
        action: "room_transferred",
        by: req.auth.userId ?? null,
        note: `Room ${fromRoom?.roomNumber ?? "?"} → Room ${toRoom.roomNumber}`,
      })
      await booking.save({ session })
    })
  } catch (err) {
    await session.endSession()
    const target = duplicateKeyTarget(err)
    if (target === "room_night" || err.conflict) {
      return res.status(409).json({
        error: err.conflict ? err.message : `Room ${toRoom.roomNumber} was just booked by someone else for these dates.`,
      })
    }
    if (err.status) return res.status(err.status).json({ error: err.message })
    throw err
  }
  await session.endSession()

  await Room.updateOne({ _id: fromRoomId }, { housekeepingStatus: "dirty" })
  await Room.updateOne({ _id: toRoomId }, { housekeepingStatus: "occupied" })

  await booking.populate(BOOKING_DETAIL_POPULATE)
  res.json({ booking })
}

// Stay extension / early checkout — change a checked-in booking's checkout
// date. check-in date is fixed once checked in (PRD.md §4.5 "manage guest
// stay extensions"); this covers both directions (later = extension,
// earlier = early checkout) through one endpoint since the mechanics are
// identical either way. Reuses the exact free-then-reserve idiom
// updateBooking/transferRoom already use for BookingNight rather than
// computing a nights-added/nights-removed delta — simpler and correct for
// both directions at once. Pricing is recomputed via computePricing (same
// formula createBooking/updateBooking use) for the new night count,
// preserving whatever charges/discounts/payments are already on the ledger.
export async function changeCheckoutDate(req, res) {
  const booking = await Booking.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!booking) return res.status(404).json({ error: "Booking not found." })
  if (booking.status !== "checked_in") return badRequest(res, "Only a checked-in booking's checkout date can be changed.")

  const newCheckOutDate = parseDate(req.body?.checkOutDate)
  if (!newCheckOutDate) return badRequest(res, "Select a valid checkout date.")
  if (newCheckOutDate <= booking.checkInDate) return badRequest(res, "Checkout date must be after check-in date.")
  if (newCheckOutDate < todayDateOnly()) return badRequest(res, "Checkout date can't be in the past.")
  if (newCheckOutDate.getTime() === booking.checkOutDate.getTime()) return badRequest(res, "Select a different checkout date.")

  const oldCheckOutDate = booking.checkOutDate
  const nights = nightsBetween(booking.checkInDate, newCheckOutDate)
  const { subtotal, taxAmount } = computePricing({ rooms: booking.rooms, nights, taxInclusive: booking.taxInclusive })
  const roomIds = booking.rooms.map((r) => r.roomId)
  const stayNights = nightsForStay(booking.checkInDate, newCheckOutDate)

  const session = await mongoose.startSession()
  try {
    await session.withTransaction(async () => {
      // Free this booking's own nights first — same reasoning as
      // updateBooking: otherwise the conflict re-check below would see
      // this booking's own current nights as conflicting with itself.
      await BookingNight.deleteMany({ bookingId: booking._id }, { session })

      const conflict = await findConflictingBooking({
        roomIds,
        checkInDate: booking.checkInDate,
        checkOutDate: newCheckOutDate,
        excludeBookingId: booking._id,
        session,
      })
      if (conflict) {
        throw Object.assign(
          new Error(`One or more rooms are already booked for the extended dates (${conflict.bookingCode}).`),
          { status: 409, conflict: true }
        )
      }

      booking.checkOutDate = newCheckOutDate
      booking.pricing.subtotal = subtotal
      booking.pricing.taxAmount = taxAmount
      applyLedgerTotals(booking)
      booking.history.push({
        action: "checkout_date_changed",
        by: req.auth.userId ?? null,
        note: `${oldCheckOutDate.toISOString().slice(0, 10)} → ${newCheckOutDate.toISOString().slice(0, 10)}`,
      })
      await booking.save({ session })

      await BookingNight.insertMany(
        stayNights.flatMap((date) =>
          roomIds.map((roomId) => ({
            tenantId: booking.tenantId,
            propertyId: booking.propertyId,
            roomId,
            date,
            bookingId: booking._id,
          }))
        ),
        { session, ordered: true }
      )
    })
  } catch (err) {
    await session.endSession()
    const target = duplicateKeyTarget(err)
    if (target === "room_night" || err.conflict) {
      return res.status(409).json({
        error: err.conflict ? err.message : "One or more rooms were just booked by someone else for the extended dates.",
      })
    }
    if (err.status) return res.status(err.status).json({ error: err.message })
    throw err
  }
  await session.endSession()

  await booking.populate(BOOKING_DETAIL_POPULATE)
  res.json({ booking })
}

// Booking Module payment ledger — "Cash In" plus ad-hoc post-booking
// charges/discounts. Additive-only (no edit/delete) and blocked once a
// booking is cancelled, since there's nothing left to settle.
export async function addPayment(req, res) {
  const booking = await Booking.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!booking) return res.status(404).json({ error: "Booking not found." })
  if (booking.status === "cancelled") return badRequest(res, "Cannot record a payment on a cancelled booking.")

  const { amount, method = "cash", note } = req.body ?? {}
  const amountNum = Number(amount)
  if (!Number.isFinite(amountNum) || amountNum <= 0) return badRequest(res, "Enter a valid payment amount.")
  if (!PAYMENT_METHODS.includes(method)) return badRequest(res, "Select a valid payment method.")

  booking.payments.push({
    amount: amountNum,
    method,
    note: note ? String(note).trim() : null,
    recordedBy: req.auth.userId ?? null,
  })
  applyLedgerTotals(booking)
  booking.history.push({ action: "payment_recorded", by: req.auth.userId ?? null, note: `₹${amountNum} via ${method}` })
  await booking.save()

  await booking.populate(BOOKING_DETAIL_POPULATE)
  res.json({ booking })
}

export async function addCharge(req, res) {
  const booking = await Booking.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!booking) return res.status(404).json({ error: "Booking not found." })
  if (booking.status === "cancelled") return badRequest(res, "Cannot add a charge to a cancelled booking.")

  const label = String(req.body?.label ?? "").trim()
  const amountNum = Number(req.body?.amount)
  if (!label) return badRequest(res, "Enter a label for the charge.")
  if (!Number.isFinite(amountNum) || amountNum <= 0) return badRequest(res, "Enter a valid charge amount.")

  booking.charges.push({ label, amount: amountNum })
  applyLedgerTotals(booking)
  booking.history.push({ action: "charge_added", by: req.auth.userId ?? null, note: `${label}: ₹${amountNum}` })
  await booking.save()

  await booking.populate(BOOKING_DETAIL_POPULATE)
  res.json({ booking })
}

export async function addDiscount(req, res) {
  const booking = await Booking.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!booking) return res.status(404).json({ error: "Booking not found." })
  if (booking.status === "cancelled") return badRequest(res, "Cannot add a discount to a cancelled booking.")

  const label = String(req.body?.label ?? "").trim()
  const amountNum = Number(req.body?.amount)
  if (!label) return badRequest(res, "Enter a label for the discount.")
  if (!Number.isFinite(amountNum) || amountNum <= 0) return badRequest(res, "Enter a valid discount amount.")

  booking.discounts.push({ label, amount: amountNum })
  applyLedgerTotals(booking)
  booking.history.push({ action: "discount_added", by: req.auth.userId ?? null, note: `${label}: ₹${amountNum}` })
  await booking.save()

  await booking.populate(BOOKING_DETAIL_POPULATE)
  res.json({ booking })
}
