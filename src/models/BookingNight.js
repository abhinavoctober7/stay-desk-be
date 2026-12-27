import mongoose from "mongoose"

// Atomic, DB-enforced double-booking guard — not in SCHEMA.md, added
// alongside reservations to close a race a plain overlap-query re-check
// can't: two concurrent submits for the same room/dates could both pass a
// read-based conflict check at the same instant, but only one of them can
// win the unique(roomId, date) index below, so only one ever commits.
// One document per room per occupied night; `date` is always UTC midnight
// for that calendar night (check-in inclusive .. check-out exclusive),
// matching how reservation.controller.js represents dates elsewhere.
const BookingNightSchema = new mongoose.Schema(
  {
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant", required: true, index: true },
    propertyId: { type: mongoose.Schema.Types.ObjectId, ref: "Property", required: true, index: true },
    roomId: { type: mongoose.Schema.Types.ObjectId, ref: "Room", required: true },
    date: { type: Date, required: true },
    reservationId: { type: mongoose.Schema.Types.ObjectId, ref: "Reservation", required: true, index: true },
  },
  { timestamps: true }
)

// The guard itself — one room can't have two BookingNight docs for the
// same night. Deleted in bulk when its reservation is cancelled (see
// cancelReservation) so the nights free up for rebooking.
BookingNightSchema.index({ roomId: 1, date: 1 }, { unique: true })

export default mongoose.model("BookingNight", BookingNightSchema)
