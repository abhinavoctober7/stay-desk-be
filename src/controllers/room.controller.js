import Property from "../models/Property.js"
import RoomType from "../models/RoomType.js"
import Room from "../models/Room.js"
import { markRoomsAvailableForDates } from "../lib/roomAvailability.js"
import { parsePagination, paginationMeta } from "../lib/pagination.js"

function badRequest(res, error) {
  return res.status(400).json({ error })
}

async function requireOwnedProperty(req, propertyId) {
  if (!propertyId) return null
  return Property.findOne({ _id: propertyId, tenantId: req.auth.tenantId }).select("_id").lean()
}

export async function listRooms(req, res) {
  const {
    propertyId,
    checkInDate: checkInRaw,
    checkOutDate: checkOutRaw,
    excludeReservationId,
    search = "",
    roomTypeId,
    floor,
    page: pageRaw,
  } = req.query
  if (!(await requireOwnedProperty(req, propertyId))) return res.status(404).json({ error: "Property not found." })

  const query = { tenantId: req.auth.tenantId, propertyId, status: "active" }
  const term = String(search).trim()
  if (term) query.roomNumber = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
  if (roomTypeId) query.roomTypeId = roomTypeId
  if (floor) query.floor = floor

  // RoomsCard's own table is backend-paginated (?page=1&limit=10-style, same
  // contract as Bookings) — opted into only when `page` is present, so every
  // other caller (Reservations' booking grid, Room Status board,
  // PropertySettings' full fetch for dropdown options/counts) keeps getting
  // the complete, unpaginated list it always has.
  if (pageRaw) {
    const { page, limit, skip } = parsePagination({ page: pageRaw, limit: req.query.limit }, { defaultLimit: 10, maxLimit: 100 })
    const [rooms, total] = await Promise.all([
      Room.find(query)
        .populate("roomTypeId", "name basePrice maxOccupancy maxChildOccupancy")
        .sort({ createdAt: 1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Room.countDocuments(query),
    ])
    return res.json({ rooms, ...paginationMeta({ page, limit, total }) })
  }

  // `basePrice` is populated alongside `name` so Reservations' create flow
  // (CreateReservationModal) can prefill a room's nightly rate when selected;
  // `maxOccupancy`/`maxChildOccupancy` let it cap Adults/Children to what the
  // selected rooms can actually hold — RoomsCard/RoomStatus only read `.name`
  // and ignore the extra fields.
  const rooms = await Room.find(query)
    .populate("roomTypeId", "name basePrice maxOccupancy maxChildOccupancy")
    .sort({ createdAt: 1 })
    .lean()

  // Optional date-range availability — only computed when both dates are
  // given and valid (Create Booking's room picker, once Step 2's dates are
  // set). Marks each room with `availableForDates`; omitted entirely
  // otherwise, so callers that don't care about dates (RoomsCard, Room
  // Status) see rooms unchanged. Doesn't touch `housekeepingStatus` — a
  // room can be housekeeping-"available" but still booked for these exact
  // dates, or vice versa for a future date range.
  const checkInDate = checkInRaw ? new Date(checkInRaw) : null
  const checkOutDate = checkOutRaw ? new Date(checkOutRaw) : null
  if (checkInDate && checkOutDate && !Number.isNaN(checkInDate.getTime()) && !Number.isNaN(checkOutDate.getTime())) {
    await markRoomsAvailableForDates({ rooms, checkInDate, checkOutDate, excludeReservationId: excludeReservationId || undefined })
  }

  res.json({ rooms })
}

export async function createRoom(req, res) {
  const { propertyId, roomTypeId, roomNumber, floor } = req.body ?? {}
  if (!(await requireOwnedProperty(req, propertyId))) return res.status(404).json({ error: "Property not found." })
  if (!roomNumber || String(roomNumber).trim().length < 1) return badRequest(res, "Enter a valid room number.")

  const roomType = await RoomType.findOne({ _id: roomTypeId, tenantId: req.auth.tenantId, propertyId })
  if (!roomType) return badRequest(res, "Select a valid room type.")

  const existing = await Room.findOne({
    tenantId: req.auth.tenantId,
    propertyId,
    roomNumber: String(roomNumber).trim(),
    status: "active",
  }).select("_id")
  if (existing) return badRequest(res, "This room number already exists for this property.")

  const room = await Room.create({
    tenantId: req.auth.tenantId,
    propertyId,
    roomTypeId,
    roomNumber: String(roomNumber).trim(),
    floor: floor ? String(floor).trim() : null,
  })

  res.json({ room: { ...room.toObject(), roomTypeId: { _id: roomType._id, name: roomType.name } } })
}

// Bulk-create rooms "10 to 100" in one go — same room type/floor for every
// number in the range. Processed sequentially and stops at the first room
// number that already exists, rather than pre-checking the whole range —
// whatever was created before the conflict stays created.
export async function bulkCreateRooms(req, res) {
  const { propertyId, roomTypeId, floor, from, to } = req.body ?? {}
  if (!(await requireOwnedProperty(req, propertyId))) return res.status(404).json({ error: "Property not found." })

  const roomType = await RoomType.findOne({ _id: roomTypeId, tenantId: req.auth.tenantId, propertyId })
  if (!roomType) return badRequest(res, "Select a valid room type.")

  const start = Number(from)
  const end = Number(to)
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    return badRequest(res, "Enter a valid room number range.")
  }
  if (end - start + 1 > 50) return badRequest(res, "Range is too large — add at most 50 rooms at a time.")

  const trimmedFloor = floor ? String(floor).trim() : null
  let createdCount = 0

  for (let n = start; n <= end; n++) {
    const roomNumber = String(n)
    const existing = await Room.findOne({
      tenantId: req.auth.tenantId,
      propertyId,
      roomNumber,
      status: "active",
    }).select("_id")
    if (existing) {
      return badRequest(
        res,
        `Room ${roomNumber} already exists.${createdCount ? ` ${createdCount} room(s) were created before stopping.` : ""}`
      )
    }

    await Room.create({
      tenantId: req.auth.tenantId,
      propertyId,
      roomTypeId,
      roomNumber,
      floor: trimmedFloor,
    })
    createdCount += 1
  }

  res.json({ count: createdCount })
}

export async function updateRoom(req, res) {
  const room = await Room.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!room) return res.status(404).json({ error: "Room not found." })

  const { roomTypeId, roomNumber, floor } = req.body ?? {}
  if (!roomNumber || String(roomNumber).trim().length < 1) return badRequest(res, "Enter a valid room number.")

  const roomType = await RoomType.findOne({ _id: roomTypeId, tenantId: req.auth.tenantId, propertyId: room.propertyId })
  if (!roomType) return badRequest(res, "Select a valid room type.")

  const trimmedNumber = String(roomNumber).trim()
  const existing = await Room.findOne({
    _id: { $ne: room._id },
    tenantId: req.auth.tenantId,
    propertyId: room.propertyId,
    roomNumber: trimmedNumber,
    status: "active",
  }).select("_id")
  if (existing) return badRequest(res, "This room number already exists for this property.")

  room.roomTypeId = roomTypeId
  room.roomNumber = trimmedNumber
  room.floor = floor ? String(floor).trim() : null
  await room.save()

  res.json({ room: { ...room.toObject(), roomTypeId: { _id: roomType._id, name: roomType.name } } })
}

export async function deleteRoom(req, res) {
  const room = await Room.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!room) return res.status(404).json({ error: "Room not found." })

  // PRD.md §4.2 Room Status Management — a room currently occupied by a
  // guest can't be removed out from under them.
  if (room.housekeepingStatus === "occupied") {
    return badRequest(res, "This room is occupied. Check the guest out before removing it.")
  }

  room.status = "inactive"
  await room.save()
  res.json({ ok: true })
}

// SCHEMA.md §8 housekeeping_status. This endpoint is the manual path (PRD.md
// §4.2) — an authorized user picking any status, including setting Available
// once a Dirty room has been cleaned. The two automatic exceptions (Occupied
// on check-in, Dirty on checkout) are set directly by reservation.controller.js
// via Room.updateMany, not through here.
const HOUSEKEEPING_STATUSES = ["available", "occupied", "dirty", "clean", "maintenance"]

export async function updateRoomStatus(req, res) {
  const { housekeepingStatus } = req.body ?? {}
  if (!HOUSEKEEPING_STATUSES.includes(housekeepingStatus)) return badRequest(res, "Select a valid room status.")

  const room = await Room.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!room) return res.status(404).json({ error: "Room not found." })

  room.housekeepingStatus = housekeepingStatus
  await room.save()
  res.json({ room: { _id: room._id, housekeepingStatus: room.housekeepingStatus } })
}
