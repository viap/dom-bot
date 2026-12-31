import { ContactDto } from "@/common/dto/contact.dto"
import {
  THERAPY_REQUEST_CATEGORY,
  THERAPY_REQUEST_CLIENT_GENDER,
} from "@/common/enums/therapyRequestAnalytics"
import { PsychologistDto } from "@/common/dto/psychologist.dto"
import { UserDto } from "@/common/dto/user.dto"

export type AssignmentSelection = {
  expectedAssignmentRevision: number | null
  expectedCourseVersion: string
  expectedOwner: string | null
  context: "personal" | "general"
}
export type AcceptanceContinuation = {
  operationId: string
  assignmentRevision: number | null
  owner: string
  inputVersion: string
}
export type ReminderLink = {
  route: "p" | "m"
  requestId: string
  assignmentRevision: number
}

export type HandoffSelection = { owner: string; revision: number }
export type RequestManagementAction = "transfer" | "edit" | "close" | "delete"
export type RequestManagement = {
  handoffRevision: number
  actions: RequestManagementAction[]
}
export type DirectHandoffContact =
  | { type: "telegram"; username: string; verified?: boolean }
  | { type: "phone"; phoneE164: string; whatsappAvailable: boolean }

export type TherapyRequestDto = {
  _id: string

  createdAt: string
  updatedAt: string

  name: string
  descr?: string
  handoffSelection?: HandoffSelection
  management?: RequestManagement
  // Missing means an older API; it must never become an explicit null choice.
  assignmentRevision?: number | null
  assignedAt?: string | null
  waitingForClientAt?: string | null
  canMarkWaiting?: boolean
  acceptanceContinuation?: AcceptanceContinuation
  assignmentSelection?: AssignmentSelection
  directContact?: DirectHandoffContact
  secondaryContact?: DirectHandoffContact
  specialization?: string
  consultationFormat?: string

  user?: UserDto | null
  psychologist?: Omit<PsychologistDto, "clients"> | null

  contacts: Array<ContactDto>

  accepted: boolean
  clientGender?: THERAPY_REQUEST_CLIENT_GENDER
  requestCategory?: THERAPY_REQUEST_CATEGORY
  analyticsReviewRequired?: boolean
  analyticsInference?: Record<
    "clientGender" | "requestCategory",
    {
      value: string
      confidence: number
      sources: Array<string>
      reasons: Array<string>
      detectedAt?: string
      reviewedAt?: string
      reviewedBy?: string
      manual: boolean
      selfReported?: boolean
    }
  >
}
