/**
 * Perception Sanitizer, Font Obfuscation Probe & Network Redactor (P0/P1).
 *
 *  - Strips zero-width / bidi / control characters used in indirect prompt injection
 *  - Detects Unicode Private Use Area (PUA \uE000-\uF8FF) and obfuscated custom font patterns
 *  - Wraps untrusted web text with random per-call nonce boundaries
 *  - Redacts cookies, bearer tokens, passwords, and API secrets from network URLs/bodies
 */

// Zero-width spaces, joiners, BOM, bidi override characters
const INVISIBLE_CHARS_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

// Unicode Private Use Area (commonly used by Boss直聘 / 美团 / 大众点评 / 猫眼 custom icon/digit fonts)
const PUA_CHAR_RE = /[\uE000-\uF8FF]/;

// Suspicious dynamically generated/obfuscated webfont family names
const OBFUSCATED_FONT_RE = /(woff|icon|stone|secret|encrypt|zpfont|kanzhun|iboss|mtsi|dianping|numfont|custom[-_]?font|hash[-_]?[0-9a-f]{4,})/i;

/**
 * Removes zero-width and bidirectional override characters and collapses noisy whitespace.
 */
export function sanitizePageText(raw: string): string {
  if (!raw) return "";
  return raw.replace(INVISIBLE_CHARS_RE, "").replace(/\s+/g, " ").trim();
}

/**
 * Checks whether computed CSS styles indicate hidden/invisible text often abused
 * for indirect prompt injection (font-size: 0, opacity: 0, same foreground & background color).
 */
export function isInvisibleInjectionStyle(styles: {
  fontSize?: string;
  opacity?: string;
  color?: string;
  backgroundColor?: string;
  visibility?: string;
}): boolean {
  if (styles.visibility === "hidden" || styles.visibility === "collapse") {
    return true;
  }
  if (styles.opacity !== undefined && styles.opacity !== "") {
    const op = parseFloat(styles.opacity);
    if (Number.isFinite(op) && op <= 0.01) return true;
  }
  if (styles.fontSize !== undefined && styles.fontSize !== "") {
    const fs = parseFloat(styles.fontSize);
    if (Number.isFinite(fs) && fs < 1) return true;
  }
  if (
    styles.color &&
    styles.backgroundColor &&
    styles.backgroundColor !== "rgba(0, 0, 0, 0)" &&
    styles.backgroundColor !== "transparent" &&
    normalizeCssColor(styles.color) === normalizeCssColor(styles.backgroundColor)
  ) {
    return true;
  }
  return false;
}

function normalizeCssColor(c: string): string {
  return c.replace(/\s+/g, "").toLowerCase();
}

/**
 * Detects font-obfuscated text via:
 *  1. Unicode Private Use Area characters (\uE000-\uF8FF)
 *  2. Suspicious encrypted/obfuscated custom font-family names paired with digits/short tokens
 */
export function detectObfuscatedText(text: string, fontFamily?: string): boolean {
  if (!text) return false;
  if (PUA_CHAR_RE.test(text)) {
    return true;
  }
  if (fontFamily && OBFUSCATED_FONT_RE.test(fontFamily)) {
    // Flag short text blocks containing numbers, currency, or garbled symbols
    const trimmed = text.trim();
    if (trimmed.length > 0 && trimmed.length <= 40) {
      return true;
    }
  }
  return false;
}

/**
 * Generates a short cryptographically random nonce for untrusted page data isolation.
 */
export function generateBoundaryNonce(): string {
  const bytes = new Uint8Array(6);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Wraps untrusted page content in a randomized boundary tag to prevent prompt injection breakout.
 */
export function wrapUntrustedPageData(content: string, nonce = generateBoundaryNonce()): {
  wrapped: string;
  nonce: string;
} {
  // Neutralize any accidental occurrence of the closing tag inside page text
  const safeContent = content.replaceAll(`</untrusted_page_data_${nonce}>`, "[redacted_boundary]");
  return {
    nonce,
    wrapped: `<untrusted_page_data_${nonce}>\n${safeContent}\n</untrusted_page_data_${nonce}>`,
  };
}

// Sensitive query parameter keys and JSON/header keys to redact
const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "api_key",
  "apikey",
  "key",
  "secret",
  "password",
  "passwd",
  "pwd",
  "auth",
  "authorization",
  "cookie",
  "session",
  "sessionid",
  "sig",
  "signature",
]);

const SENSITIVE_JSON_FIELD_RE =
  /("(?:authorization|cookie|set-cookie|access_token|refresh_token|id_token|token|password|passwd|secret|api_key|apiKey|sessionId|session_id|csrfToken|x-csrf-token)"\s*:\s*")([^"]*)(")/gi;

const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi;

/**
 * Redacts sensitive query parameter values in a URL while preserving structure.
 */
export function redactUrl(rawUrl: string): string {
  if (!rawUrl || !rawUrl.includes("?")) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    let mutated = false;
    for (const [k] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) {
        parsed.searchParams.set(k, "[REDACTED]");
        mutated = true;
      }
    }
    return mutated ? parsed.toString() : rawUrl;
  } catch {
    return rawUrl;
  }
}

/**
 * Redacts tokens, cookies, and secret fields from a text/JSON response body.
 */
export function redactResponseBody(body: string, base64Encoded: boolean): {
  body: string;
  redacted: boolean;
} {
  if (!body || base64Encoded) {
    return { body, redacted: false };
  }
  let out = body.replace(SENSITIVE_JSON_FIELD_RE, "$1[REDACTED]$3");
  out = out.replace(BEARER_RE, "$1[REDACTED]");
  return { body: out, redacted: out !== body };
}
