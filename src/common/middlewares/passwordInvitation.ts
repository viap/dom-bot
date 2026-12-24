import { Composer, Keyboard, MiddlewareFn, StorageAdapter } from "grammy"
import { putRequest } from "@/api/common/putRequest"
import { ROLES } from "@/common/enums/roles"
import { MyContext } from "@/common/types/myContext"
import { PasswordInvitation, SessionData } from "@/common/types/sessionData"
import { ReplyMarkup } from "@/common/utils/replyMarkup"
import { FORM_BUTTON_ACTIONS } from "@/components/Form/enums/formButtonActions"
import { FORM_INPUT_TYPES } from "@/components/Form/enums/formInputTypes"
import { FormBlock } from "@/components/Form/formBlock"
import { clearPasswordReset } from "@/common/middlewares/passwordMenuReset"
import { throwIfUpdateReleased } from "@/common/middlewares/updateWatchdog"
import { isCommandAddressedToOtherBot } from "@/common/utils/getFilterByCommand"
import { acknowledgeCallback } from "@/common/utils/callbackRouting"
import { getSessionKey } from "@/common/utils/getSessionKey"

const FIRST_SEPARATE_INVITATION_VERSION = 22

// Only after reading the session do we know that this callback must be
// acknowledged without a session write. Hand it back across session().
export class InaccessiblePasswordCallback extends Error {}

function mayAwaitLegacyPassword(
  session: SessionData & { conversation?: unknown },
  version: number
): boolean {
  const saved = session.interactionState?.conversationVersion
  if (
    !session.conversation ||
    saved === version ||
    (saved !== undefined &&
      Number.isSafeInteger(saved) &&
      saved >= FIRST_SEPARATE_INVITATION_VERSION)
  )
    return false

  const history = JSON.stringify(session.conversation)
  return (
    history.includes("Установить пароль") ||
    (!!session.user?.roles.includes(ROLES.ADMIN) &&
      history.includes("select_menu_item"))
  )
}

const v20PasswordPrompt = "1/1 | Введите ПАРОЛЬ"
const legacyPrompt = "Выдача временного пароля DOM #"
const loginPrompt = "Введите логин для панели."
const passwordPrompt = "Введите временный пароль."
const closed = "Выдача пароля закрыта."
const menuKeyboard = ReplyMarkup.keyboard(
  new Keyboard().text("/menu").resized().oneTime()
)

function suggestedLogin(item: PasswordInvitation): string | undefined {
  if (item.login) return item.login
  const saved = item.expectedLogin
  if (saved && saved === saved.trim().toLowerCase() && saved.length <= 100)
    return saved
  const telegram = item.telegramUsername?.trim().replace(/^@/, "").toLowerCase()
  return telegram && telegram.length <= 100 ? telegram : undefined
}

function loginQuestion(item: PasswordInvitation) {
  const login = suggestedLogin(item)
  return login ? loginPrompt + "\nПо умолчанию: " + login : loginPrompt
}

function passwordForm(item: PasswordInvitation) {
  const login = suggestedLogin(item)
  return new FormBlock(
    [
      {
        type: FORM_INPUT_TYPES.STRING,
        name: "логин",
        optional: !!login,
        default: login,
      },
      { type: FORM_INPUT_TYPES.STRING, name: "пароль" },
    ],
    item.stage === "login" ? 0 : 1
  )
}

export function passwordInvitations(
  storage: StorageAdapter<SessionData>,
  auth: MiddlewareFn<MyContext>,
  version: number,
  openMainMenu: (ctx: MyContext) => Promise<void>,
  resetMenu: (
    ctx: MyContext,
    discard: (id: number) => Promise<void>
  ) => Promise<void>
): MiddlewareFn<MyContext> {
  const authenticate = new Composer(auth).middleware()
  return async (ctx, next) => {
    throwIfUpdateReleased(ctx)
    const key = getSessionKey(ctx)
    if (!key || !ctx.chat || !ctx.from || ctx.from.is_bot) {
      if (ctx.callbackQuery?.id) await acknowledgeCallback(ctx)
      return
    }
    const session = ctx.session as SessionData & { conversation?: unknown }
    const msg = ctx.message ?? ctx.editedMessage
    const reply = msg?.reply_to_message
    const ownReply =
      reply?.from?.id === ctx.me.id &&
      (!reply.chat || reply.chat.id === ctx.chat.id)
    const ownPrompt =
      ownReply &&
      (reply.text === passwordPrompt ||
        reply.text?.startsWith(loginPrompt) ||
        reply.text?.startsWith(legacyPrompt))
    const item = session.passwordInvitation
    const chatId = ctx.chat.id
    const receipt = (id: number) => "password-input/" + chatId + "/" + id
    // Telegram omits nested replies. Identify subsequent edits and quoted
    // copies by message id without retaining the message or password.
    if (
      msg &&
      ((await storage.read(receipt(msg.message_id))) ||
        (reply && (await storage.read(receipt(reply.message_id)))))
    )
      return
    // The pinned Telegram typings predate external_reply.
    const external = (
      msg as typeof msg & {
        external_reply?: { chat?: { id: number }; message_id?: number }
      }
    )?.external_reply
    if (
      external?.chat &&
      external.message_id &&
      (await storage.read(
        "password-input/" + external.chat.id + "/" + external.message_id
      ))
    )
      return
    throwIfUpdateReleased(ctx)
    const possiblyWaiting = mayAwaitLegacyPassword(session, version)
    const legacyReply =
      ownReply &&
      (reply.text === v20PasswordPrompt ||
        reply.text?.startsWith(v20PasswordPrompt + " для "))

    const atRisk =
      legacyReply ||
      ownPrompt ||
      item ||
      session.awaitingPasswordMenuReset ||
      possiblyWaiting
    if (atRisk) {
      if (ctx.callbackQuery && !ctx.callbackQuery.message?.date)
        throw new InaccessiblePasswordCallback()
      // Clean and replayed contexts share this update's Api. A call already
      // in flight may finish, but do not start another after queue release.
      ctx.api.config.use((prev, method, payload, signal) => {
        throwIfUpdateReleased(ctx)
        return prev(method, payload, signal)
      })
    }

    async function discardInput(messageId: number) {
      throwIfUpdateReleased(ctx)
      await storage.write(receipt(messageId), {
        hasTermsAgreement: false,
        quizAnswers: {},
      })
      throwIfUpdateReleased(ctx)
      await ctx.api.deleteMessage(chatId, messageId).catch(() => undefined)
      throwIfUpdateReleased(ctx)
    }

    if (isCommandAddressedToOtherBot(ctx)) {
      if (msg && atRisk) await discardInput(msg.message_id)
      return
    }
    // An answer to an older prompt cannot cancel or supply a login to a newer invitation.
    if (
      msg &&
      (legacyReply ||
        (ownPrompt &&
          (!item ||
            (item.messageId !== undefined &&
              item.messageId !== reply.message_id))))
    ) {
      await discardInput(msg.message_id)
      return
    }

    const sendPrompt = async (invitation: PasswordInvitation) => {
      // Persist before sending. If Telegram accepted a send but its response
      // was lost, a marked reply is consumed and cannot authorize a write.
      delete invitation.messageId
      session.passwordInvitation = invitation
      throwIfUpdateReleased(ctx)
      await storage.write(key, session)
      throwIfUpdateReleased(ctx)
      const keyboard = passwordForm(invitation).inputKeyboard
      if (invitation.stage === "password") {
        // Telegram accepts only one reply_markup per message. Install the
        // form navigation, then bind the secret to its own ForceReply.
        await ctx.reply("Логин: " + invitation.login, keyboard)
      }
      const sent =
        invitation.stage === "login"
          ? await ctx.reply(loginQuestion(invitation), keyboard)
          : await ctx.reply(passwordPrompt, {
              reply_markup: { force_reply: true },
            })
      invitation.messageId = sent.message_id
    }

    if (!item) {
      if (possiblyWaiting && !session.awaitingPasswordMenuReset) {
        delete session.conversation
        delete session.menuDeepLink
        delete session.passwordResetScreen
        const pendingRecovery = session.interactionState?.pendingRecovery
        session.interactionState = {
          conversationVersion: version,
          ...(pendingRecovery && { pendingRecovery }),
        }
        session.awaitingPasswordMenuReset = true
      }
      if (session.awaitingPasswordMenuReset) await resetMenu(ctx, discardInput)
      else await next()
      if (session.passwordInvitation)
        await sendPrompt(session.passwordInvitation)
      return
    }
    if (ctx.callbackQuery) await acknowledgeCallback(ctx)
    if (msg) await discardInput(msg.message_id)
    delete session.passwordInvitation
    if (
      !ctx.message?.text ||
      ctx.from.is_bot ||
      ctx.chat.type !== "private" ||
      ctx.from.id !== item.sender ||
      ctx.chat.id !== item.chat ||
      session.interactionState?.conversationVersion !== version ||
      Date.now() >= item.expires ||
      !item.messageId ||
      ctx.message.message_id <= item.messageId ||
      (reply &&
        (!ownPrompt ||
          item.messageId !== reply.message_id ||
          reply.text !==
            (item.stage === "login" ? loginQuestion(item) : passwordPrompt)))
    ) {
      await ctx.reply(closed, menuKeyboard)
      return
    }
    const input = ctx.message.text
    await authenticate(ctx, async () => {
      throwIfUpdateReleased(ctx)
      if (
        Date.now() >= item.expires ||
        ctx.session.user?._id !== item.actor ||
        item.target === item.actor ||
        !ctx.session.user.roles.includes(ROLES.ADMIN)
      ) {
        await ctx.reply(closed, menuKeyboard)
        return
      }
      const action = passwordForm(item).getButtonAction(input)?.action
      if (action === FORM_BUTTON_ACTIONS.REJECT || input === "/cancel") {
        await ctx.reply("Выдача отменена.", menuKeyboard)
        return
      }
      if (action === FORM_BUTTON_ACTIONS.PREV) {
        await sendPrompt({ ...item, stage: "login" })
        return
      }
      if (item.stage === "login") {
        const login =
          action === FORM_BUTTON_ACTIONS.NEXT
            ? suggestedLogin(item)
            : input.trim().toLowerCase()
        if (!login || login.length > 100) {
          await ctx.reply("Введите логин длиной до 100 символов.")
          await sendPrompt(item)
          return
        }
        await sendPrompt({ ...item, stage: "password", login })
        return
      }
      if (!ownPrompt) {
        await ctx.reply(closed, menuKeyboard)
        return
      }
      let result: { login: string }
      try {
        result = await putRequest<{ login: string }>(
          ctx,
          "/users/" + item.target,
          {
            password: input,
            expectedCredentialVersion: item.expectedCredentialVersion,
            expectedLogin: item.expectedLogin,
            ...(item.login !== item.expectedLogin ? { login: item.login } : {}),
          }
        )
      } catch {
        await ctx.reply(
          "Выдача не подтверждена. Откройте форму снова и проверьте логин.",
          menuKeyboard
        )
        return
      }
      // A lost Telegram acknowledgement must not stop navigation after the
      // API has already assigned the password.
      await ctx
        .reply("Временный пароль назначен. Логин: " + result.login)
        .catch(() => undefined)
      try {
        clearPasswordReset(session)
        await openMainMenu(ctx)
      } catch {
        await ctx.reply("Не удалось открыть основное меню.", menuKeyboard)
      }
    })
  }
}
