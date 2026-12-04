import { getTextOfData } from "@/common/utils/getTextOfData"
import { createHash, randomBytes } from "node:crypto"
import type { Conversation } from "@grammyjs/conversations"
import { safeCourseExternal } from "@/api/common/courseOutcome"
import { addNewClient } from "@/api/controllerPsychologists/addNewClient"
import { getPsychologistClients } from "@/api/controllerPsychologists/getPsychologistClients"
import type { MyContext } from "@/common/types/myContext"
import type { ManualClientForm } from "@/common/types/sessionData"
import { safeExternal } from "@/common/utils/safeExternal"
import { ReplyMarkup } from "@/common/utils/replyMarkup"
import { MENU_ITEM_TYPES } from "@/components/MenuBlock/enums/menuItemTypes"
import { FORM_INPUT_TYPES } from "@/components/Form/enums/formInputTypes"
import { FORM_RESULT_STATUSES } from "@/components/Form/enums/formResultStatuses"
import { createForm } from "@/components/Form/form"
import {
  busyScreen,
  courseMenuResult,
  coursePrompt,
  isPersonalCourseActor,
  operatorText,
  pendingText,
  unavailable,
} from "@/conversations/coursePrompt"
import { CONVERSATION_NAMES } from "@/conversations/enums/conversationNames"
import type { BotConversation } from "@/conversations/types/botConversation"

const inputs = [
  {
    name: "name",
    alias: "имя",
    type: FORM_INPUT_TYPES.STRING,
    owner: "клиента",
  },
  {
    name: "descr",
    alias: "описание",
    type: FORM_INPUT_TYPES.STRING,
    owner: "клиента",
    optional: true,
  },
] as const

const retryForm = { label: "Отправить ту же форму", action: "repeat" }
const discardForm = { label: "Отменить форму", action: "discard" }

function formState(saved: ManualClientForm, attemptId?: string) {
  if (saved.refreshOnly) return "reviewRequired"
  switch (saved.submission) {
    case "draft":
      return attemptId ? "uncertain" : "draft"
    case "rateLimited":
      return attemptId && attemptId === saved.lastAttemptId
        ? "rateLimited"
        : "uncertain"
    // A legacy session did not record whether the last POST was rejected.
    default:
      return saved.submission ?? "uncertain"
  }
}

function readAttempt(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  operationId: string
) {
  return safeExternal(conversation, async () => {
    const journal = ctx.manualClientAttempt
    if (!journal) return { ok: false as const }
    try {
      return {
        ok: true as const,
        id: await journal(operationId),
      }
    } catch {
      return { ok: false as const }
    }
  })
}

function discardSavedForm(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  operationId: string
) {
  return conversation.external(() => {
    if (ctx.session.manualClientForm?.operationId === operationId)
      delete ctx.session.manualClientForm
  })
}

// Check the confirmed snapshot on every submission, including after re-entry.
function fingerprint(form: Omit<ManualClientForm, "fingerprint">): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        form.operationId,
        form.userId,
        form.psychologistId,
        form.name,
        form.descr ?? null,
      ])
    )
    .digest("hex")
}

async function cancelRecoverableForm(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  operationId: string
) {
  const attempt = await readAttempt(conversation, ctx, operationId)
  const saved = ctx.session.manualClientForm
  if (
    attempt.ok &&
    saved?.operationId === operationId &&
    saved.userId === ctx.session.user?._id &&
    saved.psychologistId === ctx.session.psychologist?._id &&
    fingerprint(saved) === saved.fingerprint
  ) {
    const state = formState(saved, attempt.id)
    if (state === "draft" || state === "rateLimited") {
      await discardSavedForm(conversation, ctx, operationId)
      return { ctx }
    }
  }
  await ctx.reply(pendingText + " " + operatorText)
  return { ctx }
}

async function refreshClients(
  conversation: Conversation<MyContext>,
  ctx: MyContext
) {
  const result = await safeCourseExternal(
    conversation,
    "read",
    async () => (await getPsychologistClients(ctx)).length
  )
  return result.kind === "success"
    ? "Клиентов в активном списке: " + result.value + ". " + pendingText
    : unavailable
}

async function submitForm(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  operationId: string
) {
  for (;;) {
    const saved = ctx.session.manualClientForm
    if (
      !isPersonalCourseActor(ctx) ||
      !saved ||
      saved.userId !== ctx.session.user?._id ||
      saved.psychologistId !== ctx.session.psychologist?._id ||
      saved.operationId !== operationId ||
      fingerprint(saved) !== saved.fingerprint ||
      saved.refreshOnly ||
      saved.submission === "openingBusy" ||
      saved.submission === "pending" ||
      saved.submission === "reviewRequired"
    ) {
      await ctx.reply("Форма изменилась или недоступна. " + operatorText)
      return { ctx }
    }
    const checkpoint = await safeExternal(conversation, async () => {
      const journal = ctx.manualClientAttempt
      if (!journal) return { ok: false as const }
      try {
        const attemptId = randomBytes(12).toString("hex")
        const previous = await journal(operationId, attemptId)
        const previousOutcomeUnknown =
          formState(saved, previous) === "uncertain"
        saved.lastAttemptId = attemptId
        saved.submission = "uncertain"
        delete saved.draft
        return { ok: true as const, previousOutcomeUnknown }
      } catch {
        return { ok: false as const }
      }
    })
    if (!checkpoint.ok) {
      await ctx.reply("Не удалось подготовить отправку. Откройте форму снова.")
      return { ctx }
    }
    const { previousOutcomeUnknown } = checkpoint
    const body = {
      name: saved.name,
      ...(saved.descr !== undefined && { descr: saved.descr }),
      operationId,
    }
    const result = await safeCourseExternal(conversation, "write", () =>
      addNewClient(ctx, body)
    )
    if (result.kind === "success" && result.value === true) {
      await discardSavedForm(conversation, ctx, operationId)
      await ctx.reply("Добавлен новый клиент.")
      return { ctx, goTo: MENU_ITEM_TYPES.CLIENTS_LIST, goToFromTheTop: true }
    }
    if (result.kind === "rateLimited") {
      await conversation.external(() => {
        saved.submission = previousOutcomeUnknown ? "uncertain" : "rateLimited"
      })
      const next = await coursePrompt(
        conversation,
        ctx,
        "Слишком много запросов. Попробуйте отправить ту же форму позже." +
          (previousOutcomeUnknown
            ? " " + pendingText + " " + operatorText
            : ""),
        previousOutcomeUnknown ? [retryForm] : [retryForm, discardForm]
      )
      if (next.action === "discard")
        return cancelRecoverableForm(conversation, next.ctx, operationId)
      if (next.action !== "repeat")
        return courseMenuResult(next.ctx, next.action)
      ctx = next.ctx
      continue
    }
    if (result.kind === "unknownOutcome" || result.kind === "unconfirmed") {
      const status = await refreshClients(conversation, ctx)
      const next = await coursePrompt(
        conversation,
        ctx,
        (status === unavailable ? pendingText + " " + unavailable : status) +
          " " +
          operatorText,
        [{ ...retryForm, label: "Повторить ту же форму" }]
      )
      if (next.action !== "repeat")
        return courseMenuResult(next.ctx, next.action)
      ctx = next.ctx
      continue
    }

    // These responses reject this delivery. Only a history without an earlier
    // uncertain delivery permits discarding the original command.
    const accessDenied =
      result.kind === "unauthorized" ||
      result.kind === "forbidden" ||
      result.kind === "notFound"
    const rejected =
      result.kind === "validation"
        ? "Проверьте данные и заполните форму заново."
        : result.kind === "conflict" && result.code === "ACTIVE_COURSE"
        ? "У клиента уже открыт курс. Проверьте список клиентов."
        : result.kind === "conflict" && result.code === "CHOICE_STALE"
        ? "Данные изменились. Обновите список клиентов и заполните форму заново."
        : undefined

    if (!previousOutcomeUnknown && (rejected || accessDenied)) {
      await discardSavedForm(conversation, ctx, operationId)
      await ctx.reply(rejected ?? unavailable)
      return { ctx }
    }
    if (accessDenied) {
      // Access can be restored. Keep the exact retry under the original actor.
      await ctx.reply(unavailable + " " + pendingText + " " + operatorText)
      return { ctx }
    }

    if (result.kind === "conflict" && result.code === "MANUAL_COMMAND_REPLAY")
      await ctx.reply("Проверьте результат предыдущего добавления.")
    if (result.kind === "conflict" && result.code === "ENTRY_AMBIGUOUS")
      await ctx.reply("Не удалось однозначно определить карточку клиента.")
    const openingBusy =
      result.kind === "pending" && result.code === "OPENING_BUSY"
    const hint = openingBusy ? result.read : undefined
    await conversation.external(() => {
      saved.submission = openingBusy
        ? "openingBusy"
        : result.kind === "pending"
        ? "pending"
        : "reviewRequired"
      if (hint) saved.read = hint
    })
    const response = await busyScreen(
      conversation,
      ctx,
      hint,
      (c) => refreshClients(conversation, c),
      { operationId }
    )
    return courseMenuResult(response.ctx, response.action)
  }
}

const clientAdd: BotConversation = {
  getName: () => CONVERSATION_NAMES.CLIENT_ADD,
  getConversation: () => async (conversation, ctx) => {
    if (!isPersonalCourseActor(ctx)) {
      await ctx.reply(unavailable)
      return
    }
    const existing = ctx.session.manualClientForm
    if (existing) {
      const attempt = await readAttempt(conversation, ctx, existing.operationId)
      if (!attempt.ok) {
        await ctx.reply(
          "Не удалось проверить сохранённую форму. Откройте её снова."
        )
        return { ctx }
      }
      const state = formState(existing, attempt.id)
      const canDiscard = state === "draft" || state === "rateLimited"
      const validSnapshot = fingerprint(existing) === existing.fingerprint
      if (
        existing.userId !== ctx.session.user?._id ||
        existing.psychologistId !== ctx.session.psychologist?._id ||
        !validSnapshot
      ) {
        if (canDiscard && validSnapshot)
          await discardSavedForm(conversation, ctx, existing.operationId)
        await ctx.reply(
          "Форма изменилась или недоступна. " +
            (canDiscard && validSnapshot
              ? "Заполните форму заново."
              : operatorText)
        )
        return { ctx }
      }
      if (
        state === "openingBusy" ||
        state === "pending" ||
        state === "reviewRequired"
      ) {
        const response = await busyScreen(
          conversation,
          ctx,
          existing.read,
          (c) => refreshClients(conversation, c),
          { operationId: existing.operationId }
        )
        return courseMenuResult(response.ctx, response.action)
      }
      const status =
        state === "rateLimited"
          ? " Последняя отправка отклонена из-за лимита запросов."
          : state === "uncertain"
          ? " " + pendingText
          : ""
      const next = await coursePrompt(
        conversation,
        ctx,
        "Сохранена форма карточки клиента «" +
          existing.name.slice(0, 160) +
          "»." +
          status,
        canDiscard ? [retryForm, discardForm] : [retryForm]
      )
      if (next.action === "repeat")
        return submitForm(conversation, next.ctx, existing.operationId)
      if (next.action === "discard")
        return cancelRecoverableForm(
          conversation,
          next.ctx,
          existing.operationId
        )
      return courseMenuResult(next.ctx, next.action)
    }

    await ctx.reply("Добавление клиента", ReplyMarkup.emptyKeyboard)
    const form = createForm(conversation, ctx, inputs)
    const result = await form.requestData()
    const current = form.currentContext
    if (result.status !== FORM_RESULT_STATUSES.FINISHED) return { ctx: current }
    const fields = {
      name: result.data.name,
      ...(result.data.descr !== undefined && { descr: result.data.descr }),
    }
    const userId = current.session.user?._id
    const psychologistId = current.session.psychologist?._id
    if (!isPersonalCourseActor(current) || !userId || !psychologistId)
      return { ctx: current }

    // Persist the body and key at the wait before the first possible POST.
    const operationId = await conversation.external(() => {
      const command = {
        userId,
        psychologistId,
        ...fields,
        operationId: randomBytes(12).toString("hex"),
      }
      current.session.manualClientForm = {
        ...command,
        fingerprint: fingerprint(command),
        submission: "draft",
      }
      return command.operationId
    })
    const submission = await coursePrompt(
      conversation,
      current,
      [
        ReplyMarkup.escapeForParseModeV2(
          "Проверьте данные клиента перед отправкой."
        ),
        getTextOfData("", {
          Имя: fields.name.slice(0, 200),
          Описание: fields.descr?.slice(0, 500),
        }),
      ].join(ReplyMarkup.doubleNewLine),
      [{ label: "Создать карточку", action: "create" }],
      { markdown: true }
    )
    const next = submission.ctx
    if (submission.action === "create")
      return submitForm(conversation, next, operationId)
    await cancelRecoverableForm(conversation, next, operationId)
    return courseMenuResult(next, submission.action)
  },
}
export default clientAdd
