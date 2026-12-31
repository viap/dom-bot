import { apiClient } from "@/api/common/apiClient"
import { getHeaders } from "@/api/common/getHeaders"
import { getUrl } from "@/api/common/getUrl"
import { DEFAULT_GET_TIMEOUT_MS } from "@/api/common/getRequest"
import {
  courseOk,
  courseRows,
  isCourseId,
  isCourseVersion,
} from "@/api/common/courseResponse"
import {
  exactDate,
  isAssignmentRevision,
} from "@/api/controllerTherapyRequests/assignmentSelection"
import type { RequestRow } from "@/common/dto/course.dto"
import type { MyContext } from "@/common/types/myContext"

export async function getAttentionRequests(
  ctx: MyContext,
  firstOnly = false
): Promise<RequestRow[]> {
  const limit = firstOnly ? 1 : 100
  const rows: RequestRow[] = []
  const seen = new Set<string>()
  for (;;) {
    const response = await apiClient.get(
      getUrl("/therapy-requests/queues/attention"),
      {
        ...courseOk,
        headers: getHeaders(ctx),
        timeout: firstOnly ? 5000 : DEFAULT_GET_TIMEOUT_MS,
        params: { offset: rows.length, limit },
      }
    )
    const rawCount = response.headers["x-total-count"]
    const count =
      typeof rawCount === "string" && /^(0|[1-9]\d*)$/.test(rawCount)
        ? Number(rawCount)
        : NaN
    const page = courseRows<RequestRow>(response.data)
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      page.length > limit ||
      rows.length + page.length > count
    )
      throw new Error("Unexpected attention queue")
    for (const row of page) {
      if (
        !isCourseId(row._id) ||
        seen.has(row._id) ||
        !isAssignmentRevision(row.assignmentRevision) ||
        !row.assignmentRevision ||
        !exactDate(row.assignedAt) ||
        row.status !== "pending" ||
        row.accepted ||
        row.acceptancePending ||
        !isCourseVersion(row.expectedVersion)
      )
        throw new Error("Unexpected attention row")
      seen.add(row._id)
      rows.push(row)
    }
    if (rows.length >= count) return rows
    if (!page.length) throw new Error("Attention queue changed; reopen it")
    if (firstOnly) return rows
  }
}
