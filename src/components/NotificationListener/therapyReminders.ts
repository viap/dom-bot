import { Api, GrammyError, InlineKeyboard, type Transformer } from "grammy"
import type { mongo } from "mongoose"
import { isCourseId } from "@/api/common/courseResponse"
import { exactDate } from "@/api/controllerTherapyRequests/assignmentSelection"
import { getSafeErrorDetails } from "@/common/utils/getSafeErrorDetails"
import type { AssignmentSession } from "@/components/NotificationListener/applicationAssignments"

export const reminderCapability = "therapy-reminders-v1"
export const reminderStages = [
  "psychologist3",
  "psychologist7",
  "creator7",
] as const
export type ReminderStage = (typeof reminderStages)[number]
export type ReminderKey = {
  requestId: string
  assignmentRevision: number
  stage: ReminderStage
}
export type ReminderCandidate = ReminderKey & AssignmentSession
export type ReminderClaim = ReminderCandidate & {
  capability: typeof reminderCapability
  claimId: string
  expiresAt: string
}
export type ReminderResult =
  | { outcome: "sent"; messageId: number }
  | { outcome: "retryable" | "not_called"; retryAfter?: number }
  | { outcome: "failed" | "unknown" }
export type ReminderReport = ReminderKey & {
  _id: string
  result: ReminderResult
}
export type ReminderReportStore = {
  save(report: ReminderReport): Promise<void>
  pending(): Promise<ReminderReport[]>
  remove(id: string): Promise<void>
}

export function mongoReminderReports(
  collection: mongo.Collection<ReminderReport>
): ReminderReportStore {
  return {
    async save({ _id, requestId, assignmentRevision, stage, result }) {
      // All routing fields must survive restart; never store recipient addresses or content.
      await collection.updateOne(
        { _id },
        { $setOnInsert: { requestId, assignmentRevision, stage, result } },
        { upsert: true }
      )
    },
    pending: () => collection.find({}).limit(200).toArray(),
    async remove(_id) {
      await collection.deleteOne({ _id })
    },
  }
}

/** A separate API instance: no automatic retry transformer, including in the test harness. */
export function createClaimedSender(
  token: string,
  transport?: Transformer
): Api["sendMessage"] {
  const api = new Api(token, { timeoutSeconds: 20 })
  if (transport) api.config.use(transport)
  return api.sendMessage.bind(api)
}

export const psychologistReminderText =
  "У вас есть заявка, которая ожидает решения.\n\nЕсли вы уже договорились с клиентом о работе, пожалуйста, примите заявку"
export const creatorReminderText =
  "Созданная вами заявка ожидает решения уже 7 дней.\n\nПожалуйста, уточните у психолога её актуальное состояние."

export function renderReminder(key: ReminderKey) {
  const callback = JSON.stringify({
    tr: [
      key.stage === "creator7" ? "m" : "p",
      key.requestId,
      key.assignmentRevision,
    ],
  })
  if (Buffer.byteLength(callback, "utf8") > 64)
    throw new Error("Invalid reminder button")
  return {
    text:
      key.stage === "creator7" ? creatorReminderText : psychologistReminderText,
    options: {
      reply_markup: new InlineKeyboard().text("Открыть заявку", callback),
    },
  }
}

function validKey(key: ReminderKey): boolean {
  return (
    !!key &&
    isCourseId(key.requestId) &&
    Number.isSafeInteger(key.assignmentRevision) &&
    key.assignmentRevision > 0 &&
    reminderStages.includes(key.stage)
  )
}
const sameKey = (a: ReminderKey, b: ReminderKey) =>
  a.requestId === b.requestId &&
  a.assignmentRevision === b.assignmentRevision &&
  a.stage === b.stage
const sameAddress = (a: AssignmentSession, b: AssignmentSession) =>
  a.userId === b.userId && a.telegramId === b.telegramId
function validClaim(
  claim: ReminderClaim | false | undefined,
  candidate: ReminderCandidate
): claim is ReminderClaim {
  return (
    !!claim &&
    claim.capability === reminderCapability &&
    validKey(claim) &&
    sameKey(claim, candidate) &&
    sameAddress(claim, candidate) &&
    typeof claim.claimId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      claim.claimId
    ) &&
    exactDate(claim.expiresAt)
  )
}
function rejection(error: unknown): ReminderResult {
  if (!(error instanceof GrammyError)) return { outcome: "unknown" }
  if (error.error_code === 429) {
    const retryAfter = error.parameters.retry_after
    return {
      outcome: "retryable",
      ...(Number.isSafeInteger(retryAfter) &&
      retryAfter &&
      retryAfter > 0 &&
      retryAfter <= 86400
        ? { retryAfter }
        : {}),
    }
  }
  return {
    outcome:
      error.error_code >= 400 && error.error_code < 500 ? "failed" : "unknown",
  }
}

type Dependencies = {
  emit<T>(event: string, payload: unknown): Promise<T> | undefined
  send: Api["sendMessage"]
  reports: ReminderReportStore
  isCurrent(session: AssignmentSession): Promise<boolean>
  now?: () => number
}

export class TherapyReminderPoll {
  private running = false
  private readonly unsaved = new Map<string, ReminderReport>()
  constructor(private readonly dependencies: Dependencies) {}

  async run(sessions: AssignmentSession[], current: () => boolean) {
    if (this.running) return
    this.running = true
    const { emit, send, reports, isCurrent } = this.dependencies
    const now = this.dependencies.now ?? Date.now
    const handledClaims = new Set(this.unsaved.keys())
    const report = async (claim: ReminderClaim, result: ReminderResult) => {
      const entry: ReminderReport = {
        _id: claim.claimId,
        requestId: claim.requestId,
        assignmentRevision: claim.assignmentRevision,
        stage: claim.stage,
        result,
      }
      this.unsaved.set(entry._id, entry)
      await reports.save(entry)
      this.unsaved.delete(entry._id)
      await flush(entry)
    }
    const flush = async (entry: ReminderReport) => {
      if (
        current() &&
        validKey(entry) &&
        (await emit<boolean>("therapy-reminders/result", {
          capability: reminderCapability,
          claimId: entry._id,
          requestId: entry.requestId,
          assignmentRevision: entry.assignmentRevision,
          stage: entry.stage,
          result: entry.result,
        })) === true
      )
        await reports.remove(entry._id)
    }
    try {
      const available = new Map(
        sessions
          .filter(
            (s) => isCourseId(s.userId) && /^[1-9]\d{0,19}$/.test(s.telegramId)
          )
          .map((s) => [s.userId + "/" + s.telegramId, s])
      )
      const batch = [...available.values()]
      let negotiated = false
      for (let offset = 0; offset < Math.max(batch.length, 1); offset += 2000) {
        if (!current()) return
        const due = await emit<{
          capability: string
          candidates: ReminderCandidate[]
        }>("therapy-reminders/due", {
          capability: reminderCapability,
          sessions: batch.slice(offset, offset + 2000),
        })
        if (
          !current() ||
          due?.capability !== reminderCapability ||
          !Array.isArray(due.candidates)
        )
          return
        if (!negotiated) {
          negotiated = true
          for (const entry of this.unsaved.values()) {
            try {
              await reports.save(entry)
              this.unsaved.delete(entry._id)
            } catch (error) {
              this.log(error)
            }
          }
          for (const entry of await reports.pending()) {
            handledClaims.add(entry._id)
            try {
              await flush(entry)
            } catch (error) {
              this.log(error)
            }
          }
        }
        for (const candidate of due.candidates) {
          if (!current()) return
          try {
            if (!validKey(candidate)) continue
            const session = available.get(
              candidate.userId + "/" + candidate.telegramId
            )
            if (
              !session ||
              !sameAddress(session, candidate) ||
              !(await isCurrent(session)) ||
              !current()
            )
              continue
            // Local storage checks precede acquiring a short-lived, server-clock admission.
            const payload = {
              capability: reminderCapability,
              requestId: candidate.requestId,
              assignmentRevision: candidate.assignmentRevision,
              stage: candidate.stage,
              session,
            }
            const claim = await emit<ReminderClaim | false>(
              "therapy-reminders/claim",
              payload
            )
            if (
              !validClaim(claim, candidate) ||
              handledClaims.has(claim.claimId)
            )
              continue
            handledClaims.add(claim.claimId)
            let result: ReminderResult = { outcome: "not_called" }
            try {
              if (current() && (await isCurrent(session)) && current()) {
                const checked = await emit<ReminderClaim | false>(
                  "therapy-reminders/claim",
                  { ...payload, claimId: claim.claimId }
                )
                const message = renderReminder(candidate)
                if (
                  validClaim(checked, candidate) &&
                  checked.claimId === claim.claimId &&
                  checked.expiresAt === claim.expiresAt &&
                  current() &&
                  sameAddress(checked, session) &&
                  now() < Date.parse(checked.expiresAt)
                ) {
                  // No await between the final identity/time fence and this single call.
                  try {
                    const sent = await send(
                      checked.telegramId,
                      message.text,
                      message.options
                    )
                    result = { outcome: "sent", messageId: sent.message_id }
                  } catch (error) {
                    result = rejection(error)
                  }
                }
              }
            } catch (error) {
              this.log(error)
            }
            await report(claim, result)
          } catch (error) {
            this.log(error)
          }
        }
      }
    } catch (error) {
      this.log(error)
    } finally {
      this.running = false
    }
  }

  private log(error: unknown) {
    console.error("Therapy reminder poll failed", getSafeErrorDetails(error))
  }
}
