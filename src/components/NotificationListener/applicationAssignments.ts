import { Api, GrammyError, InlineKeyboard } from "grammy"
import type { mongo } from "mongoose"
import { MENU_ITEM_TYPES } from "@/components/MenuBlock/enums/menuItemTypes"
import { getSafeErrorDetails } from "@/common/utils/getSafeErrorDetails"

export const assignmentCapability = "application-assignments-v1"

export type AssignmentSession = { userId: string; telegramId: string }
type AssignmentCandidate = AssignmentSession & {
  applicationId: string
  key: string
}
type Duty = "coordinator" | "psychologist" | "followup"
type Claim = {
  claimId: string
  telegramId: string
  applicationId: string
  formType: string
  duties: Duty[]
  adminUrl?: string
  plain?: boolean
  requestCard?: { requestId: string; revision: number }
}
type Result =
  | { outcome: "sent"; messageId: number }
  | { outcome: "retryable"; retryAfter?: number }
  | { outcome: "markup" | "failed" | "unknown" }
type BufferedReport = { _id: string; result: Result }
export type AssignmentReportStore = {
  save(report: BufferedReport): Promise<void>
  pending(): Promise<BufferedReport[]>
  remove(id: string): Promise<void>
}

export function mongoAssignmentReports(
  collection: mongo.Collection<BufferedReport>
): AssignmentReportStore {
  return {
    async save(report) {
      await collection.updateOne(
        { _id: report._id },
        { $setOnInsert: { result: report.result } },
        { upsert: true }
      )
    },
    pending: () => collection.find({}).limit(200).toArray(),
    async remove(id) {
      await collection.deleteOne({ _id: id })
    },
  }
}

const formNames: Record<string, string> = {
  general: "Общее обращение",
  partnership: "Партнёрство",
  program_enrollment: "Запись на программу",
  event_registration: "Запись на мероприятие",
  corporate_training: "Корпоративное обучение",
  specialist_request: "Подбор специалиста",
  supervision: "Супервизия",
}

function render(claim: Claim) {
  const lines: string[] = []
  const keyboard = new InlineKeyboard()
  if (claim.duties.includes("coordinator")) lines.push("Вам назначена заявка")
  if (claim.duties.includes("followup"))
    lines.push("Для заявки нужен другой психолог")
  if (claim.duties.includes("psychologist")) {
    lines.push("Вам назначена заявка на консультацию")
    if (claim.plain) lines.push("Мои заявки → Новые заявки")
    else
      keyboard
        .text(
          "Перейти",
          JSON.stringify(
            claim.requestCard
              ? {
                  requestCard: [
                    claim.requestCard.requestId,
                    claim.requestCard.revision,
                  ],
                }
              : { goTo: MENU_ITEM_TYPES.THERAPY_REQUESTS_NEW }
          )
        )
        .row()
  }
  if (claim.duties.some((duty) => duty !== "psychologist")) {
    lines.push(
      formNames[claim.formType] ?? "Заявка",
      "№ " + claim.applicationId
    )
  }
  if (claim.adminUrl) {
    if (claim.plain) lines.push(claim.adminUrl)
    else keyboard.url("Открыть заявку", claim.adminUrl)
  }
  return {
    text: lines.join("\n"),
    options: keyboard.inline_keyboard.some((row) => row.length)
      ? { reply_markup: keyboard }
      : undefined,
  }
}

function rejection(error: unknown, plain: boolean): Result {
  if (!(error instanceof GrammyError)) return { outcome: "unknown" }
  if (error.error_code === 429) {
    const retryAfter = error.parameters.retry_after
    return {
      outcome: "retryable",
      ...(Number.isSafeInteger(retryAfter) && retryAfter && retryAfter <= 86_400
        ? { retryAfter }
        : {}),
    }
  }
  if (
    error.error_code === 400 &&
    !plain &&
    /can't parse (?:entities|reply keyboard markup)|button_(?:url|data)_invalid|reply markup|(?:inline keyboard|button) .*invalid/i.test(
      error.description
    )
  ) {
    return { outcome: "markup" }
  }
  return {
    outcome:
      error.error_code >= 400 && error.error_code < 500 ? "failed" : "unknown",
  }
}

type Dependencies = {
  emit<T>(event: string, payload: unknown): Promise<T> | undefined
  send: Api["sendMessage"]
  reports: AssignmentReportStore
  isCurrent(session: AssignmentSession): Promise<boolean>
}

export class ApplicationAssignmentPoll {
  private readonly unsavedReports = new Map<string, BufferedReport>()
  private running = false

  constructor(private readonly dependencies: Dependencies) {}

  async run(sessions: AssignmentSession[], current: () => boolean) {
    if (this.running) return
    this.running = true
    try {
      const { emit, send, reports, isCurrent } = this.dependencies
      const key = ({ userId, telegramId }: AssignmentSession) =>
        `${userId}/${telegramId}`
      const available = new Map(
        sessions.map((session) => [key(session), session])
      )
      // The first acknowledgement also negotiates claims/reports on a new socket.
      const batches = [...available.values()]
      const candidates: AssignmentCandidate[] = []
      for (
        let offset = 0;
        offset < Math.max(batches.length, 1);
        offset += 2000
      ) {
        if (!current()) return
        const due = await emit<{
          capability: string
          candidates: AssignmentCandidate[]
        }>("application-assignments/due", {
          capability: assignmentCapability,
          sessions: batches.slice(offset, offset + 2000),
        })
        if (
          due?.capability !== assignmentCapability ||
          !Array.isArray(due.candidates)
        )
          return
        candidates.push(...due.candidates)
      }
      for (const report of this.unsavedReports.values()) {
        await reports.save(report)
        this.unsavedReports.delete(report._id)
      }
      const flush = async (report: BufferedReport) => {
        if (
          current() &&
          (await emit<boolean>("application-assignments/result", {
            capability: assignmentCapability,
            claimId: report._id,
            result: report.result,
          }))
        )
          await reports.remove(report._id)
      }
      for (const report of await reports.pending()) await flush(report)
      for (const candidate of candidates) {
        if (!current()) break
        const session = available.get(key(candidate))
        if (!session || !(await isCurrent(session))) continue
        const claim = await emit<Claim | false>(
          "application-assignments/claim",
          {
            capability: assignmentCapability,
            applicationId: candidate.applicationId,
            key: candidate.key,
            session,
          }
        )
        if (!claim || claim.telegramId !== session.telegramId || !current())
          continue
        let result: Result
        if (!(await isCurrent(session))) {
          result = { outcome: "retryable" }
        } else {
          const message = render(claim)
          try {
            const sent = await send(
              claim.telegramId,
              message.text,
              message.options
            )
            result = { outcome: "sent", messageId: sent.message_id }
          } catch (error) {
            result = rejection(error, !!claim.plain)
          }
        }
        const report = { _id: claim.claimId, result }
        this.unsavedReports.set(report._id, report)
        await reports.save(report)
        this.unsavedReports.delete(report._id)
        await flush(report)
      }
    } catch (error) {
      console.error(
        "Application assignments poll failed",
        getSafeErrorDetails(error)
      )
    } finally {
      this.running = false
    }
  }
}
