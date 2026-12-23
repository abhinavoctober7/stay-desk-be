import { Router } from "express"
import { listRoomTypes, createRoomType, updateRoomType, deleteRoomType } from "../controllers/roomType.controller.js"
import { requireAuth } from "../lib/auth.js"

const router = Router()

router.use(requireAuth)
router.get("/", listRoomTypes)
router.post("/", createRoomType)
router.patch("/:id", updateRoomType)
router.delete("/:id", deleteRoomType)

export default router
