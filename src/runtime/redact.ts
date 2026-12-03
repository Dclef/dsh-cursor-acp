/**
 * 日志与错误文本脱敏，防止访问令牌、API Key 或凭据路径泄漏到宿主日志或 Web UI。
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=:-]{6,}/gi,
  /\b(?:sk|csk|ghp|gho|ghs|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd|authorization)\b\s*[:=]\s*["']?[^\s"',;]{4,}/gi,
  /\b[A-Z0-9_]*?(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=\s*[^\s]{4,}/gi,
  /([?&](?:token|access_token|refresh_token|api_key|key|secret|challenge|code)=)[^&\s]+/gi,
]

export function redactSensitiveText(text: string): string {
  if (!text) return text
  let out = text
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) => {
      if (prefix && (prefix.startsWith('?') || prefix.startsWith('&'))) {
        return `${prefix}[redacted]`
      }
      return '[redacted]'
    })
  }
  return out
}
