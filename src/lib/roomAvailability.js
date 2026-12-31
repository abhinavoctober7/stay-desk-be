import Booking from "../models/Booking.js"

// Shared by room.controller.js's date-aware listRooms (the Create Booking
// room grid) and booking.controller.js's 409 conflict response (handing
// back a freshly computed room list in the same request, rather than making
// the frontend fire a second round trip). Mutates and returns `rooms`,
// marking each with `availableForDates` — a room can be housekeeping-
// "available" but still booked for these exact dates, or vice versa.
// `excludeBookingId` — Edit Booking's own grid: the booking being
// edited still owns its current rooms for these exact dates, so without
// this its own rooms would show up "Booked" against itself.
export async function markRoomsAvailableForDates({ rooms, checkInDate, checkOutDate, excludeBookingId }) {
  const roomIds = rooms.map((r) => r._id)
  const query = {
    "rooms.roomId": { $in: roomIds },
    status: { $nin: ["cancelled", "no_show"] },
    checkInDate: { $lt: checkOutDate },
    checkOutDate: { $gt: checkInDate },
  }
  if (excludeBookingId) query._id = { $ne: excludeBookingId }
  const conflicts = await Booking.find(query).select("rooms.roomId").lean()
  const bookedRoomIds = new Set()
  for (const booking of conflicts) {
    for (const room of booking.rooms) bookedRoomIds.add(String(room.roomId))
  }
  for (const room of rooms) {
    room.availableForDates = !bookedRoomIds.has(String(room._id))
  }
  return rooms
}
