import { AxiosError, type InternalAxiosRequestConfig } from "axios"

// Mixed case is intentional: compare the whole ID, preserve wire tokens byte for byte.
export const requestId = "A".repeat(24)
export const entryId = "B".repeat(24)
export const ownerId = "C".repeat(24)
export const userId = "D".repeat(24)
export const operationId = "E".repeat(24)
export const version = "aB".repeat(32)
export const instant = "2026-12-02T10:00:00.000Z"
export const receipt = {
  clientEntryId: entryId,
  psychologistId: ownerId,
  therapyRequestId: requestId,
  status: "archived",
  transitionedAt: instant,
} as const

export function rejectHttp(
  config: InternalAxiosRequestConfig,
  status: number,
  data: unknown
): never {
  throw new AxiosError(
    "PRIVATE_ERROR_MESSAGE",
    "ERR_BAD_RESPONSE",
    config,
    undefined,
    {
      config,
      status,
      statusText: "",
      headers: { "X-Test": "PRIVATE_HEADER" },
      data,
    }
  )
}
