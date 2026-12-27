import mongoose from "mongoose"
import { env } from "../config/env.js"

// `npm run dev:memory` spins up a real, disposable in-process MongoDB — useful
// for local development/testing without installing MongoDB. Never used when
// USE_MEMORY_DB isn't set, so production always needs a real MONGODB_URI.
// A single-node replica set (not a plain standalone MongoMemoryServer) so
// multi-document transactions — reservation.controller.js's createReservation
// guard — work in dev:memory too, not just against the real Atlas cluster.
async function startMemoryServer() {
  const { MongoMemoryReplSet } = await import("mongodb-memory-server")
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  return replSet.getUri()
}

export async function connectDb() {
  const uri = env.useMemoryDb ? await startMemoryServer() : env.mongodbUri
  await mongoose.connect(uri)
  console.log(`✅ MongoDB connected${env.useMemoryDb ? " (in-memory, dev only)" : ""}`)
}
