/**
 * Outbox secret redaction firewall and tracked-secret filename detection. Every outgoing ACP update
 * passes through {@link redactUpdate} before being written to the local outbox or sent to Delta.
 */
import { isJsonObject } from '../core/json.ts'
import type { Update } from './content.ts'

/** `<acp tokens="..." type="..." time="...">mNNNNN</acp>` proxy wrappers injected by billion-context. */
const ACP_WRAPPER_RE = /<acp\b[^>]*>m\d+<\/acp>\s*/g

const PEM_PRIVATE_KEY_RE = /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----[\s\S]*?-----END(?: [A-Z0-9]+)* PRIVATE KEY-----/g
const TRUNCATED_PEM_PRIVATE_KEY_RE = /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=\r\n]{20,}/g
const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]{20,}/g
const GITHUB_TOKEN_RE = /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g
const GOOGLE_OAUTH_RE = /\bya29\.[A-Za-z0-9._-]+/g
const BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi
const URL_CREDENTIAL_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@?#]*):([^/\s@?#]+)@/gi
const QUOTED_SECRET_ASSIGN_RE =
  /\b((?:[A-Z0-9_]*_(?:API_KEY|SECRET|TOKEN)|API_KEY|DATABASE_URL)["']?\s*[:=]\s*)(["'])((?:(?!\2)[^\\\r\n]|\\.)+)\2/g
const UNQUOTED_SECRET_ASSIGN_RE =
  /\b((?:[A-Z0-9_]*_(?:API_KEY|SECRET|TOKEN)|API_KEY|DATABASE_URL)\s*[:=]\s*)([^\s"'`,;}\])#]+)/g

const SENSITIVE_KEY_RE = /^(?:[A-Z0-9_]*_(?:API_KEY|SECRET|TOKEN)|API_KEY|DATABASE_URL)$/i
const ALREADY_REDACTED_RE = /^\[REDACTED(?::[A-Z_]+)?\]$/

/** Remove `<acp ...>mNNNNN</acp>` metadata wrappers injected by the billion-context proxy. */
export function stripAcpTags(text: string): string {
  return text.replace(ACP_WRAPPER_RE, '')
}

/** Redact private keys, API/OAuth/Bearer tokens, URL credentials, and secret env assignments in `text`. */
export function redactText(text: string): string {
  if (!text) return text
  return text
    .replace(PEM_PRIVATE_KEY_RE, '[REDACTED:PRIVATE_KEY]')
    .replace(TRUNCATED_PEM_PRIVATE_KEY_RE, '[REDACTED:PRIVATE_KEY]')
    .replace(SK_KEY_RE, '[REDACTED:API_KEY]')
    .replace(GITHUB_TOKEN_RE, '[REDACTED:GITHUB_TOKEN]')
    .replace(GOOGLE_OAUTH_RE, '[REDACTED:OAUTH_TOKEN]')
    .replace(BEARER_TOKEN_RE, '$1[REDACTED:BEARER_TOKEN]')
    .replace(URL_CREDENTIAL_RE, '$1$2:[REDACTED:URL_CREDENTIAL]@')
    .replace(QUOTED_SECRET_ASSIGN_RE, (match, prefix: string, quote: string, value: string) =>
      ALREADY_REDACTED_RE.test(value.trim()) ? match : `${prefix}${quote}[REDACTED:SECRET]${quote}`,
    )
    .replace(UNQUOTED_SECRET_ASSIGN_RE, (match, prefix: string, value: string) =>
      ALREADY_REDACTED_RE.test(value.trim()) || value.startsWith('$') ? match : `${prefix}[REDACTED:SECRET]`,
    )
}

function sanitizeValue(value: unknown, insideImage = false): unknown {
  if (typeof value === 'string') return redactText(stripAcpTags(value))
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, false))
  if (!isJsonObject(value)) return value
  const isImageBlock = value.type === 'image' && typeof value.mimeType === 'string'
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (isImageBlock && key === 'data' && typeof entry === 'string') {
      out[key] = entry
      continue
    }
    if (!insideImage && SENSITIVE_KEY_RE.test(key) && typeof entry === 'string' && entry.trim()) {
      out[key] = ALREADY_REDACTED_RE.test(entry.trim()) ? entry : '[REDACTED:SECRET]'
      continue
    }
    out[key] = sanitizeValue(entry, isImageBlock)
  }
  return out
}

/** Return a sanitized copy of an outgoing ACP update with `<acp>` wrappers stripped and secrets redacted. */
export function redactUpdate(update: Update): Update {
  // `sanitizeValue` returns a plain object with identical keys and `sessionUpdate` preserved as a string.
  return sanitizeValue(update) as Update
}

/**
 * Whether `filePath` matches a secret filename pattern that must never be uploaded to Delta when
 * tracked-but-gitignored: `.env*`, `*.pem`, `*.key`, `*credentials*.json`, or `auth.json`.
 */
export function isSecretFilename(filePath: string): boolean {
  const base = filePath.split(/[\\/]/).at(-1) ?? ''
  if (!base) return false
  if (/^\.env/i.test(base)) return true
  if (/\.(?:pem|key)$/i.test(base)) return true
  if (/^auth\.json$/i.test(base)) return true
  if (/credentials/i.test(base) && /\.json$/i.test(base)) return true
  return false
}
