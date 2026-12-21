import multer from "multer"
import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Local disk storage for now — swap for S3 (PRD.md §9) before production;
// nothing else in this codebase depends on the storage mechanism, only on
// the public `/uploads/...` URL shape returned by the upload endpoint.
export const UPLOADS_DIR = path.join(__dirname, "../../uploads")
const LOGOS_DIR = path.join(UPLOADS_DIR, "logos")

fs.mkdirSync(LOGOS_DIR, { recursive: true })

const ALLOWED_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/svg+xml"])
const MAX_LOGO_SIZE_BYTES = 2 * 1024 * 1024 // 2MB

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, LOGOS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || ""
    cb(null, `${req.params.id}-${Date.now()}${ext}`)
  },
})

// `.single("logo")` — call as `uploadLogo(req, res, callback)`, not as a
// plain route middleware, so controllers can catch its errors directly
// (badRequest with the real message) instead of the generic 500 handler.
export const uploadLogo = multer({
  storage,
  limits: { fileSize: MAX_LOGO_SIZE_BYTES },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
      return cb(new Error("Logo must be a PNG, JPEG, WebP or SVG image."))
    }
    cb(null, true)
  },
}).single("logo")
