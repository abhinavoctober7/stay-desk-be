import mongoose from "mongoose"

// SCHEMA.md §10 `bookings` — core booking document. Room allocations
// embedded (not a separate `booking_rooms` collection): they're always
// created, read, and updated together with the booking and never queried
// independently at scale. Same reasoning for check-in/check-out, embedded 1:1
// per room allocation rather than separate `check_ins`/`check_outs` collections.
const BookingRoomSchema = new mongoose.Schema(
  {
    roomId: { type: mongoose.Schema.Types.ObjectId, ref: "Room", required: true },
    roomTypeId: { type: mongoose.Schema.Types.ObjectId, ref: "RoomType", required: true },
    nightlyRate: { type: Number, required: true, min: 0 },
    guestIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Guest" }], // additional guests sharing this room
    checkIn: {
      actualDatetime: { type: Date, default: null },
      checkedInBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    },
    checkOut: {
      actualDatetime: { type: Date, default: null },
      checkedOutBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    },
  },
  { _id: false }
)

// Create Booking's Step 1 "source of coming" — where this booking originated.
// Fixed set rather than free text so reporting can group by it reliably.
export const BOOKING_SOURCES = [
  "walk_in",
  "direct_phone_email",
  "website",
  "ota_booking_com",
  "ota_makemytrip",
  "ota_agoda",
  "travel_agent",
  "corporate",
  "referral",
]

const BookingSchema = new mongoose.Schema(
  {
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant", required: true, index: true },
    propertyId: { type: mongoose.Schema.Types.ObjectId, ref: "Property", required: true, index: true },
    bookingCode: { type: String, required: true, trim: true, unique: true },
    guestId: { type: mongoose.Schema.Types.ObjectId, ref: "Guest", required: true },
    source: { type: String, enum: BOOKING_SOURCES, required: true },
    status: {
      type: String,
      enum: ["confirmed", "checked_in", "checked_out", "cancelled", "no_show"],
      default: "confirmed",
      index: true,
    },
    checkInDate: { type: Date, required: true },
    checkOutDate: { type: Date, required: true },
    rooms: { type: [BookingRoomSchema], validate: (v) => v.length > 0 },
    // Children don't get their own Guest record/ID documents (no KYC) —
    // adults are represented by guestId + rooms[].guestIds instead. `children`
    // is optional per-child name/age (Create Booking Step 3); `childrenCount`
    // (Step 2) is the source of truth for occupancy and can exceed
    // children.length if some rows were left blank.
    childrenCount: { type: Number, default: 0, min: 0 },
    children: {
      type: [
        {
          name: { type: String, trim: true, default: null },
          age: { type: Number, default: null, min: 0 },
          _id: false,
        },
      ],
      default: [],
    },

    pricing: {
      subtotal: { type: Number, required: true, min: 0 },
      taxAmount: { type: Number, required: true, min: 0 },
      totalAmount: { type: Number, required: true, min: 0 },
      currency: { type: String, default: "INR" },
    },
    // Whether each room's nightlyRate (as entered) already included GST —
    // if so, pricing.subtotal/taxAmount were back-calculated out of it
    // rather than added on top. Purely a record of how this booking's
    // pricing was computed (booking.controller.js computePricing);
    // doesn't affect anything after creation.
    taxInclusive: { type: Boolean, default: false },
    advancePaid: { type: Number, default: 0, min: 0 },
    // How the advance was collected — same method set as payments[].method,
    // but a plain top-level field since advancePaid itself isn't a row in
    // that array. Only meaningful when advancePaid > 0.
    advancePaymentMethod: { type: String, enum: ["cash", "upi", "card", "bank_transfer", "other"], default: null },
    balanceDue: { type: Number, required: true },

    // Client-generated key (one per Create Booking submit attempt, stable
    // across retries/double-clicks of that same attempt) — lets
    // createBooking recognize "this exact request already succeeded"
    // and hand back the existing booking instead of creating a
    // duplicate. The partial unique index below only indexes documents
    // where it's an actual string, so the many bookings created without
    // one (or by other callers) never collide with each other.
    idempotencyKey: { type: String, default: null },

    // Payment ledger — additional payments collected after creation (the
    // "Cash In" action), on top of `advancePaid`. Amount Paid = advancePaid +
    // sum(payments.amount); kept as a separate array rather than merged into
    // `advancePaid` so each payment keeps its own date/method/note.
    payments: [
      {
        amount: { type: Number, required: true, min: 0 },
        method: { type: String, enum: ["cash", "upi", "card", "bank_transfer", "other"], default: "cash" },
        note: { type: String, trim: true, default: null },
        recordedAt: { type: Date, default: () => new Date() },
        recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        _id: false,
      },
    ],
    // Post-booking adjustments to the total (e.g. room service, late
    // checkout, a promo discount) — applied on top of `pricing.subtotal`.
    charges: [
      {
        label: { type: String, required: true, trim: true },
        amount: { type: Number, required: true, min: 0 },
        addedAt: { type: Date, default: () => new Date() },
        _id: false,
      },
    ],
    discounts: [
      {
        label: { type: String, required: true, trim: true },
        amount: { type: Number, required: true, min: 0 },
        addedAt: { type: Date, default: () => new Date() },
        _id: false,
      },
    ],

    cancellationReason: { type: String, trim: true, default: null },
    // Whether the advance payment was refunded at cancellation time — a
    // record of staff's decision, not a real money movement (the app has no
    // payment gateway integration or cancellation-policy config to compute
    // an automatic refund amount from). `null` until the booking is actually
    // cancelled; meaningless otherwise.
    advanceRefunded: { type: Boolean, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

    // Booking modification history (PRD.md §4.4 "Maintain booking
    // modification history") — a lightweight append-only log, not a full
    // diff/audit system (see SCHEMA.md §13 `audit_logs` for that scope).
    history: [
      {
        action: { type: String, required: true }, // "created" | "cancelled" | ...
        at: { type: Date, default: () => new Date() },
        by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        note: { type: String, default: null },
        _id: false,
      },
    ],
  },
  { timestamps: true }
)

BookingSchema.index({ tenantId: 1, propertyId: 1 })
BookingSchema.index({ propertyId: 1, checkInDate: 1, checkOutDate: 1 })
BookingSchema.index({ "rooms.roomId": 1, checkInDate: 1, checkOutDate: 1 })
BookingSchema.index(
  { tenantId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } }
)

export default mongoose.models.Booking || mongoose.model("Booking", BookingSchema)
