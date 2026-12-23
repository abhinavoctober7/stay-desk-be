import { Router } from "express"
import { listRooms, createRoom, bulkCreateRooms, updateRoom, deleteRoom, updateRoomStatus } from "../controllers/room.controller.js"
import { requireAuth } from "../lib/auth.js"

const router = Router()

router.use(requireAuth)
router.get("/", listRooms)
router.post("/bulk", bulkCreateRooms)
router.post("/", createRoom)
router.patch("/:id", updateRoom)
router.delete("/:id", deleteRoom)
router.patch("/:id/status", updateRoomStatus)

export default router
