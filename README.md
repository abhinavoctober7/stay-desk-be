# STAY PILOT — Backend

Node.js + Express + MongoDB (Mongoose) API, per PRD.md §9.

## Setup

```
npm install
cp .env.example .env   # fill in real secrets for anything beyond local dev
npm run dev            # requires a real MongoDB at MONGODB_URI
# or, with no local MongoDB install:
npm run dev:memory     # spins up a disposable in-process MongoDB
```

Health check: `GET http://localhost:4000/health`

## Authentication system

Phone + OTP (WhatsApp primary, SMS fallback) — no passwords, per PRD.md §13 and
SCHEMA.md §5.

- **`src/lib/otp.js`** — generates a 6-digit code, hashes it (bcrypt) before
  storing (`OtpRequest`, SCHEMA.md §16 `otp_requests`), 5-minute TTL, 5-attempt
  lockout.
- **`src/lib/auth.js`** — a single JWT (7 days), set as one `httpOnly` cookie
  (`session_token`). No refresh token, no rotation, no token "family" — on
  successful OTP verification the server just signs a token and sets the
  cookie. Logout simply clears that cookie; there's no server-side revocation
  list, so a copied-out token remains technically valid until it expires. This
  is a deliberate simplicity-over-defense-in-depth tradeoff.
- **Registration vs. login are separate endpoints**, unlike the reference
  (which only ever logs in pre-existing users). Our tenant registration is
  self-service, so `register/verify-otp` creates the `Tenant` + owner `User`
  on first successful verification; `login/*` requires a `User` to already
  exist.

### Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/auth/register/send-otp` | `{ ownerName, name, contactPhone, channel }` — validates phone uniqueness, sends OTP |
| POST | `/api/auth/register/verify-otp` | `{ ownerName, name, contactPhone, otp }` — creates Tenant + owner User (named `ownerName`), starts session |
| POST | `/api/auth/login/send-otp` | `{ phone, channel }` — requires an existing User |
| POST | `/api/auth/login/verify-otp` | `{ phone, otp }` — starts session |
| POST | `/api/auth/logout` | Clears the session cookie |
| GET | `/api/auth/me` | Current session's user + tenant (requires auth cookie) |

## Properties

SCHEMA.md §4 `properties` — tenant-scoped via `req.auth.tenantId` from the
session JWT, so one tenant can never list/create another's properties.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/properties` | List the current tenant's active properties |
| POST | `/api/properties` | `{ name }` — create a property under the current tenant |
| GET | `/api/properties/:id` | Fetch one property (404 if it isn't this tenant's) |
| PATCH | `/api/properties/:id` | `{ name, address, checkInTime, checkOutTime, invoiceConfig }` — Property Settings §1/§2/§8 (PRD.md §4.8). Times are `"HH:MM"` 24-hour strings; `invoiceConfig` is `{ numberPrefix, startingNumber, footerText, gstNumber }` — `numberPrefix` is letters/numbers/hyphens only; `gstNumber` must be a valid 15-character GSTIN if present |

`invoiceConfig` (SCHEMA.md §4 note) is defaults an eventual invoice-generation
step would read — the Invoices module itself (SCHEMA.md §12) isn't built, so
nothing increments `startingNumber` yet.

This completes all of PRD.md §4.8's Property Settings items except §7
"Branding" (logo + primary color), §9 "Payment methods" and §10
"Notification preferences", which aren't built.

## Room Types & Rooms

SCHEMA.md §7/§8 `room_types`/`rooms` — Property Settings §6 (PRD.md §4.8).
Both are tenant-scoped **and** property-scoped: every request is checked
against `Property.findOne({ _id: propertyId, tenantId: req.auth.tenantId })`
before touching anything, so a tenant can't list/create against a property
(or room type) it doesn't own, even by guessing an id.

Deletes are soft (`status: "inactive"`) — `listRoomTypes`/`listRooms` only
return `status: "active"` docs. Deleting a room type in use by any active
room is rejected (400) rather than orphaning those rooms.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/room-types?propertyId=:id` | List a property's active room types |
| POST | `/api/room-types` | `{ propertyId, name, basePrice, maxOccupancy, amenities, description }` |
| PATCH | `/api/room-types/:id` | `{ name, basePrice, maxOccupancy, amenities, description }` |
| DELETE | `/api/room-types/:id` | Soft-delete; 400 if any active room still references it |
| GET | `/api/rooms?propertyId=:id` | List a property's active rooms (room type populated with `name`) |
| POST | `/api/rooms` | `{ propertyId, roomTypeId, roomNumber, floor }` — `roomNumber` must be unique within the property; capacity/amenities live on the room type, not the room |
| POST | `/api/rooms/bulk` | `{ propertyId, roomTypeId, floor, from, to }` — creates one room per number in `[from, to]` (max 50); stops and 400s at the first number that already exists, keeping whatever was created before it |
| PATCH | `/api/rooms/:id` | `{ roomTypeId, roomNumber, floor }` |
| DELETE | `/api/rooms/:id` | Soft-delete; 400 if `housekeeping_status` is `occupied` |
| PATCH | `/api/rooms/:id/status` | `{ housekeepingStatus: "available"\|"occupied"\|"dirty"\|"clean"\|"maintenance" }` — Room Status Management (PRD.md §4.2) |

Editing an existing room/room type's other fields isn't built yet — delete
and recreate for now. Housekeeping status changes via this endpoint
(`PATCH /api/rooms/:id/status`) are manual-only, for every status including
Available — see the Reservations section below for the two narrow automatic
exceptions (Occupied/Dirty), which go through `Room.updateMany` directly,
not this endpoint.

## Reservations (PRD.md §4.4, SCHEMA.md §9/§10)

`Guest` is its own collection (reusable across reservations, searched by
name/phone/email — see `GET /api/guests?search=`). `Reservation` embeds its
room allocations (`rooms[]`, each with `roomId`/`roomTypeId`/`nightlyRate`/
`checkIn`/`checkOut`) and a lightweight `history[]` log — per SCHEMA.md's own
design note, these are 1:1 with the reservation and never queried
independently, so they aren't separate collections.

Creating a reservation (`createReservation`): validates the property is
owned by the tenant, validates every room belongs to that property, rejects
overlapping bookings per room (`findConflictingReservation` — any
non-cancelled reservation whose date range intersects), creates-or-reuses a
`Guest`, computes `pricing` (`subtotal` = sum of `nightlyRate * nights` per
room; `taxAmount` = India hotel-accommodation GST on room rent, SAC 996311 —
a fixed government slab decided per room per night and summed, not a
per-property setting: ≤₹7,500/night → 5%, >₹7,500/night → 18%, see
`computePricing`/`gstRateForNightlyRate`), and sets `balanceDue = max(0,
totalAmount - advancePaid)`.

### Payment ledger (Booking Module)

Post-booking financial adjustments — all additive-only, blocked once a
booking is cancelled, and each recomputes `pricing.totalAmount`/`balanceDue`
from `subtotal + taxAmount + sum(charges) - sum(discounts)` and
`totalAmount - advancePaid - sum(payments)` respectively:

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/reservations/:id/payments` | `{ amount, method, note }` — "Cash In"; `method` is `"cash"\|"upi"\|"card"\|"bank_transfer"\|"other"`, defaults to `"cash"` |
| POST | `/api/reservations/:id/charges` | `{ label, amount }` — e.g. room service, late checkout |
| POST | `/api/reservations/:id/discounts` | `{ label, amount }` |

`reservationCode` is generated server-side (`RES-<base36 timestamp><4 hex
chars>`), retried up to 5 times against a uniqueness check — collisions are
expected to be effectively impossible at this scale, the retry is just
defense in depth.

Cancelling (`PATCH /api/reservations/:id/cancel`) only works from `confirmed`
— not `checked_in` (check it out instead), `checked_out`, or already
`cancelled`.

Check-in/check-out (`PATCH /api/reservations/:id/check-in` /
`/check-out`) are a **minimal** slice — not the full Guest Check-in/Out
module (PRD.md §4.5: ID capture, stay extensions, additional charges, final
invoices — still unbuilt). They exist to drive PRD.md §4.2's two automatic
room-status exceptions: check-in requires `confirmed` and flips every room
in the reservation to `occupied`; check-out requires `checked_in` and flips
them to `dirty` (never straight to `available` — housekeeping must clean
first, via the manual `PATCH /api/rooms/:id/status` endpoint). Both stamp
`rooms[].checkIn`/`checkOut` (`actualDatetime`, `checkedInBy`/`checkedOutBy`)
and append to `history[]`.

The session JWT now also carries `userId` (added alongside the existing
`phone`/`tenantId`/`level` claims — see `lib/auth.js` `issueSession`) so
`createdBy`/history `by` fields can be stamped without an extra query per
request. Sessions issued *before* this change won't have `userId` until the
user logs in again (JWTs aren't reissued on every request).

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/guests?search=` | Search tenant's guests by name/phone/email (limit 20) |
| POST | `/api/guests` | `{ name, email, phone, nationality }` |
| GET | `/api/guests/:id` | Get one guest |
| PATCH | `/api/guests/:id` | Partial update |
| GET | `/api/reservations?propertyId=&status=&search=&from=&to=` | List/filter/search (search matches reservation code or guest name/phone; `from`/`to` filter by date-range overlap) |
| GET | `/api/reservations/:id` | Full detail, guest/rooms/createdBy/history populated |
| POST | `/api/reservations` | `{ propertyId, guestId \| guest:{name,email,phone,nationality}, checkInDate, checkOutDate, rooms:[{roomId,nightlyRate}], advancePaid }` |
| PATCH | `/api/reservations/:id/cancel` | `{ reason }` — only from `confirmed` |
| PATCH | `/api/reservations/:id/check-in` | No body — only from `confirmed`; sets every room `occupied` |
| PATCH | `/api/reservations/:id/check-out` | No body — only from `checked_in`; sets every room `dirty` |

## Not yet wired up

- ~~The frontend (`frontend/`) still simulates these calls with `setTimeout`~~
  — wired up: `frontend/src/lib/api.js` calls this API directly and
  `RequireAuth`/`AuthContext` gate the app on a real session (`/api/auth/me`).
- No real WhatsApp/SMS provider — OTP codes are logged to the console outside
  production (`NODE_ENV !== "production"`).
- No routes beyond auth + properties + reservations (billing, invoices,
  check-in/out, etc.) — this is Phase 1 (PRD.md §11) only.
- No "invite a teammate" flow. `register/verify-otp` always creates a brand
  new `Tenant` + an `Admin` role with full permissions for the user it
  creates — by design, every phone number that completes registration is the
  permanent Admin of the tenant it created. When Receptionist/Manager/etc.
  invites are built, they need a **separate** endpoint that creates a `User`
  scoped to an *existing* tenant (with a non-Admin role, restricted
  `propertyIds`) — it must not reuse `register/verify-otp`, or every invited
  teammate would become an Admin of their own new tenant.
