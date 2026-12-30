import type { ClientDto } from "@/common/dto/client.dto"
import type { PriceDto } from "@/common/dto/price.dto"
import type { TherapyRequestDto } from "@/common/dto/therapyRequest.dto"
import type { UserDto } from "@/common/dto/user.dto"

export type SystemArchiveReason = "assignment_timeout" | "initial_cleanup"
export type LinkedRestore = {
  expectedVersion: string
  targetOwner: string | null
}
export type LinkedRestoreReceipt = TransitionReceipt & {
  operationId: string
  inputVersion: string
  assignmentRevision: number
  handoffRevision: number
  expectedVersion: string
}
export type TransitionAction = "archive" | "restore"
export type CourseAction = TransitionAction | "continueAcceptance"
type ClientStatus = "active" | "archived"
type RequestStatus = "pending" | "accepted" | "archived"

export type ArchiveFilter = { status?: "archived" }
export type RequestQueueFilter = ArchiveFilter & {
  accepted?: boolean
  attention?: boolean
}

export type ClientRow = ClientDto & {
  clientEntryId?: string
  status: ClientStatus
  transitionedAt: string | null
  acceptancePending: boolean
  allowedActions: CourseAction[]
  expectedVersion?: string
  caseCode?: string
}

export type RequestRow = TherapyRequestDto & {
  clientEntryId?: string | null
  status: RequestStatus
  transitionedAt?: string | null
  acceptancePending?: boolean
  allowedActions: CourseAction[]
  expectedVersion?: string
  caseCode?: string
}

// BSON references cross HTTP as full hex strings. These are distinct addresses.
type CourseIds = {
  psychologistId: string | null
  clientEntryId: string | null
  therapyRequestId: string | null
}
export type TransitionReceipt = CourseIds & {
  status: ClientStatus | RequestStatus
  transitionedAt: string
}

export type TransitionHint = {
  action: TransitionAction
  expectedVersion: string
}
type HealthyDetail = CourseIds & {
  caseCode?: never
  expectedVersion: string
  transitionedAt: string | null
  allowedActions: TransitionAction[]
  resumeTransition?: TransitionHint
  history?: {
    action: TransitionAction
    at: string
    by: string
    comment?: string
    reason?: SystemArchiveReason
    inputVersion?: string
  }[]
  archive?: {
    archivedAt: string
    archivedBy: string
    comment?: string
    reason?: SystemArchiveReason
  }
}

type RestrictedDetail = {
  caseCode: string
  allowedActions: "continueAcceptance"[]
  expectedVersion?: never
}

export type SessionAmount = { value: number; currency?: PriceDto["currency"] }

export type CourseSession = {
  _id: string
  dateTime: number
  duration: number
  descr?: string
  price?: SessionAmount
  commission?: SessionAmount
  clientEntryId?: string | null
  therapyRequest?: string | null
}

export type ClientDetail = Omit<ClientDto, "user"> & {
  status: ClientStatus
  personSessionCount?: number
} & (
    | (HealthyDetail & {
        user: UserDto
        sessions: CourseSession[]
        personHours: number
      })
    | (RestrictedDetail & {
        clientEntryId?: string
        user?: UserDto | null
        acceptancePending: boolean
      })
  )

export type RequestDetail = TherapyRequestDto & {
  linkedRestore?: LinkedRestore
  restoreReceipt?: LinkedRestoreReceipt
  status: RequestStatus
  acceptancePending?: boolean
} & (HealthyDetail | (RestrictedDetail & { clientEntryId?: string | null }))

export type AcceptChoice =
  | { mode: "attach"; clientEntryId: string; expectedVersion: string }
  | { mode: "separate"; expectedVersion: string; clientEntryId?: never }

export type CourseTarget = { entryId: string } | { requestId: string }
export type TransitionCommand =
  | { action: "archive"; expectedVersion: string; comment?: string }
  | {
      action: "restore"
      expectedVersion: string
      comment?: never
      operationId?: string
      targetOwner?: string | null
    }
