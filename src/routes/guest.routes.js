import { Router } from "express"
import { searchGuests, getGuest, createGuest, updateGuest } from "../controllers/guest.controller.js"
import { requireAuth } from "../lib/auth.js"

const router = Router()

router.use(requireAuth)
router.get("/", searchGuests)
router.get("/:id", getGuest)
router.post("/", createGuest)
router.patch("/:id", updateGuest)

export default router
