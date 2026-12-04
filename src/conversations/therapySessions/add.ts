import { safeCourseExternal } from "@/api/common/courseOutcome"
import { reportCourseWriteFailure } from "@/conversations/coursePrompt"
import { getSafeErrorDetails } from "@/common/utils/getSafeErrorDetails"
import { addTherapySession } from "@/api/controllerTherapySessions/addTherapySession"
import { currentUserAlias } from "@/common/consts/currentUserAlias"
import { numberOfCommissionHours } from "@/common/consts/numberOfCommissionHours"
import { therapySessionDurations } from "@/common/consts/therapySessionDurations"
import type { TherapySessionDto } from "@/common/dto/therapySession.dto"
import { BOT_ERRORS } from "@/common/enums/botErrors"
import { CURRENCIES } from "@/common/enums/currencies"
import { getTextOfRequisites } from "@/common/texts/getTextOfRequisites"
import { getTextOfTherapySession } from "@/common/texts/getTextOfTherapySession"
import { MyContext } from "@/common/types/myContext"
import { getLocalDateString } from "@/common/utils/getLocalDateString"
import { parseRuDate } from "@/common/utils/parseRuDate"
import { ReplyMarkup } from "@/common/utils/replyMarkup"
import { FORM_INPUT_TYPES } from "@/components/Form/enums/formInputTypes"
import { FORM_RESULT_STATUSES } from "@/components/Form/enums/formResultStatuses"
import { createForm } from "@/components/Form/form"
import { Conversation } from "@grammyjs/conversations"
import { CONVERSATION_NAMES } from "../enums/conversationNames"
import { BotConversation } from "../types/botConversation"
import { ConversationResult } from "../types/conversationResult"

export type NewCourseSessionTarget = {
  clientId: string
  clientEntryId: string
  therapyRequestId?: string
}

export type SessionFormDefaults = Pick<TherapySessionDto, "duration" | "price">

function decimal(value: string) {
  const [mantissa, exponent = "0"] = value.toLowerCase().split("e")
  const [whole, fraction = ""] = mantissa.split(".")
  const coefficient = BigInt(whole + fraction)
  if (coefficient === 0n) return { coefficient, exponent: 0 }
  let digits = coefficient
  let power = Number(exponent) - fraction.length
  while (digits % 10n === 0n) {
    digits /= 10n
    power++
  }
  return { coefficient: digits, exponent: power }
}

function fractionOf(value: number) {
  const { coefficient, exponent } = decimal(String(value))
  return exponent >= 0
    ? { numerator: coefficient * 10n ** BigInt(exponent), denominator: 1n }
    : { numerator: coefficient, denominator: 10n ** BigInt(-exponent) }
}

function parsePrice(text: string): number | undefined {
  const input = text.trim()
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(input)) return
  const value = Number(input)
  if (!Number.isFinite(value)) return
  const received = decimal(input)
  const encoded = decimal(String(value))
  // The API accepts JSON numbers without a fixed scale. Reject extra digits
  // that would be lost before transmission instead of rounding the price.
  if (
    received.coefficient === encoded.coefficient &&
    received.exponent === encoded.exponent
  )
    return value
}

export function calculateSessionCommission(
  personHours: number,
  duration: number,
  price: number
): number {
  const limit = numberOfCommissionHours * 60
  if (personHours >= numberOfCommissionHours) return 0

  // Invert the API's minutes / 60 projection using the shortest decimal minute
  // value that reproduces the received hours. Keep fractional historical minutes.
  const projectedMinutes = personHours * 60
  const hours = fractionOf(personHours)
  let minutes = {
    numerator: hours.numerator * 60n,
    denominator: hours.denominator,
  }
  for (let precision = 1; precision <= 17; precision++) {
    const candidate = Number(projectedMinutes.toPrecision(precision))
    if (candidate / 60 === personHours) {
      minutes = fractionOf(candidate)
      break
    }
  }
  const durationScaled = BigInt(duration) * minutes.denominator
  const remaining = BigInt(limit) * minutes.denominator - minutes.numerator
  const eligible = remaining < durationScaled ? remaining : durationScaled
  const amount = fractionOf(price)
  const numerator = amount.numerator * eligible
  const denominator = 2n * durationScaled * amount.denominator
  const truncated = numerator / denominator
  return Number(
    numerator < 0n && numerator % denominator !== 0n
      ? truncated - 1n
      : truncated
  )
}

const therapySessionAdd = {
  getName() {
    return CONVERSATION_NAMES.THERAPY_SESSION_ADD
  },

  getConversation(
    target: NewCourseSessionTarget,
    loadDefaults:
      | SessionFormDefaults
      | null
      | ((ctx: MyContext) => Promise<SessionFormDefaults | null | undefined>),
    readPersonHours: (ctx: MyContext) => Promise<number | undefined>
  ) {
    return async (
      conversation: Conversation<MyContext>,
      ctx: MyContext
    ): Promise<ConversationResult | undefined> => {
      const defaults =
        typeof loadDefaults === "function"
          ? await loadDefaults(ctx)
          : loadDefaults
      if (defaults === undefined) return { ctx, stepsBack: 2 }
      // NOTICE: don't use conversation.now inside of conversation.external
      const now = await conversation.now()

      const inputs = [
        {
          name: "date",
          alias: "Дата",
          type: FORM_INPUT_TYPES.DATE,
          default: getLocalDateString(now),
          calendarOptions: {
            stop_date: "now",
          },
        },
        {
          name: "descr",
          alias: "Описание",
          type: FORM_INPUT_TYPES.STRING,
          optional: true,
        },
        {
          name: "duration",
          alias: "Продолжительность",
          type: FORM_INPUT_TYPES.SELECT,
          values: therapySessionDurations,
          default: therapySessionDurations.find(
            (item) => item.value === defaults?.duration
          )?.text,
        },
        {
          name: "priceCurrency",
          alias: "Валюта",
          type: FORM_INPUT_TYPES.SELECT,
          values: Object.values(CURRENCIES),
          default: defaults?.price.currency,
        },
        {
          name: "priceValue",
          alias: "Цена",
          type: FORM_INPUT_TYPES.STRING,
          default: defaults?.price.value.toString(),
        },
      ] as const

      const form = createForm(conversation, ctx, inputs)
      const formResult = await form.requestData()

      ctx = form.currentContext
      if (formResult.status !== FORM_RESULT_STATUSES.FINISHED) return { ctx }
      const {
        date,
        descr,
        duration,
        priceCurrency,
        priceValue: enteredPrice,
      } = formResult.data
      if (
        typeof duration !== "number" ||
        !therapySessionDurations.some(({ value }) => value === duration)
      ) {
        await ctx.reply("Выберите продолжительность сессии.")
        return { ctx }
      }
      const priceValue = parsePrice(enteredPrice)
      if (priceValue === undefined) {
        await ctx.reply(
          "Введите цену числом с десятичной точкой без лишних знаков."
        )
        return { ctx }
      }

      const personHours = await readPersonHours(ctx)
      if (personHours === undefined || !Number.isFinite(personHours))
        return { ctx, stepsBack: 2 }
      const commissionAmount = calculateSessionCommission(
        personHours,
        duration,
        priceValue
      )
      const currency = priceCurrency as CURRENCIES
      const outcome = await safeCourseExternal(conversation, "write", () =>
        addTherapySession(ctx, {
          dateTime: parseRuDate(date) || now,
          psychologist: currentUserAlias,
          client: target.clientId,
          clientEntryId: target.clientEntryId,
          therapyRequest: target.therapyRequestId,
          duration,
          price: { currency, value: priceValue },
          commission: { currency, value: commissionAmount },
          descr: descr || undefined,
        })
      )
      if (outcome.kind !== "success") {
        if (outcome.kind === "unknownOutcome" || outcome.kind === "pending")
          await ctx.reply(
            "Добавление сессии не подтверждено. Проверьте историю сессий в этой карточке."
          )
        else
          await reportCourseWriteFailure(
            ctx,
            outcome,
            "Не удалось добавить сессию."
          )
        return { ctx }
      }
      const addedSession = outcome.value
      try {
        await ctx.reply("*Добавлена сессия*", ReplyMarkup.parseModeV2)
        await ctx.reply(
          getTextOfTherapySession(addedSession),
          ReplyMarkup.parseModeV2
        )

        const commission = addedSession.commission
        if (commission && commission.value > 0) {
          const title = `Комиссия ${
            commission.value
          } ${commission.currency.toUpperCase()} — реквизиты для оплаты`
          await ctx.reply(getTextOfRequisites(title), ReplyMarkup.parseModeV2)
        }
      } catch (e) {
        conversation.log(BOT_ERRORS.REQUEST, getSafeErrorDetails(e))
      }
      return { ctx, stepsBack: 2 }
    }
  },
} satisfies BotConversation

export default therapySessionAdd
