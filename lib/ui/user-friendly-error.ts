const SECRET_OR_TOKEN_PATTERN =
  /\b(ya29\.[A-Za-z0-9\-_]+|1\/\/[A-Za-z0-9\-_]+|AIza[0-9A-Za-z\-_]{20,}|eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+|Bearer\s+[A-Za-z0-9\-_\.=]+)\b/gi;

const RAW_HTML_PATTERN = /^\s*<!doctype|^\s*<html/i;

export function formatUserFriendlyError(
  error: unknown,
  fallback = 'Something went wrong. Please try again.'
): string {
  const raw =
    typeof error === 'string'
      ? error.trim()
      : error instanceof Error
        ? error.message.trim()
        : '';

  if (!raw || RAW_HTML_PATTERN.test(raw)) {
    return fallback;
  }

  const lower = raw.toLowerCase();

  if (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('load failed') ||
    lower.includes('network request failed')
  ) {
    return 'Unable to reach FlowPilot right now. Check your internet connection and try again.';
  }

  if (
    lower.includes('aborterror') ||
    lower.includes('the operation was aborted') ||
    lower.includes('timed out') ||
    lower.includes('timeout')
  ) {
    return 'The request timed out before finishing. Please try again.';
  }

  if (
    lower.includes('unauthenticated') ||
    lower.includes('session expired') ||
    lower.includes('auth/id-token-expired')
  ) {
    return 'Your session has expired. Please sign in again to continue.';
  }

  if (lower.includes('unexpected token') && lower.includes('json')) {
    return fallback;
  }

  if (
    lower.includes('permission_denied') ||
    lower.includes('missing or insufficient permissions')
  ) {
    return 'You do not have permission to access this record. Make sure you are signed in to the right account.';
  }

  if (lower.includes('resource_exhausted') || lower.includes('quota exceeded')) {
    return 'Service quota has been temporarily reached. Wait a moment and try again.';
  }

  if (/^\s*[\[{]/.test(raw) && /[\]}]\s*$/.test(raw)) {
    return fallback;
  }

  const sanitized = raw
    .replace(SECRET_OR_TOKEN_PATTERN, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();

  if (!sanitized || sanitized.length > 260) {
    return fallback;
  }

  return sanitized;
}
