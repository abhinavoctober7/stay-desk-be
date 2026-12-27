import Reservation from "../models/Reservation.js"

// Shared by room.controller.js's date-aware listRooms (the Create Booking
// room grid) and reservation.controller.js's 409 conflict response (handing
// back a freshly computed room list in the same request, rather than making
// the frontend fire a second round trip). Mutates and returns `rooms`,
// marking each with `availableForDates` — a room can be housekeeping-
// "available" but still booked for these exact dates, or vice versa.
export async function markRoomsAvailableForDates({ rooms, checkInDate, checkOutDate }) {
  const roomIds = rooms.map((r) => r._id)
  const conflicts = await Reservation.find({
    "rooms.roomId": { $in: roomIds },
    status: { $ne: "cancelled" },
    checkInDate: { $lt: checkOutDate },
    checkOutDate: { $gt: checkInDate },
  })
    .select("rooms.roomId")
    .lean()
  const bookedRoomIds = new Set()
  for (const reservation of conflicts) {
    for (const room of reservation.rooms) bookedRoomIds.add(String(room.roomId))
  }
  for (const room of rooms) {
    room.availableForDates = !bookedRoomIds.has(String(room._id))
  }
  return rooms
}
