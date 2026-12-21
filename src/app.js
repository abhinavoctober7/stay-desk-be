import express from "express"
import cors from "cors"
import cookieParser from "cookie-parser"
import routes from "./routes/index.js"
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js"
import { env } from "./config/env.js"
import { UPLOADS_DIR } from "./middleware/upload.js"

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

  app.get("/health", (req, res) => res.json({ ok: true }))
  app.use("/uploads", express.static(UPLOADS_DIR))
  app.use("/api", routes)

  app.use(notFoundHandler)
  app.use(errorHandler)

  return app
}
