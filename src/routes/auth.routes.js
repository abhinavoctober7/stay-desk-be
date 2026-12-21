import { Router } from "express"
import {
  registerSendOtp,
  registerVerifyOtp,
  loginSendOtp,
  loginVerifyOtp,
  logout,
  me,
} from "../controllers/auth.controller.js"
import { requireAuth } from "../lib/auth.js"

const router = Router()

router.post("/register/send-otp", registerSendOtp)
router.post("/register/verify-otp", registerVerifyOtp)

router.post("/login/send-otp", loginSendOtp)
router.post("/login/verify-otp", loginVerifyOtp)

router.post("/logout", logout)

router.get("/me", requireAuth, me)

export default router
