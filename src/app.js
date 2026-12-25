import path from "path"
import express from "express"
import cors from "cors"
import cookieParser from "cookie-parser"
import routes from "./routes/index.js"
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js"
import { env } from "./config/env.js"

export function createApp() {
  const app = express()

  app.use(
    cors({
      origin: env.clientOrigins.length > 0 ? env.clientOrigins : true,
      credentials: true,
    })
  )
  app.use(express.json())
  app.use(cookieParser())

  // Uploaded guest ID-proof scans (guestDocumentUpload.js) — served as
  // static files, linked to via `documents[].fileUrl` on the Guest model.
  app.use("/uploads", express.static(path.join(process.cwd(), "uploads")))

  app.get("/health", (req, res) => res.json({ ok: true }))
  app.use("/api", routes)

  app.use(notFoundHandler)
  app.use(errorHandler)

  return app
}
