import mongoose from "mongoose"
import { env } from "../config/env.js"

// `npm run dev:memory` spins up a real, disposable in-process MongoDB — useful
// for local development/testing without installing MongoDB. Never used when
// USE_MEMORY_DB isn't set, so production always needs a real MONGODB_URI.
async function startMemoryServer() {
  const { MongoMemoryServer } = await import("mongodb-memory-server")
  const server = await MongoMemoryServer.create()
  return server.getUri()
}

export async function connectDb() {
  const uri = env.useMemoryDb ? await startMemoryServer() : env.mongodbUri
  await mongoose.connect(uri)
  console.log(`✅ MongoDB connected${env.useMemoryDb ? " (in-memory, dev only)" : ""}`)
}
