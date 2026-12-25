import { Router } from "express"
import { searchGuests, getGuest, createGuest, updateGuest } from "../controllers/guest.controller.js"
import { requireAuth } from "../lib/auth.js"
import { uploadGuestDocument } from "../middleware/guestDocumentUpload.js"

const router = Router()

router.use(requireAuth)
router.get("/", searchGuests)
router.get("/:id", getGuest)
router.post("/", uploadGuestDocument, createGuest)
router.patch("/:id", updateGuest)

export default router
