import { distinctCourseLabels } from "@/common/utils/courseSelectionLabel"
import type { Conversation } from "@grammyjs/conversations"
import { safeCourseExternal } from "@/api/common/courseOutcome"
import { getPsychologistClients } from "@/api/controllerPsychologists/getPsychologistClients"
import { isCourseId } from "@/api/common/courseResponse"
import { acceptTherapyRequest } from "@/api/controllerTherapyRequests/acceptTherapyRequest"
import { getTherapyRequest } from "@/api/controllerTherapyRequests/getTherapyRequest"
import {
  getLinkedTherapyRequest,
  mutateLinkedTherapyRequest,
} from "@/api/controllerTherapyRequests/linkedTherapyRequest"
import type { AcceptChoice, RequestRow } from "@/common/dto/course.dto"
import type { HandoffSelection } from "@/common/dto/therapyRequest.dto"
import type { MyContext } from "@/common/types/myContext"
import {
  busyScreen,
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
  handoff?: HandoffSelection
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
      if (!owner || owner !== ctx.session.psychologist?._id)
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
      return detail.status === "pending" &&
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
  handoff?: HandoffSelection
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
      handoff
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
          handoff
        )) === "open"
      )
        return { ctx, choice }
      await ctx.reply(stateText("changed"))
      return { ctx, action: undefined }
    }
    return { ctx, action: confirmation.action }
  }
}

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
  if (guard && !(await guard(ctx))) return { ctx, stepsBack: 2 }
  const handoff = row.handoffSelection
  const read = (current: MyContext) =>
    readState(conversation, current, id, undefined, handoff)
  const requestLabel = "Заявка «" + row.name.slice(0, 160) + "»."
  const initial = await readState(
    conversation,
    ctx,
    id,
    row.expectedVersion,
    handoff
  )
  let continuing = initial === "pending"
  if (continuing) {
    const answer = await coursePrompt(
      conversation,
      ctx,
      requestLabel + "\n" + stateText("pending"),
      [resume]
    )
    if (answer.action !== "resume")
      return courseMenuResult(answer.ctx, answer.action)
    ctx = answer.ctx
  } else if (initial !== "open" || row.acceptancePending) {
    await ctx.reply(stateText(initial === "open" ? "changed" : initial))
    return
  } else if (handoff) {
    const answer = await coursePrompt(conversation, ctx, "Принять заявку?", [
      { label: "Принять заявку", action: "confirm" },
    ])
    if (answer.action !== "confirm")
      return courseMenuResult(answer.ctx, answer.action)
    ctx = answer.ctx
    if (guard && !(await guard(ctx))) return { ctx, stepsBack: 2 }
  }

  let choice: AcceptChoice | undefined
  for (;;) {
    if (continuing && (await read(ctx)) !== "pending") {
      await ctx.reply(stateText("changed"))
      return
    }
    const result = await safeCourseExternal(conversation, "write", () =>
      handoff
        ? mutateLinkedTherapyRequest(ctx, id, handoff, {
            action: "accept",
            choice,
          })
        : acceptTherapyRequest(ctx, id, choice)
    )
    if (result.kind === "success" && result.value === true) {
      await ctx.reply("Заявка принята.")
      return { ctx, stepsBack: 2 }
    }
    if (
      result.kind === "conflict" &&
      result.code === "CHOICE_REQUIRED" &&
      !choice &&
      !continuing
    ) {
      const selected = await selectChoice(
        conversation,
        ctx,
        id,
        row.name,
        result.clientEntryIds,
        result.expectedVersion,
        row.expectedVersion,
        handoff
      )
      if (!selected) return { ctx }
      if (!selected.choice)
        return courseMenuResult(selected.ctx, selected.action)
      ctx = selected.ctx
      choice = selected.choice
      continue
    }
    if (result.kind === "pending" && result.code === "OPENING_BUSY") {
      const current = await busyScreen(
        conversation,
        ctx,
        result.read,
        async (c) => stateText(await read(c)),
        { requestId: id }
      )
      if (current.action !== "resume")
        return courseMenuResult(current.ctx, current.action)
      ctx = current.ctx
      continuing = true
      continue
    }
    if (
      result.kind === "unauthorized" ||
      result.kind === "forbidden" ||
      result.kind === "notFound"
    ) {
      await ctx.reply(unavailable)
      return
    }
    const state = await read(ctx)
    if (result.kind === "unknownOutcome" || result.kind === "pending") {
      const repeatChoice =
        state === "open" && choice && result.kind === "unknownOutcome"
      if (state === "pending" || repeatChoice) {
        const answer = await coursePrompt(
          conversation,
          ctx,
          requestLabel + "\n" + pendingText + " " + stateText(state),
          [
            state === "pending"
              ? resume
              : {
                  label: "Повторить тот же выбор",
                  action: "repeat",
                },
          ]
        )
        if (answer.action !== "resume" && answer.action !== "repeat")
          return courseMenuResult(answer.ctx, answer.action)
        continuing = answer.action === "resume"
        ctx = answer.ctx
        continue
      }
      await ctx.reply(pendingText + " " + stateText(state) + " " + operatorText)
    } else {
      const reason =
        result.kind === "conflict" && result.code === "CHOICE_CONFLICT"
          ? "По заявке уже принято другое решение."
          : result.kind === "conflict" && result.code === "ACTIVE_COURSE"
          ? "У этого клиента уже открыт курс."
          : result.kind === "conflict" &&
            (result.code === "CHOICE_STALE" || result.code === "VERSION_STALE")
          ? "Выбор устарел. Откройте заявку заново."
          : "Действие не подтверждено. Откройте заявку заново."
      await ctx.reply(reason + " " + stateText(state))
    }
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
