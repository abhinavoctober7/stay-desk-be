import { Router } from "express"
import {
  listReservations,
  getReservation,
  createReservation,
  cancelReservation,
  checkInReservation,
  checkOutReservation,
} from "../controllers/reservation.controller.js"
import { requireAuth } from "../lib/auth.js"

const router = Router()

router.use(requireAuth)
router.get("/", listReservations)
router.get("/:id", getReservation)
router.post("/", createReservation)
router.patch("/:id/cancel", cancelReservation)
router.patch("/:id/check-in", checkInReservation)
router.patch("/:id/check-out", checkOutReservation)

export default router
