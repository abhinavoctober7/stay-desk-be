import { Router } from "express"
import {
  listProperties,
  createProperty,
  getProperty,
  updateProperty,
  uploadPropertyLogo,
  removePropertyLogo,
} from "../controllers/property.controller.js"
import { requireAuth } from "../lib/auth.js"

const router = Router()

router.use(requireAuth)
router.get("/", listProperties)
router.post("/", createProperty)
router.get("/:id", getProperty)
router.patch("/:id", updateProperty)
router.post("/:id/logo", uploadPropertyLogo)
router.delete("/:id/logo", removePropertyLogo)

export default router
