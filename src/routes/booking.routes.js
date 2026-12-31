import { Router } from "express"
import {
  listBookings,
  getBooking,
  createBooking,
  updateBooking,
  cancelBooking,
  markNoShow,
  checkInBooking,
  checkOutBooking,
  transferRoom,
  changeCheckoutDate,
  addPayment,
  addCharge,
  addDiscount,
} from "../controllers/booking.controller.js"
import { requireAuth } from "../lib/auth.js"

const router = Router()

router.use(requireAuth)
router.get("/", listBookings)
router.get("/:id", getBooking)
router.post("/", createBooking)
router.patch("/:id", updateBooking)
router.patch("/:id/cancel", cancelBooking)
router.patch("/:id/no-show", markNoShow)
router.patch("/:id/check-in", checkInBooking)
router.patch("/:id/check-out", checkOutBooking)
router.patch("/:id/transfer-room", transferRoom)
router.patch("/:id/checkout-date", changeCheckoutDate)
router.post("/:id/payments", addPayment)
router.post("/:id/charges", addCharge)
router.post("/:id/discounts", addDiscount)

export default router
