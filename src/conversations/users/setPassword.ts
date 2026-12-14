import { randomUUID } from "node:crypto"
import { getRequest } from "@/api/common/getRequest"
import { UserDto } from "@/common/dto/user.dto"
import { ROLES } from "@/common/enums/roles"
import { PasswordInvitation } from "@/common/types/sessionData"
import { safeExternal } from "@/common/utils/safeExternal"
import { CONVERSATION_NAMES } from "../enums/conversationNames"
import { BotConversation } from "../types/botConversation"
import { MyContext } from "@/common/types/myContext"
import { Conversation } from "@grammyjs/conversations"

type Setup = Pick<
  PasswordInvitation,
  "expectedLogin" | "expectedCredentialVersion" | "telegramUsername"
>

const userSetPassword: BotConversation = {
  getName: () => CONVERSATION_NAMES.USER_SET_PASSWORD,
  getConversation:
    (target: UserDto) =>
    async (conversation: Conversation<MyContext>, ctx: MyContext) => {
      await safeExternal(conversation, async () => {
        const actor = ctx.session.user
        if (
          !actor?.roles.includes(ROLES.ADMIN) ||
          actor._id === target._id ||
          ctx.chat?.type !== "private" ||
          !ctx.from
        )
          return
        const setup = await getRequest<Setup>(
          ctx,
          "/users/" + target._id + "/password-setup"
        )
        if (
          !Number.isSafeInteger(setup.expectedCredentialVersion) ||
          setup.expectedCredentialVersion < 0 ||
          !(
            setup.expectedLogin === null ||
            typeof setup.expectedLogin === "string"
          )
        )
          throw new Error("Invalid password setup")
        ctx.session.passwordInvitation = {
          expectedLogin: setup.expectedLogin,
          expectedCredentialVersion: setup.expectedCredentialVersion,
          telegramUsername: setup.telegramUsername,
          stage: "login",
          target: target._id,
          actor: actor._id,
          chat: ctx.chat.id,
          sender: ctx.from.id,
          id: randomUUID(),
          expires: Date.now() + 300000,
        }
      }).catch(async () => {
        await ctx.reply("Выдача временного пароля сейчас недоступна.")
      })
      return { closeMenu: true }
    },
}
export default userSetPassword
