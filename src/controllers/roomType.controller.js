import Property from "../models/Property.js"
import RoomType from "../models/RoomType.js"
import Room from "../models/Room.js"
import { parsePagination, paginationMeta } from "../lib/pagination.js"

function badRequest(res, error) {
  return res.status(400).json({ error })
}

// Confirms `propertyId` belongs to the current tenant before any room-type
// list/create/delete touches it — otherwise a tenant could reference (or
// silently read) another tenant's property via a guessed id.
async function requireOwnedProperty(req, propertyId) {
  if (!propertyId) return null
  return Property.findOne({ _id: propertyId, tenantId: req.auth.tenantId }).select("_id").lean()
}

function sanitizeAmenities(amenities) {
  if (!Array.isArray(amenities)) return []
  return amenities.map((a) => String(a).trim()).filter(Boolean)
}

// Base price, max occupancy and max child occupancy are all required
// (Property Settings §6's Add/Edit Room Type form) — returns either
// `{ error }` or the parsed `{ price, occupancy, childOccupancy }`.
function parseRoomTypeNumbers({ basePrice, maxOccupancy, maxChildOccupancy }) {
  const price = Number(basePrice)
  if (basePrice === "" || basePrice == null || !Number.isFinite(price) || price < 0) {
    return { error: "Enter a valid base price." }
  }

  const occupancy = Number(maxOccupancy)
  if (maxOccupancy === "" || maxOccupancy == null || !Number.isFinite(occupancy) || occupancy < 1) {
    return { error: "Enter a valid max occupancy." }
  }

  const childOccupancy = Number(maxChildOccupancy)
  if (maxChildOccupancy === "" || maxChildOccupancy == null || !Number.isFinite(childOccupancy) || childOccupancy < 0) {
    return { error: "Enter a valid max child occupancy." }
  }

  return { price, occupancy, childOccupancy }
}

export async function listRoomTypes(req, res) {
  const { propertyId, search = "", page: pageRaw } = req.query
  if (!(await requireOwnedProperty(req, propertyId))) return res.status(404).json({ error: "Property not found." })

  const query = { tenantId: req.auth.tenantId, propertyId, status: "active" }
  const term = String(search).trim()
  if (term) query.name = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")

  // RoomTypesCard's own table is backend-paginated, same opt-in-via-`page`
  // contract as listRooms — other callers (PropertySettings' full fetch for
  // RoomsCard's dropdown options and per-type room counts) keep getting the
  // complete, unpaginated list.
  if (pageRaw) {
    const { page, limit, skip } = parsePagination({ page: pageRaw, limit: req.query.limit }, { defaultLimit: 10, maxLimit: 100 })
    const [roomTypes, total] = await Promise.all([
      RoomType.find(query).sort({ createdAt: 1 }).skip(skip).limit(limit).lean(),
      RoomType.countDocuments(query),
    ])
    return res.json({ roomTypes, ...paginationMeta({ page, limit, total }) })
  }

  const roomTypes = await RoomType.find(query).sort({ createdAt: 1 }).lean()

  res.json({ roomTypes })
}

export async function createRoomType(req, res) {
  const { propertyId, name, basePrice, maxOccupancy, maxChildOccupancy, amenities, description } = req.body ?? {}
  if (!(await requireOwnedProperty(req, propertyId))) return res.status(404).json({ error: "Property not found." })
  if (!name || String(name).trim().length < 2) return badRequest(res, "Enter a valid room type name.")

  const parsed = parseRoomTypeNumbers({ basePrice, maxOccupancy, maxChildOccupancy })
  if (parsed.error) return badRequest(res, parsed.error)
  const { price, occupancy, childOccupancy } = parsed

  const roomType = await RoomType.create({
    tenantId: req.auth.tenantId,
    propertyId,
    name: String(name).trim(),
    basePrice: price,
    maxOccupancy: occupancy,
    maxChildOccupancy: childOccupancy,
    amenities: sanitizeAmenities(amenities),
    description: description ? String(description).trim() : null,
  })

  res.json({ roomType })
}

export async function updateRoomType(req, res) {
  const roomType = await RoomType.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!roomType) return res.status(404).json({ error: "Room type not found." })

  const { name, basePrice, maxOccupancy, maxChildOccupancy, amenities, description } = req.body ?? {}
  if (!name || String(name).trim().length < 2) return badRequest(res, "Enter a valid room type name.")

  const parsed = parseRoomTypeNumbers({ basePrice, maxOccupancy, maxChildOccupancy })
  if (parsed.error) return badRequest(res, parsed.error)
  const { price, occupancy, childOccupancy } = parsed

  roomType.name = String(name).trim()
  roomType.basePrice = price
  roomType.maxOccupancy = occupancy
  roomType.maxChildOccupancy = childOccupancy
  roomType.amenities = sanitizeAmenities(amenities)
  roomType.description = description ? String(description).trim() : null
  await roomType.save()

  res.json({ roomType })
}

export async function deleteRoomType(req, res) {
  const roomType = await RoomType.findOne({ _id: req.params.id, tenantId: req.auth.tenantId })
  if (!roomType) return res.status(404).json({ error: "Room type not found." })

  const roomCount = await Room.countDocuments({ roomTypeId: roomType._id, status: "active" })
  if (roomCount > 0) {
    return badRequest(res, `${roomCount} room(s) still use this room type. Remove or reassign them first.`)
  }

  roomType.status = "inactive"
  await roomType.save()
  res.json({ ok: true })
}
