import { Update } from "@grammyjs/types"
import { Bot, RawApi, Transformer } from "grammy"
import { MyContext } from "@/common/types/myContext"

export type TelegramApiCall = {
  method: string
  payload: Record<string, unknown>
}

export function makeTelegramUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 101,
    is_bot: false,
    first_name: "Test",
    last_name: "User",
    username: "test_user",
    language_code: "ru",
    ...overrides,
  }
}

export function makePrivateChat(overrides: Record<string, unknown> = {}) {
  return {
    id: 201,
    type: "private",
    first_name: "Test",
    last_name: "User",
    username: "test_user",
    ...overrides,
  }
}

export function messageUpdate(
  text: string,
  overrides: {
    updateId?: number
    message?: Record<string, unknown>
    from?: Record<string, unknown>
    chat?: Record<string, unknown>
  } = {}
): Update {
  const from =
    overrides.from === undefined ? makeTelegramUser() : overrides.from
  const chat = overrides.chat === undefined ? makePrivateChat() : overrides.chat
  const message = {
    message_id: overrides.updateId || 1,
    date: 1780000000,
    text,
    ...(from ? { from } : {}),
    ...(chat ? { chat } : {}),
    ...overrides.message,
  }

  if (text.startsWith("/") && !Object.hasOwn(overrides.message || {}, "entities")) {
    Object.assign(message, {
      entities: [{ type: "bot_command", offset: 0, length: text.split(/\s/, 1)[0].length }],
    })
  }

  return {
    update_id: overrides.updateId || 1,
    message,
  } as Update
}

export function callbackUpdate(
  data: string,
  overrides: {
    messageId?: number
    updateId?: number
    from?: Record<string, unknown>
    chat?: Record<string, unknown>
  } = {}
): Update {
  const from =
    overrides.from === undefined ? makeTelegramUser() : overrides.from
  const chat = overrides.chat === undefined ? makePrivateChat() : overrides.chat

  return {
    update_id: overrides.updateId || 1,
    callback_query: {
      id: `callback-${overrides.updateId || 1}`,
      from,
      chat_instance: "chat-instance",
      data,
      message: {
        message_id: overrides.messageId ?? 1,
        date: 1780000000,
        chat,
      },
    },
  } as Update
}

export function installTelegramApiRecorder(
  bot: Bot<MyContext>,
  options: {
    fail?: (call: TelegramApiCall) => Error | undefined
    initialMessageId?: number
  } = {}
) {
  const calls: Array<TelegramApiCall> = []
  let nextMessageId = options.initialMessageId ?? 1000
  const transformer: Transformer<RawApi> = async (_prev, method, payload) => {
    const recordPayload = payload as Record<string, unknown>
    const call = { method, payload: recordPayload }
    calls.push(call)

    const error = options.fail?.(call)
    if (error) {
      throw error
    }

    if (method === "sendMessage") nextMessageId++
    return {
      ok: true,
      result: getTelegramResult(method, recordPayload, nextMessageId),
    } as never
  }

  bot.api.config.use(transformer)

  return {
    calls,
    byMethod(method: string) {
      return calls.filter((call) => call.method === method)
    },
  }
}

const navigation = ["Назад", "Основное меню", "Очистить поиск"]

export function recordedReplyScreen(
  messages: TelegramApiCall[],
  id = 1000 + messages.length
) {
  const payload = messages[id - 1001]?.payload
  const keyboard =
    (
      payload?.reply_markup as {
        keyboard?: (string | { text: string })[][]
      }
    )?.keyboard?.map((row) =>
      row.map((button) =>
        typeof button === "string" ? { text: button } : button
      )
    ) ?? []
  const buttons = keyboard.flat()
  const items = buttons.filter(
    ({ text }) => !navigation.includes(text) && !/^<|>$/.test(text)
  )
  return {
    id,
    keyboard,
    items,
    buttons: [...items, ...buttons.filter((button) => !items.includes(button))],
    rawText: String(payload?.text),
    text: String(payload?.text)
      .replace(/(?<!\\)\*/g, "")
      .replace(/\\([_.*[\]()~`>#+\-=|{}!\\])/g, "$1"),
  }
}

const actionText: Record<string, RegExp> = {
  back: /^Назад$/,
  root: /^Основное меню$/,
  next: />$/,
  previous: /^</,
  archive: /^(В архив|Закрыть до принятия)$/,
  restore: /^Восстановить$/,
  history: /^История архива$/,
  skip: /^Пропустить$/,
  finish: /^Завершить$/,
  separate: /^Отдельный курс$/,
  confirm: /^Подтвердить$/,
  confirmTransition: /^Подтвердить$/,
  create: /^Создать карточку$/,
  repeat: /^(Повторить .+|Отправить ту же форму)$/,
  resume: /^Продолжить принятие$/,
}

export function courseReplyButton(
  screen: ReturnType<typeof recordedReplyScreen>,
  action: string
) {
  const position = /^(row|action|session|entry|event)(\d+)$/.exec(action)
  const items =
    position?.[1] === "action"
      ? screen.items.filter(
          ({ text }) =>
            ![actionText.archive, actionText.restore, actionText.history].some(
              (match) => match.test(text)
            )
        )
      : screen.items
  const button = position
    ? items[Number(position[2])]
    : screen.buttons.find(({ text }) => actionText[action]?.test(text))
  if (!button)
    throw new Error(
      `Missing reply button "${action}" on ${screen.text} (${screen.buttons
        .map(({ text }) => text)
        .join(", ")})`
    )
  return button.text
}

function getTelegramResult(
  method: string,
  payload: Record<string, unknown>,
  messageId: number
) {
  switch (method) {
    case "sendMessage":
      return {
        message_id: messageId,
        date: 1780000000,
        chat: { id: payload.chat_id, type: "private" },
        text: payload.text,
      }
    case "setMyCommands":
    case "deleteMyCommands":
    case "answerCallbackQuery":
    case "deleteMessage":
      return true
    default:
      return true
  }
}
