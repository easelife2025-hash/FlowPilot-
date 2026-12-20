#!/usr/bin/env node
/**
 * Zero-dependency production preflight validator for FlowPilot.
 * Checks required/optional environment variables and secret hygiene
 * without ever printing secret values.
 */

const failures = [];
const warnings = [];
const passed = [];

function val(name) {
  return (process.env[name] || '').trim();
}

function requireNonEmpty(name, description) {
  if (!val(name)) {
    failures.push(`${name} is missing (${description}).`);
    return false;
  }
  passed.push(`${name} is set.`);
  return true;
}

function requireStrongSecret(name, minLength, description) {
  const v = val(name);
  if (!v) {
    failures.push(`${name} is missing (${description}).`);
    return false;
  }
  if (v.length < minLength) {
    failures.push(`${name} is shorter than ${minLength} characters.`);
    return false;
  }
  if (/^(MY_|REPLACE_|CHANGEME|TEST_|EXAMPLE)/i.test(v)) {
    failures.push(`${name} appears to still hold a placeholder value.`);
    return false;
  }
  passed.push(`${name} is set (>= ${minLength} chars).`);
  return true;
}

// 1. Core runtime & URL
requireStrongSecret('GEMINI_API_KEY', 16, 'required for AI planning & extraction');

if (requireNonEmpty('APP_URL', 'required for OAuth callbacks & self-links')) {
  try {
    const u = new URL(val('APP_URL'));
    if (u.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
      failures.push('APP_URL must use https:// in production.');
    } else if (u.protocol !== 'https:') {
      warnings.push('APP_URL is not using https:// (required for production OAuth).');
    } else {
      passed.push('APP_URL uses https://.');
    }
  } catch {
    failures.push('APP_URL is not a valid URL.');
  }
}

// 2. Cryptographic & worker secrets
const hasSession = requireStrongSecret(
  'SESSION_SECRET',
  32,
  'signs HttpOnly session cookies'
);
const hasEncKey = requireStrongSecret(
  'OAUTH_TOKEN_ENCRYPTION_KEY',
  32,
  'encrypts Google OAuth tokens at rest'
);
if (hasSession && hasEncKey && val('SESSION_SECRET') === val('OAUTH_TOKEN_ENCRYPTION_KEY')) {
  failures.push('OAUTH_TOKEN_ENCRYPTION_KEY must be distinct from SESSION_SECRET.');
}

const workerSecret = val('FLOWPILOT_WORKER_SECRET') || val('CRON_SECRET');
if (!workerSecret) {
  failures.push(
    'FLOWPILOT_WORKER_SECRET (or CRON_SECRET) is missing (required for headless cron execution).'
  );
} else if (workerSecret.length < 32) {
  failures.push('FLOWPILOT_WORKER_SECRET / CRON_SECRET is shorter than 32 characters.');
} else {
  passed.push('Worker authentication secret is set (>= 32 chars).');
}

// 3. Google OAuth credentials
requireNonEmpty('GOOGLE_OAUTH_CLIENT_ID', 'required for Google Workspace OAuth');
requireStrongSecret(
  'GOOGLE_OAUTH_CLIENT_SECRET',
  16,
  'required for Google Workspace OAuth token exchange'
);

// 4. Firebase Admin credentials
const saJson = val('FIREBASE_SERVICE_ACCOUNT_JSON');
const clientEmail = val('FIREBASE_CLIENT_EMAIL');
const privateKey = val('FIREBASE_PRIVATE_KEY');

if (saJson) {
  try {
    const parsed = JSON.parse(saJson);
    if (!parsed.client_email || !parsed.private_key) {
      failures.push('FIREBASE_SERVICE_ACCOUNT_JSON is missing client_email or private_key.');
    } else {
      passed.push('FIREBASE_SERVICE_ACCOUNT_JSON parsed cleanly.');
    }
  } catch {
    failures.push('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.');
  }
} else if (clientEmail && privateKey) {
  passed.push('FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY are set.');
} else {
  failures.push(
    'FIREBASE_SERVICE_ACCOUNT_JSON (or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY) is missing.'
  );
}

// 5. Optional recommended production services
if (val('GMAIL_PUBSUB_TOPIC') && val('GMAIL_PUBSUB_VERIFICATION_TOKEN')) {
  passed.push('Gmail Pub/Sub push notifications are configured.');
} else {
  warnings.push(
    'GMAIL_PUBSUB_TOPIC / GMAIL_PUBSUB_VERIFICATION_TOKEN not set (polling fallback will be used).'
  );
}

const monitorWebhook = val('ERROR_MONITOR_WEBHOOK_URL');
if (!monitorWebhook) {
  warnings.push(
    'ERROR_MONITOR_WEBHOOK_URL not set (errors still emit structured JSON logs).'
  );
} else {
  try {
    const wu = new URL(monitorWebhook);
    if (wu.protocol !== 'https:') {
      failures.push('ERROR_MONITOR_WEBHOOK_URL must use https://.');
    } else {
      passed.push('ERROR_MONITOR_WEBHOOK_URL uses https://.');
    }
  } catch {
    failures.push('ERROR_MONITOR_WEBHOOK_URL is not a valid URL.');
  }
}

console.log('FlowPilot Production Preflight Summary');
console.log('--------------------------------------');
console.log(`Passed:   ${passed.length}`);
console.log(`Warnings: ${warnings.length}`);
console.log(`Failures: ${failures.length}`);

if (warnings.length > 0) {
  console.log('\nWarnings:');
  for (const w of warnings) console.log(`  - ${w}`);
}

if (failures.length > 0) {
  console.log('\nMissing or invalid required configuration:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}

console.log('\nAll required production environment checks passed.');
