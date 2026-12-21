import Property from "../models/Property.js"
import RoomType from "../models/RoomType.js"
import Room from "../models/Room.js"

function badRequest(res, error) {
  return res.status(400).json({ error })
}

async function requireOwnedProperty(req, propertyId) {
  if (!propertyId) return null
  return Property.findOne({ _id: propertyId, tenantId: req.auth.tenantId }).select("_id").lean()
}

function sanitizeAmenities(amenities) {
  if (!Array.isArray(amenities)) return []
  return amenities.map((a) => String(a).trim()).filter(Boolean)
}

export async function listRooms(req, res) {
  const { propertyId } = req.query
  if (!(await requireOwnedProperty(req, propertyId))) return res.status(404).json({ error: "Property not found." })

  // `basePrice` is populated alongside `name` so Reservations' create flow
  // (CreateReservationModal) can prefill a room's nightly rate when selected
  // — RoomsCard/RoomStatus only read `.name` and ignore the extra field.
  const rooms = await Room.find({ tenantId: req.auth.tenantId, propertyId, status: "active" })
    .populate("roomTypeId", "name basePrice")
    .sort({ createdAt: 1 })
    .lean()

  res.json({ rooms })
}

export async function createRoom(req, res) {
  const { propertyId, roomTypeId, roomNumber, floor, capacity, amenities } = req.body ?? {}
  if (!(await requireOwnedProperty(req, propertyId))) return res.status(404).json({ error: "Property not found." })
  if (!roomNumber || String(roomNumber).trim().length < 1) return badRequest(res, "Enter a valid room number.")

  const roomType = await RoomType.findOne({ _id: roomTypeId, tenantId: req.auth.tenantId, propertyId })
  if (!roomType) return badRequest(res, "Select a valid room type.")

  const cap = capacity === "" || capacity == null ? null : Number(capacity)
  if (cap != null && (!Number.isFinite(cap) || cap < 1)) return badRequest(res, "Enter a valid capacity.")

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
    capacity: cap,
    amenities: sanitizeAmenities(amenities),
  })

  res.json({ room: { ...room.toObject(), roomTypeId: { _id: roomType._id, name: roomType.name } } })
}

export async function deleteRoom(req, res) {
  const room = await Room.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!room) return res.status(404).json({ error: "Room not found." })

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
