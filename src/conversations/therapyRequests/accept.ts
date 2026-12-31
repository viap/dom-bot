import {
  isAcceptanceContinuation,
  requireAssignmentSelection,
} from "@/api/controllerTherapyRequests/assignmentSelection"
import { showAcceptedRequest } from "@/conversations/therapyRequests/accepted"
import type {
  AssignmentSelection,
  AcceptanceContinuation,
  HandoffSelection,
} from "@/common/dto/therapyRequest.dto"
import { distinctCourseLabels } from "@/common/utils/courseSelectionLabel"
import type { Conversation } from "@grammyjs/conversations"
import { safeCourseExternal } from "@/api/common/courseOutcome"
import { getPsychologistTherapyRequests } from "@/api/controllerTherapyRequests/getPsychologistTherapyRequests"
import { getPsychologistClients } from "@/api/controllerPsychologists/getPsychologistClients"
import { isCourseId } from "@/api/common/courseResponse"
import { acceptTherapyRequest } from "@/api/controllerTherapyRequests/acceptTherapyRequest"
import { getTherapyRequest } from "@/api/controllerTherapyRequests/getTherapyRequest"
import {
  getLinkedTherapyRequest,
  mutateLinkedTherapyRequest,
} from "@/api/controllerTherapyRequests/linkedTherapyRequest"
import type { AcceptChoice, RequestRow } from "@/common/dto/course.dto"
import type { MyContext } from "@/common/types/myContext"
import {
  courseMenuResult,
  type CourseSubmitGuard,
  coursePrompt,
  isPersonalCourseActor,
  operatorText,
  pendingText,
  resume,
  unavailable,
} from "@/conversations/coursePrompt"
import { CONVERSATION_NAMES } from "@/conversations/enums/conversationNames"
import type { BotConversation } from "@/conversations/types/botConversation"

type RequestState = "open" | "pending" | "accepted" | "changed" | "unavailable"

async function readState(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  id: string,
  displayedVersion?: string,
  handoff?: HandoffSelection,
  selection?: AssignmentSelection
): Promise<RequestState> {
  const result = await safeCourseExternal(
    conversation,
    "read",
    async (): Promise<RequestState> => {
      const detail = handoff
        ? await getLinkedTherapyRequest(ctx, id, handoff)
        : await getTherapyRequest(ctx, id)
      const owner =
        detail.handoffSelection?.owner ??
        (detail.caseCode === undefined
          ? detail.psychologistId
          : detail.psychologist?._id)
      if (
        !owner ||
        owner.toLowerCase() !== ctx.session.psychologist?._id.toLowerCase()
      )
        return "unavailable"
      if (
        detail.caseCode === "ACCEPTANCE_PENDING" &&
        detail.acceptancePending &&
        detail.allowedActions.includes("continueAcceptance")
      )
        return "pending"
      if (
        detail.caseCode !== undefined ||
        detail.status === "archived" ||
        detail.resumeTransition
      )
        return "changed"
      if (detail.accepted && detail.status === "accepted") return "accepted"
      return (!selection ||
        (detail.assignmentRevision === selection.expectedAssignmentRevision &&
          detail.expectedVersion === selection.expectedCourseVersion &&
          owner === selection.expectedOwner)) &&
        detail.status === "pending" &&
        detail.accepted === false &&
        !detail.acceptancePending &&
        (!displayedVersion || displayedVersion === detail.expectedVersion)
        ? "open"
        : "changed"
    }
  )
  if (
    result.kind === "conflict" &&
    (result.code === "handoff_changed" || result.code === "handoff_busy")
  )
    return "changed"
  return result.kind === "success" ? result.value : "unavailable"
}

function stateText(state: RequestState) {
  const messages: Record<RequestState, string> = {
    open: "Заявка открыта.",
    pending: "Принятие заявки не завершено.",
    accepted: "Заявка отображается как принятая.",
    changed: "Карточка изменилась. Откройте её заново.",
    unavailable,
  }
  return messages[state]
}

async function selectChoice(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  requestId: string,
  requestName: string,
  entries: string[],
  expectedVersion: string,
  displayedVersion?: string,
  handoff?: HandoffSelection,
  assignment?: AssignmentSelection
) {
  const roster = await safeCourseExternal(conversation, "read", async () => {
    const eligible = new Set(entries.map((id) => id.toLowerCase()))
    return (await getPsychologistClients(ctx))
      .filter(
        (row) =>
          row.clientEntryId &&
          eligible.has(row.clientEntryId.toLowerCase()) &&
          row.user?.name
      )
      .flatMap((row) =>
        row.clientEntryId ? [[row.clientEntryId, row.user.name] as const] : []
      )
  })
  if (roster.kind !== "success") {
    await ctx.reply(unavailable)
    return
  }
  const labels = new Map(
    roster.value.map(([id, name]) => [id.toLowerCase(), name])
  )
  const names = entries.map((id) => labels.get(id.toLowerCase()) || "Карточка")
  const choiceLabels = distinctCourseLabels(
    entries.map((id, index) => ({
      id: id.toLowerCase(),
      label: Array.from(names[index]).slice(0, 42).join(""),
    }))
  )
  const buttons = entries.map((_, index) => ({
    label: choiceLabels[index],
    searchText: names[index],
    action: "entry" + index,
  }))
  for (;;) {
    const selection = await coursePrompt(
      conversation,
      ctx,
      "Заявка «" +
        requestName +
        "». Выберите ручную карточку или начните отдельный курс.",
      [...buttons, { label: "Отдельный курс", action: "separate" }],
      { search: true }
    )
    ctx = selection.ctx
    if (
      !selection.action ||
      selection.action === "back" ||
      selection.action === "root"
    )
      return { ctx, action: selection.action }
    const state = await readState(
      conversation,
      ctx,
      requestId,
      displayedVersion,
      handoff,
      assignment
    )
    if (state !== "open") {
      await ctx.reply(stateText(state))
      return { ctx, action: undefined }
    }
    const index = Number(selection.action.slice("entry".length))
    const choice: AcceptChoice =
      selection.action === "separate"
        ? { mode: "separate", expectedVersion }
        : { mode: "attach", clientEntryId: entries[index], expectedVersion }
    const target =
      choice.mode === "attach"
        ? "Связать с карточкой «" + buttons[index].label + "»"
        : "Начать отдельный курс"
    const confirmation = await coursePrompt(
      conversation,
      ctx,
      "Заявка «" + requestName + "». " + target + "?",
      [{ label: "Подтвердить", action: "confirm" }]
    )
    ctx = confirmation.ctx
    if (confirmation.action === "back") continue
    if (confirmation.action === "confirm") {
      if (
        (await readState(
          conversation,
          ctx,
          requestId,
          displayedVersion,
          handoff,
          assignment
        )) === "open"
      )
        return { ctx, choice }
      await ctx.reply(stateText("changed"))
      return { ctx, action: undefined }
    }
    return { ctx, action: confirmation.action }
  }
}

async function readContinuation(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  row: RequestRow
) {
  const result = await safeCourseExternal(conversation, "read", async () => {
    const detail = row.handoffSelection
      ? await getLinkedTherapyRequest(ctx, row._id, row.handoffSelection)
      : await getTherapyRequest(ctx, row._id)
    const continuation = detail.acceptanceContinuation
    return detail.caseCode === "ACCEPTANCE_PENDING" &&
      detail.acceptancePending &&
      detail.allowedActions.includes("continueAcceptance") &&
      isAcceptanceContinuation(continuation) &&
      continuation.owner.toLowerCase() ===
        ctx.session.psychologist?._id.toLowerCase()
      ? continuation
      : null
  })
  return result.kind === "success" ? result.value : null
}

async function observedAccepted(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  row: RequestRow,
  input: { owner: string; revision: number | null }
) {
  const result = await safeCourseExternal(conversation, "read", async () => {
    let detail
    if (row.handoffSelection) {
      const fresh = (
        await getPsychologistTherapyRequests(ctx, { accepted: true })
      ).find((item) => item._id.toLowerCase() === row._id.toLowerCase())
      const handoff = fresh?.handoffSelection
      if (
        !handoff ||
        handoff.owner.toLowerCase() !== input.owner.toLowerCase() ||
        handoff.revision !== row.handoffSelection.revision + 1
      )
        return false
      detail = await getLinkedTherapyRequest(ctx, row._id, handoff)
    } else detail = await getTherapyRequest(ctx, row._id)
    return (
      detail.caseCode === undefined &&
      detail.status === "accepted" &&
      detail.accepted &&
      !detail.acceptancePending &&
      detail.assignmentRevision === input.revision &&
      detail.psychologistId?.toLowerCase() === input.owner.toLowerCase() &&
      !!detail.clientEntryId
    )
  })
  return result.kind === "success" && result.value
}

const sameContinuation = (
  a: AcceptanceContinuation | null | undefined,
  b: AcceptanceContinuation | null | undefined
) =>
  !!a &&
  !!b &&
  a.operationId === b.operationId &&
  a.owner === b.owner &&
  a.assignmentRevision === b.assignmentRevision &&
  a.inputVersion === b.inputVersion

async function accept(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  row: RequestRow,
  guard?: CourseSubmitGuard
) {
  const id = row._id
  if (!isCourseId(id) || !isPersonalCourseActor(ctx)) {
    await ctx.reply(unavailable)
    return
  }
  const actor = ctx.session.user?._id
  const owner = ctx.session.psychologist?._id
  const chat = ctx.chat?.id
  const from = ctx.from?.id
  const authorized = () =>
    isPersonalCourseActor(ctx) &&
    ctx.session.user?._id === actor &&
    ctx.session.psychologist?._id === owner &&
    ctx.chat?.id === chat &&
    ctx.from?.id === from
  if (guard && !(await guard(ctx))) return { ctx, stepsBack: 2 }
  const handoff = row.handoffSelection
  const selection = row.assignmentSelection
  const read = () => readState(conversation, ctx, id, undefined, handoff)
  const initial = await readState(
    conversation,
    ctx,
    id,
    row.expectedVersion,
    handoff,
    selection
  )
  let continuation: AcceptanceContinuation | undefined
  if (initial === "pending") {
    const offered = await readContinuation(conversation, ctx, row)
    if (!sameContinuation(offered, row.acceptanceContinuation)) {
      await ctx.reply(stateText("changed"))
      return { ctx }
    }
    const answer = await coursePrompt(
      conversation,
      ctx,
      "Принятие заявки не завершено. Продолжить эту операцию?",
      [resume]
    )
    ctx = answer.ctx
    if (answer.action !== "resume") return courseMenuResult(ctx, answer.action)
    if (
      !sameContinuation(offered, await readContinuation(conversation, ctx, row))
    ) {
      await ctx.reply(stateText("changed"))
      return { ctx }
    }
    continuation = offered ?? undefined
  } else {
    if (initial !== "open" || row.acceptancePending || !selection) {
      await ctx.reply(stateText("changed"))
      return { ctx }
    }
    requireAssignmentSelection(ctx, selection, "accept")
    if (handoff) {
      const answer = await coursePrompt(conversation, ctx, "Принять заявку?", [
        { label: "Принять заявку", action: "confirm" },
      ])
      ctx = answer.ctx
      if (answer.action !== "confirm")
        return courseMenuResult(ctx, answer.action)
    }
    if (
      (guard && !(await guard(ctx))) ||
      (await readState(
        conversation,
        ctx,
        id,
        row.expectedVersion,
        handoff,
        selection
      )) !== "open"
    )
      return { ctx, stepsBack: 2 }
  }

  let choice: AcceptChoice | undefined
  let repeatConfirmed = false
  for (;;) {
    if (!authorized()) return { ctx }
    if (
      continuation &&
      !repeatConfirmed &&
      !sameContinuation(
        continuation,
        await readContinuation(conversation, ctx, row)
      )
    ) {
      await ctx.reply(stateText("changed"))
      return { ctx }
    }
    const result = await safeCourseExternal(conversation, "write", () =>
      handoff
        ? mutateLinkedTherapyRequest(
            ctx,
            id,
            handoff,
            { action: "accept", ...(continuation ? {} : { choice }) },
            continuation ? undefined : selection,
            continuation
          )
        : acceptTherapyRequest(
            ctx,
            id,
            continuation ? undefined : choice,
            continuation ? undefined : selection,
            continuation
          )
    )
    if (result.kind === "success" && result.value === true)
      return showAcceptedRequest(conversation, ctx, id, !!handoff)
    if (
      result.kind === "conflict" &&
      result.code === "CHOICE_REQUIRED" &&
      !choice &&
      !continuation
    ) {
      const selected = await selectChoice(
        conversation,
        ctx,
        id,
        row.name,
        result.clientEntryIds,
        result.expectedVersion,
        row.expectedVersion,
        handoff,
        selection
      )
      if (!selected) return { ctx }
      if (!selected.choice)
        return courseMenuResult(selected.ctx, selected.action)
      ctx = selected.ctx
      choice = selected.choice
      continue
    }
    if (
      result.kind === "unauthorized" ||
      result.kind === "forbidden" ||
      result.kind === "notFound"
    ) {
      await ctx.reply(unavailable)
      return { ctx }
    }
    if (result.kind === "unknownOutcome" || result.kind === "pending") {
      // A read establishes a continuation offer, never permission to POST it.
      // The user confirms this exact operation, then it is checked again.
      const pending = await readContinuation(conversation, ctx, row)
      const sameInput =
        pending &&
        (continuation
          ? sameContinuation(pending, continuation)
          : selection &&
            pending.inputVersion === selection.expectedCourseVersion &&
            pending.assignmentRevision ===
              selection.expectedAssignmentRevision &&
            pending.owner.toLowerCase() ===
              selection.expectedOwner?.toLowerCase())
      const ownBusy =
        result.kind !== "pending" ||
        result.code !== "OPENING_BUSY" ||
        (result.read?.requestId.toLowerCase() === id.toLowerCase() &&
          !result.read.action)
      const offered = sameInput && ownBusy ? pending : null
      const currentState = await read()
      const input = continuation
        ? {
            owner: continuation.owner,
            revision: continuation.assignmentRevision,
          }
        : selection?.expectedOwner
        ? {
            owner: selection.expectedOwner,
            revision: selection.expectedAssignmentRevision,
          }
        : undefined
      const accepted =
        result.kind === "unknownOutcome" &&
        input &&
        (await observedAccepted(conversation, ctx, row, input))
      const state = accepted ? "accepted" : currentState
      const repeatOriginal =
        result.kind === "unknownOutcome" &&
        !!input &&
        (accepted || (!continuation && currentState === "open"))
      const answer = await coursePrompt(
        conversation,
        ctx,
        pendingText + " " + stateText(state) + " " + operatorText,
        offered
          ? [resume]
          : repeatOriginal
          ? [{ label: "Повторить тот же выбор", action: "repeat" }]
          : []
      )
      ctx = answer.ctx
      if (
        answer.action === "resume" &&
        offered &&
        sameContinuation(
          offered,
          await readContinuation(conversation, ctx, row)
        )
      ) {
        continuation = offered
        repeatConfirmed = false
        continue
      }
      if (answer.action === "repeat" && repeatOriginal) {
        const unchanged = accepted
          ? await observedAccepted(conversation, ctx, row, input)
          : !continuation &&
            (await readState(
              conversation,
              ctx,
              id,
              row.expectedVersion,
              handoff,
              selection
            )) === "open"
        if (!unchanged) {
          await ctx.reply(stateText("changed"))
          return { ctx }
        }
        repeatConfirmed = true
        continue
      }
      return courseMenuResult(ctx, answer.action)
    }
    const state = await read()
    const reason =
      result.kind === "conflict" && result.code === "CHOICE_CONFLICT"
        ? "По заявке уже принято другое решение."
        : result.kind === "conflict" && result.code === "ACTIVE_COURSE"
        ? "У этого клиента уже открыт курс."
        : "Действие не подтверждено. Откройте заявку заново."
    await ctx.reply(reason + " " + stateText(state))
    return { ctx }
  }
}

const therapyRequestAccept: BotConversation = {
  getName: () => CONVERSATION_NAMES.THERAPY_REQUEST_ACCEPT,
  getConversation:
    (row: RequestRow, guard?: CourseSubmitGuard) => (conversation, ctx) =>
      accept(conversation, ctx, row, guard),
}
export default therapyRequestAccept
