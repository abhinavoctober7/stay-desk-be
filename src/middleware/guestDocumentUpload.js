import crypto from "crypto"
import path from "path"
import fs from "fs"
import multer from "multer"

const UPLOAD_DIR = path.join(process.cwd(), "uploads", "guest-documents")
fs.mkdirSync(UPLOAD_DIR, { recursive: true })

const ALLOWED_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"]

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || ".jpg"
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${ext}`)
  },
})

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      return cb(new Error("Only JPEG, PNG, or WEBP images are allowed."))
    }
    cb(null, true)
  },
}).fields([
  { name: "idScanFront", maxCount: 1 },
  { name: "idScanBack", maxCount: 1 },
])

// Guest ID-proof scans (e.g. Aadhaar front + back) attached while creating a
// guest — up to two images, 5MB cap each. Served back from /uploads (see
// app.js). Wrapped so multer/fileFilter errors reach errorHandler.js as a
// normal 400 instead of an unhandled 500 (multer's own errors don't set
// `.status`).
export function uploadGuestDocument(req, res, next) {
  upload(req, res, (err) => {
    if (!err) return next()
    err.status = 400
    err.message = err.code === "LIMIT_FILE_SIZE" ? "Image must be 5MB or smaller." : err.message
    next(err)
  })
}

// In-memory, single-file upload for the Aadhaar-scan-extraction endpoint
// (guest.controller.js scanAadhaarDocument) — this image is only forwarded
// to the n8n webhook and never written to disk here (the final submit still
// goes through uploadGuestDocument above, which does persist it).
const scanUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      return cb(new Error("Only JPEG, PNG, or WEBP images are allowed."))
    }
    cb(null, true)
  },
}).single("image")

export function uploadAadhaarScanImage(req, res, next) {
  scanUpload(req, res, (err) => {
    if (!err) return next()
    err.status = 400
    err.message = err.code === "LIMIT_FILE_SIZE" ? "Image must be 5MB or smaller." : err.message
    next(err)
  })
}
