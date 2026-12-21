import jwt from "jsonwebtoken"
import User from "../models/User.js"
import { env } from "../config/env.js"

const JWT_SECRET = env.jwtSecret
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7 // 7 days

export const SESSION_COOKIE = "session_token"

// --- Cookie plumbing ----------------------------------------------------------
// Frontend (Vercel) and backend (Render) live on different sites, so the
// session cookie must be SameSite=None (which requires Secure) to survive a
// cross-site fetch. Local dev keeps Lax since localhost:5173 -> localhost:4000
// is cross-origin but same-site.
export function setAuthCookie(res, token) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: env.isProduction ? "none" : "lax",
    secure: env.isProduction,
    path: "/",
    maxAge: SESSION_TTL_SECONDS * 1000,
  })
}

export function clearAuthCookie(res) {
  res.cookie(SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: env.isProduction ? "none" : "lax",
    secure: env.isProduction,
    path: "/",
    maxAge: 0,
  })
}

// --- Session reads ------------------------------------------------------------

// Returns the decoded token claims ({ phone, tenantId, level, userId }) or null.
// Every protected handler reads identity/scope from here.
export function getSession(req) {
  const token = req.cookies?.[SESSION_COOKIE]
  if (!token) return null
  try {
    return jwt.verify(token, JWT_SECRET)
  } catch {
    return null
  }
}

// Express middleware: attaches req.auth, or responds 401 if not authenticated.
export function requireAuth(req, res, next) {
  const session = getSession(req)
  if (!session) return res.status(401).json({ error: "Unauthorized" })
  req.auth = session
  next()
}

// Signs a fresh JWT and sets it as the httpOnly session cookie. Call this
// right after a successful OTP verification.
export async function issueSession(res, { phone }) {
  // Carry the user's tenant + level + id in the token so protected routes can
  // scope by it (and stamp created_by/checked_in_by-style fields) without
  // re-querying on every request.
  const user = await User.findOne({ phoneNumber: phone }).select("tenantId level").lean()

  const token = jwt.sign(
    { phone, tenantId: user?.tenantId ?? null, level: user?.level ?? null, userId: user?._id ?? null },
    JWT_SECRET,
    { expiresIn: SESSION_TTL_SECONDS }
  )
  setAuthCookie(res, token)
}
