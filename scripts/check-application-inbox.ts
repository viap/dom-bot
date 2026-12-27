import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import * as MongoStorage from "@grammyjs/storage-mongodb"
import mongoose from "mongoose"
import { SessionData } from "@/common/types/sessionData"
import { getSessions } from "@/services/db/connectDB"
import { applicationInboxHarness } from "../test/helpers/applicationInboxHarness"
import {
  checkLostAckReadRecovery,
  requireLoopback,
  startApplicationInboxFaultProxy,
} from "../test/helpers/applicationInboxHttp"
import { getMongoIntegrationConfig } from "../test/helpers/mongo"

// Explicitly invoked joint check only. No bootstrap, dotenv, polling or Telegram.
// Fixtures must reference sent messages owned by synthetic Telegram identities
// already prepared by the API harness in its isolated applications test DB.
type Fixture = {
  synthetic: true
  applicationId: string
  telegramUserId: number
  privateChatId: number
  replyToTelegramMessageId: number
  telegramMessageId: number
  text: string
  native: boolean
  timeout: boolean
}

const fixturePath = process.argv[2]
assert.ok(
  fixturePath,
  "Usage: rtk proxy node --import tsx scripts/check-application-inbox.ts /tmp/synthetic-inbox-fixtures.json"
)
const fixtures: Fixture[] = JSON.parse(await readFile(fixturePath, "utf8"))
assert.ok(Array.isArray(fixtures) && fixtures.length > 0)
for (const f of fixtures) {
  assert.equal(f.synthetic, true)
  assert.match(f.applicationId, /^[a-f\d]{24}$/i)
  for (const id of [
    f.telegramUserId,
    f.privateChatId,
    f.replyToTelegramMessageId,
    f.telegramMessageId,
  ])
    assert.ok(Number.isSafeInteger(id) && id > 0)
  assert.ok(
    typeof f.text === "string" &&
      f.text.startsWith("SYNTHETIC_") &&
      f.text.length < 3500
  )
  assert.equal(typeof f.native, "boolean")
  assert.equal(typeof f.timeout, "boolean")
}
const upstream = process.env.DOM_BOT_TEST_API_URL
assert.ok(upstream, "DOM_BOT_TEST_API_URL must point to the isolated local API")
requireLoopback(upstream)
assert.ok(
  process.env.API_CLIENT_NAME && process.env.API_CLIENT_PASSWORD,
  "Supply the isolated BOT client's credentials"
)
const mongo = getMongoIntegrationConfig()
assert.ok(
  mongo,
  "Both DOM_BOT_TEST_MONGO_* variables are required; this check cannot skip"
)
assert.match(mongo.url, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/?$/)
const connection = await mongoose
  .createConnection(mongo.url, {
    dbName: mongo.dbName,
    serverSelectionTimeoutMS: 5000,
  })
  .asPromise()
const proxy = await startApplicationInboxFaultProxy(upstream)
const previousUrl = process.env.API_URL
process.env.API_URL = proxy.url
try {
  for (const fixture of fixtures) {
    const adapter = new MongoStorage.MongoDBAdapter<SessionData>({
      collection: getSessions(connection),
    })
    const key = `${fixture.telegramUserId}/${fixture.privateChatId}`
    await adapter.delete(key)
    const h = applicationInboxHarness(adapter, {
      identity: {
        userId: fixture.telegramUserId,
        chatId: fixture.privateChatId,
      },
      replyToTelegramMessageId: fixture.replyToTelegramMessageId,
    })
    await checkLostAckReadRecovery(h, proxy, {
      applicationId: fixture.applicationId,
      native: fixture.native,
      messageId: fixture.telegramMessageId,
      text: fixture.text,
      timeout: fixture.timeout,
    })
    const reread = new MongoStorage.MongoDBAdapter<SessionData>({
      collection: getSessions(connection),
    })
    assert.equal(
      (await reread.read(key))?.applicationMessaging?.selectedApplicationId,
      fixture.applicationId
    )
    console.log(
      JSON.stringify({
        scenario: "MSG-06/08/09",
        native: fixture.native,
        timeout: fixture.timeout,
        writes: 1,
        listReads: 3,
        detailReads: 2,
        telegram: "fake",
        result: "passed",
      })
    )
  }
} finally {
  if (previousUrl === undefined) delete process.env.API_URL
  else process.env.API_URL = previousUrl
  await proxy.close()
  await connection.close()
}
