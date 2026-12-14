// Credentials and query strings can appear in transport URLs. Log only the path.
export function logPath(url?: string): string {
  try {
    return url ? new URL(url, "http://local").pathname : ""
  } catch {
    return ""
  }
}

export function shouldLogBody(url?: string): boolean {
  const path = logPath(url)
  return (
    !!path &&
    !/^\/(users|application-messages|telegram-contact|psychologists|therapy-requests|therapy-sessions)(\/|$)/.test(
      path
    )
  )
}
