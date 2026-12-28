import { SessionData } from "@/common/types/sessionData"
import { ConversationFlavor } from "@grammyjs/conversations"
import { Context, SessionFlavor } from "grammy"

export type MyContext = Context &
  SessionFlavor<SessionData> &
  ConversationFlavor & {
    persistApplicationReplyReset?: () => Promise<void>
    manualClientAttempt?: (
      operationId: string,
      attemptId?: string
    ) => Promise<string | undefined>
    closeTrackedCourseDetail?: (
      messageId: number,
      retainedContent?: true | string
    ) => Promise<void>
  }
