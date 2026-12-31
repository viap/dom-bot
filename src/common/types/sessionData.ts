import type { ReminderLink } from "@/common/dto/therapyRequest.dto"
import { PsychologistDto } from "@/common/dto/psychologist.dto"
import { UserDto } from "@/common/dto/user.dto"
import { MENU_ITEM_TYPES } from "@/components/MenuBlock/enums/menuItemTypes"
import { QuizGivenAnswers } from "@/components/Quiz/types/quizGivenAnswers"
import mongoose from "mongoose"

export type DeepLink =
  | { reminder: ReminderLink }
  | { goTo: MENU_ITEM_TYPES }
  | { requestCard: { requestId: string; revision: number } }

export type RecoveryReason = "release" | "access" | "stuck"

export type PendingRecovery = {
  reason: RecoveryReason
  interruptedConversation: boolean
}

export type InteractionState = {
  conversationVersion: number
  accessKey?: string
  pendingRecovery?: PendingRecovery
}

export type ApplicationMessagingState = {
  selectedApplicationId?: string
  selectedAt?: number
  hasThreads?: boolean
  threadAvailabilityCheckedAt?: number
}

// Confirmed in a private chat and saved before its first HTTP submission.
export type ManualClientForm = {
  fingerprint: string
  userId: string
  psychologistId: string
  name: string
  descr?: string
  operationId: string
  submission?:
    | "draft"
    | "rateLimited"
    | "uncertain"
    | "pending"
    | "openingBusy"
    | "reviewRequired"
  lastAttemptId?: string
  // Stored by earlier conversation versions.
  draft?: boolean
  refreshOnly?: boolean
  read?: { requestId: string; action?: "archive" | "restore" }
}

export type CourseDetailCleanup = { messageId: number; attempts: number } & (
  | { status: "retry"; retryAt: number }
  | { status: "restricted" | "exhausted" }
)

export type PasswordInvitation = {
  id: string
  stage: "login" | "password"
  chat: number
  sender: number
  actor: string
  target: string
  expectedLogin: string | null
  expectedCredentialVersion: number
  telegramUsername?: string
  login?: string
  expires: number
  messageId?: number
}

export type SessionData = {
  awaitingPasswordMenuReset?: boolean
  passwordResetScreen?: "menu" | "terms"
  passwordInvitation?: PasswordInvitation
  manualClientForm?: ManualClientForm
  // Write-ahead marker stored separately from the per-chat conversation.
  manualClientAttempt?: { operationId: string; attemptId: string }
  courseDetailMessageId?: number
  courseDetailRetainedContent?: true | string
  courseDetailCleanup?: CourseDetailCleanup[]
  token?: string
  hasTermsAgreement: boolean
  selectedQuiz?: mongoose.Types.ObjectId
  quizAnswers: QuizGivenAnswers
  user?: UserDto
  psychologist?: PsychologistDto
  interactionState?: InteractionState
  applicationMessaging?: ApplicationMessagingState
  menuDeepLink?: DeepLink
  syncedCommandsKey?: string
}

export const defaultSessionData = {
  hasTermsAgreement: true,
  quizAnswers: {},
}
