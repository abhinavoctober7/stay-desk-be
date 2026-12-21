import { Router } from "express"
import { listRoomTypes, createRoomType, deleteRoomType } from "../controllers/roomType.controller.js"
import { requireAuth } from "../lib/auth.js"

const router = Router()

router.use(requireAuth)
router.get("/", listRoomTypes)
router.post("/", createRoomType)
router.delete("/:id", deleteRoomType)

export default router
