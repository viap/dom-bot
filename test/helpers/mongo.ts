import { getSessions } from "@/services/db/connectDB"
import mongoose from "mongoose"

export function getMongoIntegrationConfig():
  | { url: string; dbName: string }
  | undefined {
  const url = process.env.DOM_BOT_TEST_MONGO_URL
  const dbName = process.env.DOM_BOT_TEST_MONGO_DB_NAME

  if (!url || !dbName) {
    return undefined
  }

  if (!/test/i.test(dbName)) {
    throw new Error(
      "DOM_BOT_TEST_MONGO_DB_NAME must clearly be a test database"
    )
  }

  return { url, dbName }
}

export function getReminderIntegrationConfig() {
  const config = getMongoIntegrationConfig()
  if (!config) return undefined
  const uri = new URL(config.url)
  if (
    uri.protocol !== "mongodb:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(uri.hostname) ||
    uri.username ||
    uri.password ||
    uri.search ||
    uri.hash ||
    !["", "/", "/" + config.dbName].includes(uri.pathname) ||
    !/(^|_)test(_|$)/i.test(config.dbName)
  )
    throw new Error("Expected a dedicated local reminder test database")
  return config
}

export async function createMongoIntegrationConnection() {
  const config = getMongoIntegrationConfig()
  if (!config) return undefined

  const connection = await mongoose
    .createConnection(config.url, {
      dbName: config.dbName,
      serverSelectionTimeoutMS: 5000,
    })
    .asPromise()

  await getSessions(connection).deleteMany({})

  return connection
}
