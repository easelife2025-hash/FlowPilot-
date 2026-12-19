const REDACTED = '[REDACTED]';

/**
 * Strips OAuth tokens, bearer headers, JWTs, secrets, and email body fields
 * so sensitive user data or credentials never leak into server logs, error
 * messages, or audit records.
 */
export function redactSensitiveText(input: string, maxLength = 800): string {
  if (!input) return '';

  let sanitized = input
    // Google OAuth access tokens (ya29....) & refresh tokens (1//...)
    .replace(/\bya29\.[A-Za-z0-9\-_.~+/]+=*/g, REDACTED)
    .replace(/\b1\/\/[A-Za-z0-9\-_.~+/]+=*/g, REDACTED)
    .replace(/\bAIzaSy[A-Za-z0-9\-_]{20,}\b/g, REDACTED)
    // JWTs (Firebase ID tokens, Google ID tokens, etc.)
    .replace(
      /\beyJ[A-Za-z0-9\-_]{8,}\.eyJ[A-Za-z0-9\-_]{8,}\.[A-Za-z0-9\-_]{8,}/g,
      REDACTED
    )
    // Authorization / Bearer headers
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, `$1 ${REDACTED}`)
    // Sensitive URL query / form parameters
    .replace(
      /([?&]|^)(access_token|refresh_token|id_token|client_secret|code|code_verifier|token|secret|key)=([^&\s]+)/gi,
      `$1$2=${REDACTED}`
    )
    // Sensitive JSON properties (tokens, secrets, email content fields)
    .replace(
      /("(?:access_token|refresh_token|accessToken|refreshToken|idToken|id_token|client_secret|clientSecret|codeVerifier|code_verifier|authorization|cookie|set-cookie|bodyText|emailBody|rawBody|rawEmail|snippet|private_key|privateKey)"\s*:\s*)"(?:\\.|[^"\\])*"/gi,
      `$1"${REDACTED}"`
    )
    // Cookie headers
    .replace(
      /\b(flowpilot_session|flowpilot_google_oauth_tx)=([^;\s]+)/gi,
      `$1=${REDACTED}`
    );

  if (sanitized.length > maxLength) {
    sanitized = `${sanitized.slice(0, Math.max(0, maxLength - 3))}...`;
  }
  return sanitized;
}

export function sanitizeErrorMessage(
  err: unknown,
  fallback = 'Unexpected server error.',
  maxLength = 300
): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : fallback;
  const trimmed = raw.trim() || fallback;
  return redactSensitiveText(trimmed, maxLength);
}

export function safeLogWarn(scope: string, message: string, err?: unknown): void {
  const detail =
    err !== undefined ? ` (${sanitizeErrorMessage(err, 'error', 200)})` : '';
  console.warn(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'WARN',
      scope,
      message: `${redactSensitiveText(message, 240)}${detail}`,
    })
  );
}

export function safeLogError(scope: string, message: string, err?: unknown): void {
  const detail =
    err !== undefined ? ` (${sanitizeErrorMessage(err, 'error', 200)})` : '';
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'ERROR',
      scope,
      message: `${redactSensitiveText(message, 240)}${detail}`,
    })
  );
}

export function redactObjectSecrets(obj: unknown): unknown {
  if (!obj || typeof obj !== 'object') {
    return typeof obj === 'string' ? redactSensitiveText(obj) : obj;
  }
  if (Array.isArray(obj)) {
    return obj.map(redactObjectSecrets);
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const lowerKey = key.toLowerCase();
    const isSecretKey =
      lowerKey.includes('token') ||
      lowerKey.includes('secret') ||
      lowerKey.includes('password') ||
      lowerKey.includes('authorization') ||
      lowerKey === 'auth' ||
      lowerKey === 'key' ||
      lowerKey.includes('apikey') ||
      lowerKey.includes('api_key') ||
      lowerKey.includes('privatekey') ||
      lowerKey.includes('private_key') ||
      lowerKey.includes('accesskey') ||
      lowerKey.includes('access_key') ||
      lowerKey.includes('encryptionkey') ||
      lowerKey.includes('encryption_key');
    if (isSecretKey) {
      result[key] = '[REDACTED]';
    } else if (
      lowerKey.includes('emailbody') ||
      lowerKey.includes('rawemail') ||
      lowerKey.includes('bodytext') ||
      lowerKey.includes('snippet') ||
      lowerKey.includes('contents')
    ) {
      result[key] = '[REDACTED_CONTENT]';
    } else {
      result[key] = redactObjectSecrets(value);
    }
  }
  return result;
}
