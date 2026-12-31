import assert from "node:assert/strict"
import { it } from "node:test"
import { GrammyError, type Api } from "grammy"
import {
  TherapyReminderPoll,
  createClaimedSender,
  reminderCapability,
  psychologistReminderText,
  creatorReminderText,
  renderReminder,
  type ReminderClaim,
  type ReminderCandidate,
  type ReminderReport,
  type ReminderReportStore,
} from "@/components/NotificationListener/therapyReminders"

const session = { userId: "a".repeat(24), telegramId: "101" }
const candidate: ReminderCandidate = {
  ...session,
  requestId: "b".repeat(24),
  assignmentRevision: 7,
  stage: "psychologist3",
}
const expiresAt = "2026-12-30T12:00:00.000Z"
const claim: ReminderClaim = {
  ...candidate,
  capability: reminderCapability,
  claimId: "123e4567-e89b-42d3-a456-426614174000",
  expiresAt,
}
function store() {
  const rows = new Map<string, ReminderReport>()
  return {
    rows,
    save: async (r: ReminderReport) => {
      if (!rows.has(r._id)) rows.set(r._id, structuredClone(r))
    },
    pending: async () => [...rows.values()],
    remove: async (id: string) => {
      rows.delete(id)
    },
  } satisfies ReminderReportStore & { rows: Map<string, ReminderReport> }
}
function harness(
  options: {
    at?: number
    failure?: unknown
    ack?: boolean
    check?: (n: number) => boolean
    current?: () => boolean
    recheck?: (c: ReminderClaim) => ReminderClaim | false
    candidates?: ReminderCandidate[]
  } = {}
) {
  const reports = store()
  const calls: { event: string; payload: Record<string, unknown> }[] = []
  let sends = 0
  let checks = 0
  const poll = new TherapyReminderPoll({
    reports,
    now: () => options.at ?? Date.parse(expiresAt) - 1,
    isCurrent: async () => options.check?.(++checks) ?? true,
    send: (async () => {
      sends++
      if (options.failure) throw options.failure
      return { message_id: 81 }
    }) as unknown as Api["sendMessage"],
    emit: async <T>(event: string, raw: unknown): Promise<T> => {
      const payload = raw as Record<string, unknown>
      calls.push({ event, payload })
      if (event.endsWith("/due"))
        return {
          capability: reminderCapability,
          candidates: options.candidates ?? [candidate],
        } as T
      if (event.endsWith("/result")) return (options.ack ?? false) as T
      const currentClaim = {
        ...claim,
        requestId: payload.requestId,
      } as ReminderClaim
      return (
        payload.claimId && options.recheck
          ? options.recheck(currentClaim)
          : currentClaim
      ) as T
    },
  })
  return {
    reports,
    calls,
    sends: () => sends,
    run: () => poll.run([session], options.current ?? (() => true)),
  }
}

it("renders exact private texts, separate IDs, both routes and maximum 64-byte buttons", () => {
  for (const stage of ["psychologist3", "psychologist7", "creator7"] as const) {
    const message = renderReminder({
      ...candidate,
      stage,
      assignmentRevision: Number.MAX_SAFE_INTEGER,
    })
    assert.equal(
      message.text,
      stage === "creator7" ? creatorReminderText : psychologistReminderText
    )
    const button = message.options.reply_markup.inline_keyboard[0][0] as {
      text: string
      callback_data: string
    }
    assert.equal(button.text, "Открыть заявку")
    assert.ok(Buffer.byteLength(button.callback_data) <= 64)
    assert.deepEqual(JSON.parse(button.callback_data), {
      tr: [
        stage === "creator7" ? "m" : "p",
        candidate.requestId,
        Number.MAX_SAFE_INTEGER,
      ],
    })
    assert.doesNotMatch(message.text, /101|aaaa|bbbb|http|клиент\s+\S+@/)
  }
  assert.notDeepEqual(
    renderReminder(candidate).options,
    renderReminder({ ...candidate, requestId: "c".repeat(24) }).options
  )
})
for (const delta of [-1, 0, 1])
  it("fences expiry at boundary " + delta, async () => {
    const h = harness({ at: Date.parse(expiresAt) + delta })
    await h.run()
    assert.equal(h.sends(), delta < 0 ? 1 : 0)
    const result = h.reports.rows.get(claim.claimId)?.result
    assert.ok(result)
    assert.equal(result.outcome, delta < 0 ? "sent" : "not_called")
    const claims = h.calls.filter((c) => c.event.endsWith("/claim"))
    assert.equal(claims.length, 2)
    assert.equal(claims[1].payload.claimId, claim.claimId)
  })
for (const change of [
  "address",
  "revision",
  "stage",
  "claim",
  "expiry",
  "channel",
  "lost",
] as const)
  it("rejects revalidation substitution: " + change, async () => {
    const h = harness({
      recheck: (c) =>
        change === "address"
          ? { ...c, telegramId: "202" }
          : change === "revision"
          ? { ...c, assignmentRevision: 8 }
          : change === "stage"
          ? { ...c, stage: "creator7" }
          : change === "claim"
          ? { ...c, claimId: "other" }
          : change === "expiry"
          ? { ...c, expiresAt: "2026-12-31T12:00:00.000Z" }
          : change === "channel"
          ? ({ ...c, capability: "other" } as never)
          : false,
    })
    await h.run()
    assert.equal(h.sends(), 0)
    assert.equal(
      h.reports.rows.get(claim.claimId)?.result.outcome,
      "not_called"
    )
  })
it("does slow session checks before claim and stops on withdrawn address", async () => {
  const h = harness({ check: (n) => n < 2 })
  await h.run()
  assert.equal(h.sends(), 0)
  assert.equal(h.calls.filter((c) => c.event.endsWith("/claim")).length, 1)
  assert.equal(h.reports.rows.get(claim.claimId)?.result.outcome, "not_called")
})
it("does not start a call on the previous connection", async () => {
  let active = true
  const h = harness({
    current: () => active,
    recheck: (c) => {
      active = false
      return c
    },
  })
  await h.run()
  assert.equal(h.sends(), 0)
  assert.equal(h.reports.rows.get(claim.claimId)?.result.outcome, "not_called")
  assert.equal(h.calls.filter((c) => c.event.endsWith("/result")).length, 0)
})
for (const [failure, outcome] of [
  [new Error("connection reset"), "unknown"],
  [
    new GrammyError(
      "denied",
      { ok: false, error_code: 403, description: "Forbidden" },
      "sendMessage",
      {}
    ),
    "failed",
  ],
  [
    new GrammyError(
      "retry",
      {
        ok: false,
        error_code: 429,
        description: "Too Many Requests",
        parameters: { retry_after: 3 },
      },
      "sendMessage",
      {}
    ),
    "retryable",
  ],
] as const)
  it("records " + outcome + " without repeating Telegram", async () => {
    const h = harness({ failure })
    await h.run()
    assert.equal(h.sends(), 1)
    assert.equal(h.reports.rows.get(claim.claimId)?.result.outcome, outcome)
    const row = h.reports.rows.get(claim.claimId)
    assert.ok(row)
    assert.deepEqual(Object.keys(row).sort(), [
      "_id",
      "assignmentRevision",
      "requestId",
      "result",
      "stage",
    ])
  })
it("the injectable separate sender attempts a 429 exactly once", async () => {
  let attempts = 0
  const send = createClaimedSender("123:synthetic", async () => {
    attempts++
    return {
      ok: false,
      error_code: 429,
      description: "Too Many Requests",
      parameters: { retry_after: 1 },
    }
  })
  await assert.rejects(send("101", "synthetic"), GrammyError)
  assert.equal(attempts, 1)
})
it("restart retransmits full report key, never sends, removes only a true acknowledgement", async () => {
  const reports = store()
  const row: ReminderReport = {
    _id: claim.claimId,
    requestId: candidate.requestId,
    assignmentRevision: 7,
    stage: "creator7",
    result: { outcome: "unknown" },
  }
  await reports.save(row)
  let ack: unknown = { ok: true }
  const results: unknown[] = []
  const make = () =>
    new TherapyReminderPoll({
      reports,
      send: (() => {
        throw new Error("must not send")
      }) as never,
      isCurrent: async () => true,
      emit: async <T>(event: string, payload: unknown) => {
        if (event.endsWith("/due"))
          return { capability: reminderCapability, candidates: [] } as T
        results.push(payload)
        return ack as T
      },
    })
  await make().run([], () => true)
  assert.equal(reports.rows.size, 1)
  ack = true
  await make().run([], () => true)
  assert.equal(reports.rows.size, 0)
  assert.deepEqual(results[0], {
    capability: reminderCapability,
    claimId: row._id,
    requestId: row.requestId,
    assignmentRevision: 7,
    stage: "creator7",
    result: row.result,
  })
})
it("does not report to an older or unnegotiated API", async () => {
  const reports = store()
  await reports.save({
    _id: claim.claimId,
    ...candidate,
    result: { outcome: "unknown" },
  })
  const events: string[] = []
  const poll = new TherapyReminderPoll({
    reports,
    send: (() => {
      throw new Error("must not send")
    }) as never,
    isCurrent: async () => true,
    emit: async <T>(event: string) => {
      events.push(event)
      return { candidates: [] } as T
    },
  })
  await poll.run([session], () => true)
  assert.deepEqual(events, ["therapy-reminders/due"])
  assert.equal(reports.rows.size, 1)
})

it("a lost claim acknowledgement never permits sending, and an error in one row does not block the next", async (t) => {
  t.mock.method(console, "error", () => undefined)
  const next = { ...candidate, requestId: "c".repeat(24) }
  const reports = store()
  let sends = 0
  const poll = new TherapyReminderPoll({
    reports,
    isCurrent: async () => true,
    now: () => Date.parse(expiresAt) - 1,
    send: (async () => {
      sends++
      return { message_id: 4 }
    }) as never,
    emit: async <T>(event: string, input: unknown): Promise<T> => {
      const payload = input as { requestId?: string }
      if (event.endsWith("/due"))
        return {
          capability: reminderCapability,
          candidates: [candidate, next],
        } as T
      if (event.endsWith("/result")) return true as T
      if (payload.requestId === candidate.requestId)
        throw new Error("Lost claim ACK")
      return { ...claim, ...next } as T
    },
  })
  await poll.run([session], () => true)
  assert.equal(sends, 1)
  assert.equal(reports.rows.size, 0)
})
it("overlapping polls cannot send twice while a claimed Telegram call is pending", async () => {
  const sending = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let sends = 0
  const poll = new TherapyReminderPoll({
    reports: store(),
    isCurrent: async () => true,
    now: () => Date.parse(expiresAt) - 1,
    send: (async () => {
      sends++
      sending.resolve()
      await release.promise
      return { message_id: 1 }
    }) as never,
    emit: async <T>(event: string): Promise<T> =>
      (event.endsWith("/due")
        ? { capability: reminderCapability, candidates: [candidate] }
        : event.endsWith("/claim")
        ? claim
        : true) as T,
  })
  const first = poll.run([session], () => true)
  await sending.promise
  await poll.run([session], () => true)
  assert.equal(sends, 1)
  release.resolve()
  await first
})

it("a failed durable save preserves the receipt and a repeated claim cannot resend", async (t) => {
  t.mock.method(console, "error", () => undefined)
  const reports = store()
  let fails = true
  let sends = 0
  const results: unknown[] = []
  const poll = new TherapyReminderPoll({
    reports: {
      ...reports,
      save: async (row) => {
        if (fails) throw new Error("Synthetic journal outage")
        await reports.save(row)
      },
    },
    isCurrent: async () => true,
    now: () => Date.parse(expiresAt) - 1,
    send: (async () => {
      sends++
      return { message_id: 81 }
    }) as never,
    emit: async <T>(event: string, payload: unknown): Promise<T> => {
      if (event.endsWith("/due"))
        return {
          capability: reminderCapability,
          candidates: [candidate, candidate],
        } as T
      if (event.endsWith("/claim")) return claim as T
      results.push(payload)
      assert.equal(
        reports.rows.size,
        1,
        "durable save must precede acknowledgement"
      )
      return true as T
    },
  })
  await poll.run([session], () => true)
  assert.equal(sends, 1)
  assert.equal(results.length, 0)
  fails = false
  await poll.run([session], () => true)
  assert.equal(sends, 1)
  assert.equal(results.length, 1)
  assert.equal(reports.rows.size, 0)
})

it("a durable report fences a repeated claim after restart even if due returns it", async () => {
  const reports = store()
  let sends = 0
  let results = 0
  await reports.save({
    _id: claim.claimId,
    requestId: candidate.requestId,
    assignmentRevision: candidate.assignmentRevision,
    stage: candidate.stage,
    result: { outcome: "unknown" },
  })
  const poll = new TherapyReminderPoll({
    reports,
    isCurrent: async () => true,
    now: () => Date.parse(expiresAt) - 1,
    send: (async () => {
      sends++
      return { message_id: 81 }
    }) as never,
    emit: async <T>(event: string): Promise<T> => {
      if (event.endsWith("/result")) results++
      return (
        event.endsWith("/due")
          ? { capability: reminderCapability, candidates: [candidate] }
          : event.endsWith("/claim")
          ? claim
          : true
      ) as T
    },
  })
  await poll.run([session], () => true)
  assert.equal(sends, 0)
  assert.equal(results, 1)
  assert.equal(reports.rows.size, 0)
})
