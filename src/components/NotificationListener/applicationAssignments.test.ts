import assert from "node:assert/strict"
import test from "node:test"
import { GrammyError } from "grammy"
import {
  ApplicationAssignmentPoll,
  assignmentCapability,
  type AssignmentReportStore,
} from "./applicationAssignments"

const session = { userId: "507f1f77bcf86cd799439031", telegramId: "1234567" }
const candidate = {
  ...session,
  applicationId: "507f1f77bcf86cd799439032",
  key: "one-version",
}
const requestCard = {
  requestId: "507f1f77bcf86cd799439033",
  revision: Number.MAX_SAFE_INTEGER,
}
const baseClaim = {
  claimId: "claim-1",
  telegramId: session.telegramId,
  applicationId: candidate.applicationId,
  formType: "specialist_request",
  duties: ["coordinator", "psychologist"],
  requestCard,
  adminUrl:
    "https://www.example.test/ru/admin/applications?applicationId=" +
    candidate.applicationId,
}

function scenario(
  send: ConstructorParameters<typeof ApplicationAssignmentPoll>[0]["send"]
) {
  type Report = Awaited<ReturnType<AssignmentReportStore["pending"]>>[number]
  const buffered = new Map<string, Report>()
  const reports: AssignmentReportStore = {
    async save(report) {
      buffered.set(report._id, structuredClone(report))
    },
    async pending() {
      return [...buffered.values()]
    },
    async remove(id) {
      buffered.delete(id)
    },
  }
  const state = {
    claims: 0,
    resultAck: true,
    available: true,
    plain: false,
    claimable: true,
  }
  const sentReports: unknown[] = []
  const dependencies: ConstructorParameters<
    typeof ApplicationAssignmentPoll
  >[0] = {
    reports,
    send,
    isCurrent: async () => state.available,
    emit: async <T>(event: string, input: unknown) => {
      const payload = JSON.parse(JSON.stringify(input))
      assert.equal(payload.capability, assignmentCapability)
      if (event.endsWith("/due")) {
        return {
          capability: assignmentCapability,
          candidates:
            state.claimable && payload.sessions.length ? [candidate] : [],
        } as T
      }
      if (event.endsWith("/claim")) {
        assert.deepEqual(payload.session, session)
        state.claims++
        state.claimable = false
        return {
          ...baseClaim,
          plain: state.plain,
          claimId: `claim-${state.claims}`,
        } as T
      }
      assert.equal(event, "application-assignments/result")
      sentReports.push(payload)
      if (state.resultAck && payload.result.outcome === "markup") {
        state.plain = true
        state.claimable = true
      }
      return state.resultAck as T
    },
  }
  return { dependencies, state, sentReports, buffered }
}

test("a lost report acknowledgement replays the durable receipt after a bot restart", async () => {
  let sends = 0
  const { dependencies, state, sentReports, buffered } = scenario(
    async (_id, text, options) => {
      sends++
      assert.match(text, /Вам назначена заявка/)
      assert.doesNotMatch(text, /контакт|заявитель/)
      assert.ok(
        options?.reply_markup && "inline_keyboard" in options.reply_markup
      )
      const [button] = options.reply_markup.inline_keyboard[0]
      assert.equal(button.text, "Перейти")
      assert.ok("callback_data" in button && button.callback_data)
      assert.deepEqual(JSON.parse(button.callback_data), {
        requestCard: [requestCard.requestId, requestCard.revision],
      })
      assert.ok(Buffer.byteLength(button.callback_data) <= 64)
      return { message_id: 42 } as Awaited<ReturnType<typeof dependencies.send>>
    }
  )
  state.resultAck = false
  await new ApplicationAssignmentPoll(dependencies).run([session], () => true)
  assert.deepEqual(buffered.get("claim-1"), {
    _id: "claim-1",
    result: { outcome: "sent", messageId: 42 },
  })
  state.resultAck = true
  await new ApplicationAssignmentPoll(dependencies).run([session], () => true)
  assert.equal(sends, 1)
  assert.equal(state.claims, 1)
  assert.equal(buffered.size, 0)
  assert.deepEqual(sentReports[0], sentReports[1])
})

test("an unknown Telegram response never causes a plain-text resend", async () => {
  let sends = 0
  const { dependencies, state, sentReports } = scenario(async () => {
    sends++
    throw new Error("Connection closed after submission")
  })
  const poll = new ApplicationAssignmentPoll(dependencies)
  await poll.run([session], () => true)
  await poll.run([session], () => true)
  assert.equal(state.claims, 1)
  assert.equal(sends, 1)
  assert.deepEqual(sentReports, [
    {
      capability: assignmentCapability,
      claimId: "claim-1",
      result: { outcome: "unknown" },
    },
  ])
})

test("a definitive markup rejection permits only a fresh current claim with a plain message", async () => {
  let sends = 0
  const { dependencies, state, sentReports } = scenario(
    async (_id, text, options) => {
      if (++sends === 1) {
        throw new GrammyError(
          "Bad request",
          {
            ok: false,
            error_code: 400,
            description: "Bad Request: BUTTON_URL_INVALID",
          },
          "sendMessage",
          {}
        )
      }
      assert.equal(options, undefined)
      assert.match(text, /https:\/\/www\.example\.test/)
      return { message_id: 43 } as Awaited<ReturnType<typeof dependencies.send>>
    }
  )
  const poll = new ApplicationAssignmentPoll(dependencies)
  await poll.run([session], () => true)
  await poll.run([session], () => true)
  assert.equal(state.claims, 2)
  assert.equal(sentReports.length, 2)
  assert.equal(sends, 2)
})

test("a stale private session does not claim the item displayed by due-list", async () => {
  const { dependencies, state } = scenario(async () => {
    throw new Error("Unexpected send")
  })
  state.available = false
  await new ApplicationAssignmentPoll(dependencies).run([session], () => true)
  assert.equal(state.claims, 0)
})

test("MSG-01/05: a denied current claim cannot send even when due contained an old candidate", async () => {
  let sends = 0
  const { dependencies } = scenario(async () => {
    sends++
    return { message_id: 42 } as Awaited<ReturnType<typeof dependencies.send>>
  })
  const emit = dependencies.emit
  let claims = 0
  dependencies.emit = <T>(event: string, input: unknown) => {
    if (event.endsWith("/claim")) { claims++; return Promise.resolve(false as T) }
    return emit<T>(event, input)
  }
  await new ApplicationAssignmentPoll(dependencies).run([session], () => true)
  assert.equal(claims, 1)
  assert.equal(sends, 0)
})

test("MSG-01/05: disabling new assignments still flushes a lost report after restart", async () => {
  let sends = 0
  const { dependencies, state, buffered, sentReports } = scenario(async () => {
    sends++
    return { message_id: 42 } as Awaited<ReturnType<typeof dependencies.send>>
  })
  state.resultAck = false
  await new ApplicationAssignmentPoll(dependencies).run([session], () => true)
  assert.equal(buffered.size, 1)
  state.available = false
  state.claimable = false
  state.resultAck = true
  await new ApplicationAssignmentPoll(dependencies).run([], () => true)
  assert.equal(sends, 1)
  assert.equal(state.claims, 1)
  assert.equal(buffered.size, 0)
  assert.deepEqual(sentReports[0], sentReports[1])
})

for (const [code, outcome, parameters] of [
  [429, "retryable", { retry_after: 17 }],
  [403, "failed", undefined],
] as const) {
  test(`reports a definitive Telegram ${code} response as ${outcome}`, async () => {
    const { dependencies, state, sentReports } = scenario(async () => {
      throw new GrammyError(
        "Telegram refused the send",
        {
          ok: false,
          error_code: code,
          description: "Synthetic Telegram response",
          parameters,
        },
        "sendMessage",
        {}
      )
    })
    const poll = new ApplicationAssignmentPoll(dependencies)
    await poll.run([session], () => true)
    assert.equal(state.claims, 1)
    assert.deepEqual(sentReports, [
      {
        capability: assignmentCapability,
        claimId: "claim-1",
        result: parameters ? { outcome, retryAfter: 17 } : { outcome },
      },
    ])
  })
}
