import { Router } from "express"
import { listRooms, createRoom, deleteRoom, updateRoomStatus } from "../controllers/room.controller.js"
import { requireAuth } from "../lib/auth.js"

const router = Router()

router.use(requireAuth)
router.get("/", listRooms)
router.post("/", createRoom)
router.delete("/:id", deleteRoom)
router.patch("/:id/status", updateRoomStatus)

export default router
