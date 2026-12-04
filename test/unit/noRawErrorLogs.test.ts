import { apiClient } from "@/api/common/apiClient"
import { getSafeErrorDetails } from "@/common/utils/getSafeErrorDetails"
import { withMockedApiClient } from "../helpers/apiClientMock"
import { rejectHttp, entryId } from "../helpers/courseApi"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

// Error objects from axios and grammY carry request payloads (API client
// password, JWTs, chat ids, message text). Logs must go through
// getSafeErrorDetails instead of passing the raw error as the last argument.
const RAW_ERROR_LOG =
  /(?:conversation\.log|console\.(?:error|warn|log|info|debug))\((?:[^()]|\([^()]*\))*?,\s*(?:e|err|error|exception|exitError)\s*\)/g

function sourceFiles(dir: string): Array<string> {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) {
      return sourceFiles(path)
    }
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : []
  })
}

describe("error logging", () => {
  it("never logs a raw error object", () => {
    const offenders = sourceFiles(join(process.cwd(), "src")).flatMap(
      (file) =>
        [...readFileSync(file, "utf8").matchAll(RAW_ERROR_LOG)].map(
          (match) => `${file}: ${match[0].replace(/\s+/g, " ")}`
        )
    )

    assert.deepEqual(offenders, [])
  })
})

describe("archive comment privacy", () => {
  for (const debug of ["true", "false"]) {
    it(`omits private request, detail and error data with API_DEBUG=${debug}`, async (t) => {
      const previous = {
        NODE_ENV: process.env.NODE_ENV,
        API_DEBUG: process.env.API_DEBUG,
      }
      t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      })
      const captured: unknown[][] = []
      for (const level of ["debug", "info", "error"] as const)
        t.mock.method(console, level, (...args: unknown[]) =>
          captured.push(args)
        )
      process.env.NODE_ENV = "dev"
      process.env.API_DEBUG = debug
      const detail = {
        history: [{ comment: "PRIVATE_HISTORY" }],
        archive: { comment: "PRIVATE_COMMENT" },
      }
      const mock = withMockedApiClient((config) => {
        if (config.method === "post")
          rejectHttp(config, 409, { message: "PRIVATE_BODY", ...detail })
        return { status: 200, data: detail }
      })
      t.after(mock.restore)
      const path = "http://test/psychologists/me/clients/" + entryId
      const config = {
        headers: {
          authorization: "Bearer PRIVATE_JWT",
          "X-Test": "PRIVATE_HEADER",
        },
        params: { text: "PRIVATE_PARAM" },
      }
      assert.deepEqual((await apiClient.get(path, config)).data, detail)
      await assert.rejects(
        apiClient.post(
          path + "/archive?trace=PRIVATE_QUERY",
          { comment: "PRIVATE_COMMENT" },
          config
        ),
        (error) => {
          assert.doesNotMatch(
            JSON.stringify(getSafeErrorDetails(error)),
            /PRIVATE|Bearer|Authorization/
          )
          return true
        }
      )
      assert.ok(captured.length > 0)
      assert.doesNotMatch(
        JSON.stringify(captured),
        /PRIVATE|Bearer|Authorization/
      )
    })
  }
})
