import { Router } from "express"
import {
  searchGuests,
  getGuest,
  createGuest,
  updateGuest,
  addGuestDocument,
  scanAadhaarDocument,
  findGuestByAadhaar,
} from "../controllers/guest.controller.js"
import { requireAuth } from "../lib/auth.js"
import { uploadGuestDocument, uploadAadhaarScanImage } from "../middleware/guestDocumentUpload.js"

const router = Router()

router.use(requireAuth)
router.get("/", searchGuests)
router.get("/lookup-by-aadhaar", findGuestByAadhaar)
router.get("/:id", getGuest)
router.post("/", uploadGuestDocument, createGuest)
router.post("/scan-aadhaar", uploadAadhaarScanImage, scanAadhaarDocument)
router.patch("/:id", updateGuest)
router.post("/:id/documents", uploadGuestDocument, addGuestDocument)

export default router
