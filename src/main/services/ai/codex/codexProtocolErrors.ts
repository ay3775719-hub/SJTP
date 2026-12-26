// A service failure says nothing about the installed binary or protocol capabilities.
export function isCodexServiceError(error: unknown) {
  const { code, details, message } = (error ?? {}) as { code?: string; details?: unknown; message?: string }
  const diagnostic = [code, message ?? String(error), JSON.stringify(details)].join(' ')
  return /auth|log[ _-]?(?:in|ged)|sign[ _-]?(?:in|ed)|forbidden|登录/i.test(diagnostic) ||
    /quota|usage.?limit|rate.?limit|too many requests|spend.?limit|额度|限流/i.test(diagnostic) ||
    /(?:401|403|408|429|50[0234])\b|network|fetch failed|offline|connection|socket|sending request|service unavailable|temporarily unavailable|网络/i.test(diagnostic) ||
    /ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH/i.test(diagnostic)
}

export function isDynamicToolsUnsupported(error: unknown) {
  if (isCodexServiceError(error)) return false
  const { code, message } = (error ?? {}) as { code?: string; message?: string }
  const text = message ?? String(error)
  if (/timeout|timed out|crash|exited|app_server|EPIPE|超时|崩溃|退出|不可用/i.test([code, text].join(' '))) return false
  return /dynamic_?tools|experimental|unknown field|unrecognized (?:field|parameter|argument|option)/i.test(text) ||
    /(?:unsupported|not supported).*(?:field|parameter|option)|(?:field|parameter|option).*not supported/i.test(text)
}
