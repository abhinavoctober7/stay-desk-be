import { Router } from "express"
import { listProperties, createProperty, getProperty, updateProperty } from "../controllers/property.controller.js"
import { requireAuth } from "../lib/auth.js"

const router = Router()

router.use(requireAuth)
router.get("/", listProperties)
router.post("/", createProperty)
router.get("/:id", getProperty)
router.patch("/:id", updateProperty)

export default router
