import assert from "node:assert/strict"
import { it } from "node:test"
import mongoose from "mongoose"
import {
  mongoReminderReports,
  TherapyReminderPoll,
  reminderCapability,
  type ReminderReport,
} from "@/components/NotificationListener/therapyReminders"
import { mongoAssignmentReports } from "@/components/NotificationListener/applicationAssignments"
import { getReminderIntegrationConfig } from "./helpers/mongo"

it("Mongo reminder journal survives reopen and reassignment; 200 reports are isolated from primary receipts", async (t) => {
  const config = getReminderIntegrationConfig()
  if (!config) return t.skip("Isolated reminder MongoDB is required")
  const connect = () =>
    mongoose
      .createConnection(config.url, {
        dbName: config.dbName,
        serverSelectionTimeoutMS: 3000,
      })
      .asPromise()
  let connection = await connect()
  const database = () => {
    assert.ok(connection.db)
    return connection.db
  }
  t.after(async () => {
    try {
      await database().collection(reportsCollection).drop()
      await database().collection(primaryCollection).drop()
    } finally {
      await connection.close()
    }
  })
  const suffix = new mongoose.Types.ObjectId().toHexString()
  const reportsCollection = "therapy_reminder_reports_" + suffix
  const primaryCollection = "application_assignment_reports_" + suffix
  const reports = mongoReminderReports(database().collection(reportsCollection))
  const requestId = "a".repeat(24)
  const first: ReminderReport = {
    _id: "123e4567-e89b-42d3-a456-426614174000",
    requestId,
    assignmentRevision: 1,
    stage: "psychologist7",
    result: { outcome: "sent", messageId: 31 },
  }
  await reports.save(first)
  // The first durable result is immutable, including when later calls reuse its id.
  await reports.save({
    ...first,
    assignmentRevision: 3,
    stage: "creator7",
    result: { outcome: "unknown" },
  })
  for (let i = 1; i < 200; i++)
    await reports.save({
      ...first,
      _id: "123e4567-e89b-42d3-a456-" + String(426614174000 + i),
    })
  const primary = mongoAssignmentReports(
    database().collection(primaryCollection)
  )
  await primary.save({
    _id: "primary",
    result: { outcome: "sent", messageId: 32 },
  })
  assert.equal((await primary.pending()).length, 1)
  await connection.close()
  connection = await connect()
  const reopened = mongoReminderReports(
    database().collection(reportsCollection)
  )
  assert.equal((await reopened.pending()).length, 200)
  assert.deepEqual(
    (await reopened.pending()).find((r) => r._id === first._id),
    first
  )
  const acknowledged: unknown[] = []
  const poll = new TherapyReminderPoll({
    reports: reopened,
    isCurrent: async () => true,
    send: (() => {
      throw new Error("Restart may only repeat reports")
    }) as never,
    emit: async <T>(event: string, payload: unknown): Promise<T> => {
      if (event.endsWith("/due"))
        return { capability: reminderCapability, candidates: [] } as T
      acknowledged.push(payload)
      return true as T
    },
  })
  await poll.run([], () => true)
  assert.equal(acknowledged.length, 200)
  assert.ok(
    acknowledged.some(
      (r) =>
        JSON.stringify(r) ===
        JSON.stringify({
          capability: reminderCapability,
          claimId: first._id,
          requestId,
          assignmentRevision: 1,
          stage: "psychologist7",
          result: first.result,
        })
    )
  )
  assert.equal((await reopened.pending()).length, 0)
  assert.equal(
    (
      await mongoAssignmentReports(
        database().collection(primaryCollection)
      ).pending()
    ).length,
    1
  )
})
