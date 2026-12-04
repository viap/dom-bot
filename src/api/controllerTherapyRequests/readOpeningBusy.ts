import type { OpeningReadHint } from "@/api/common/courseOutcome"
import { getTherapyRequest } from "@/api/controllerTherapyRequests/getTherapyRequest"
import type { TransitionHint } from "@/common/dto/course.dto"
import type { MyContext } from "@/common/types/myContext"

type OpeningState =
  | { kind: "refresh" }
  | { kind: "accepted" | "acceptancePending"; requestId: string }
  | {
      kind: "interruptedTransition"
      requestId: string
      transition: TransitionHint
    }

// Only the documented blocking request is addressable. Keep the original
// confirmed command separately, including any private pre-commit comment.
export async function readOpeningBusy(
  ctx: MyContext,
  hint?: OpeningReadHint
): Promise<OpeningState> {
  if (!hint) return { kind: "refresh" }
  const detail = await getTherapyRequest(ctx, hint.requestId)
  if (hint.action !== undefined) {
    if (
      detail.caseCode === undefined &&
      detail.resumeTransition?.action === hint.action
    ) {
      return {
        kind: "interruptedTransition",
        requestId: detail._id,
        transition: {
          action: hint.action,
          expectedVersion: detail.resumeTransition.expectedVersion,
        },
      }
    }
  } else if (
    detail.caseCode === "ACCEPTANCE_PENDING" &&
    detail.acceptancePending &&
    detail.allowedActions.includes("continueAcceptance")
  ) {
    return { kind: "acceptancePending", requestId: detail._id }
  } else if (detail.caseCode === undefined && detail.accepted) {
    return { kind: "accepted", requestId: detail._id }
  }
  return { kind: "refresh" }
}
