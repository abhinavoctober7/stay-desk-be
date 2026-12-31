import { Router } from "express"
import authRoutes from "./auth.routes.js"
import propertyRoutes from "./property.routes.js"
import roomTypeRoutes from "./roomType.routes.js"
import roomRoutes from "./room.routes.js"
import guestRoutes from "./guest.routes.js"
import bookingRoutes from "./booking.routes.js"

const router = Router()

router.use("/auth", authRoutes)
router.use("/properties", propertyRoutes)
router.use("/room-types", roomTypeRoutes)
router.use("/rooms", roomRoutes)
router.use("/guests", guestRoutes)
router.use("/bookings", bookingRoutes)

export default router
