# GoogleFlow AI — Architecture Decision Records (ADRs)

This document records significant technical decisions, trade-offs, and constraints across the GoogleFlow AI codebase.

---

## ADR-001: Mobile-First Design System & Visual Tokens
- **Status**: Accepted
- **Context**: Automation tools often default to cluttered desktop-only dashboards that feel unusable on phones.
- **Decision**: Standardize on a mobile-first responsive shell (`components/layout/AppShell.tsx`) with 44px+ minimum touch targets, a 56px bottom tab bar on mobile, and a 240px+ sidebar rail on desktop. Visual tokens (`app/globals.css`, `lib/design-tokens.ts`) use a warm white canvas (`#FAF9F6`), charcoal typography (`#1C1B19`), burnt signal orange (`#C2481B`) for high-intent actions, and muted sage (`#4B5E51` / `#EEF2EE`) for secondary surfaces, paired with `Manrope` and `JetBrains Mono`.
- **Consequences**: All new screens must compose primitives from `components/ui/` and avoid unboxed pill clutter, gradients, or nested cards.

## ADR-002: Strict Separation of UI, API, Database, and Google Adapters
- **Status**: Accepted
- **Context**: Multi-user SaaS apps handling AI compilation and third-party OAuth tokens become fragile and insecure if presentation components directly invoke external APIs or hold business rules.
- **Decision**: Separate the codebase into four layers:
  1. `app/` & `components/` — UI and client state only.
  2. `app/api/` & `lib/server/` — Authenticated request validation, Gemini compilation, and workflow orchestration.
  3. `lib/firebase/`, `firebase-blueprint.json`, `firestore.rules` — Persistence schemas and tenant-isolated security rules.
  4. `lib/integrations/google/` — Official Google REST API clients for Gmail, Drive, Sheets, and Calendar.
- **Consequences**: Integration failures and API changes remain isolated to single adapter modules without coupling to React views.

## ADR-003: Server-Side Gemini Workflow Compilation with Strict Schema Validation
- **Status**: Accepted
- **Context**: Natural-language user instructions must be translated into predictable, repeatable Workspace automations without risking client-side API key exposure or arbitrary execution.
- **Decision**: Run all `@google/genai` calls exclusively inside Next.js server routes (`GEMINI_API_KEY` via `process.env`) using structured JSON `responseSchema` output, followed by deterministic server-side schema verification against an allowlisted catalog of Workspace actions.
- **Consequences**: `GEMINI_API_KEY` never enters browser bundles, and malformed or unsafe AI outputs are rejected before reaching execution.

## ADR-004: Client-Side Google OAuth (`signInWithPopup`) & Scheduling Boundary
- **Status**: Accepted
- **Context**: Hosted preview and dynamic Cloud Run environments cannot statically allowlist ephemeral redirect URLs for server-side OAuth authorization-code flows.
- **Decision**: Authenticate users with Firebase Auth `signInWithPopup` and `GoogleAuthProvider`, caching the short-lived Google OAuth access token strictly in client memory and passing it per request via `Authorization: Bearer` headers to backend routes.
- **Consequences**:
  - Interactive and active-session workflow runs work cleanly without `redirect_uri_mismatch` errors.
  - Unattended 24/7 background cron scheduling (when no user browser session is open) is explicitly deferred until offline refresh tokens, KMS encryption at rest, Cloud Scheduler/Tasks, and OAuth App Verification are provisioned.

## ADR-005: Explicit User Approval Gate for External & Destructive Actions
- **Status**: Accepted
- **Context**: Automations interacting with Gmail, Drive, Sheets, and Calendar mutate real user data and communicate externally.
- **Decision**: Require explicit confirmation UI (showing exact target items, recipients, or ranges) before any mutating or external Google API call executes, along with loop guards and per-run action limits.
- **Consequences**: Prevents accidental data loss, unintended email sends, and runaway automation loops.

## ADR-006: Firebase Auth Server Sessions & Guided Per-Service Onboarding
- **Status**: Accepted
- **Context**: FlowPilot needs verified server-side session checks for SSR routes (`/onboarding`, `/dashboard`), resilient Firestore connectivity on mobile/iframe previews, and an individual Google Workspace connection flow where users can authorize different Google accounts per service without switching their primary FlowPilot session.
- **Decision**:
  - Verify Firebase ID tokens server-side (`firebase-admin/auth`) and issue HMAC-SHA256 signed `HttpOnly` session cookies (`flowpilot_session`) storing non-secret session and onboarding resume metadata.
  - Initialize Firestore with `experimentalForceLongPolling: true` in browser contexts to avoid WebChannel drops.
  - Authorize individual Google services (Gmail, Drive, Sheets, Calendar) via an isolated `inMemoryPersistence` connector Firebase app after displaying a plain-language permission review sheet, keeping OAuth access tokens strictly in memory and saving non-secret progress under `/users/{uid}` and `/users/{uid}/integrations/{serviceId}`.
- **Consequences**: Users keep their primary FlowPilot identity intact when connecting separate Google accounts, resume interrupted onboarding seamlessly, and can skip integrations to connect later from the Dashboard.

## ADR-007: Backend Google OAuth 2.0 Connection Centre & Encrypted Token Vault
- **Status**: Accepted
- **Context**: FlowPilot's Connection Centre requires official Google OAuth 2.0 authorization for Gmail, Google Drive, Google Sheets, and Google Calendar with minimum scope selection per automation, backend token persistence, token expiry handling, refresh tokens, live connection verification, and official token revocation without exposing secrets or refresh tokens to the browser.
- **Decision**:
  - Implement server-side OAuth 2.0 Authorization Code + PKCE (`S256`) routes (`/api/integrations/google/authorize`, `/api/integrations/google/callback`, `/api/integrations/google/check`, `/api/integrations/google/disconnect`) using server-only `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`.
  - Encrypt `access_token` and `refresh_token` records per `(uid, serviceId)` on the backend using AES-256-GCM (`/lib/server/oauth-vault.ts`), exposing only non-secret status projections (`status`, `accountEmail`, `grantedScopes`, `tokenExpiresAt`, `lastCheckedAt`, `lastError`) to the client.
  - Dynamically minimize OAuth scopes based on selected automations (`resolveMinimumScopesForService`) and enforce automatic token refresh + official `oauth2.googleapis.com/revoke` revocation on disconnect.
- **Consequences**: Refresh tokens and client secrets never leave the server, expired tokens refresh seamlessly on health checks, and revoked/failed states surface accurately in `/connections` and `/dashboard`.

