import { Router } from "express"
import {
  listReservations,
  getReservation,
  createReservation,
  updateReservation,
  cancelReservation,
  markNoShow,
  checkInReservation,
  checkOutReservation,
  transferRoom,
  changeCheckoutDate,
  addPayment,
  addCharge,
  addDiscount,
} from "../controllers/reservation.controller.js"
import { requireAuth } from "../lib/auth.js"

const router = Router()

router.use(requireAuth)
router.get("/", listReservations)
router.get("/:id", getReservation)
router.post("/", createReservation)
router.patch("/:id", updateReservation)
router.patch("/:id/cancel", cancelReservation)
router.patch("/:id/no-show", markNoShow)
router.patch("/:id/check-in", checkInReservation)
router.patch("/:id/check-out", checkOutReservation)
router.patch("/:id/transfer-room", transferRoom)
router.patch("/:id/checkout-date", changeCheckoutDate)
router.post("/:id/payments", addPayment)
router.post("/:id/charges", addCharge)
router.post("/:id/discounts", addDiscount)

export default router
