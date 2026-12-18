# UNDRIFT — Shabdsanchay Base URL Resolution Root-Cause Report

## 1. Executive Summary

UNDRIFT classifies calls through Shabdsanchay's shared `apiRequest` wrapper as incomplete (`DYNAMIC_ROUTE` with `affectsCompleteness: true` and `reasonCode: "env-fallback"`) **by design and with sound justification**—not because UNDRIFT fails to read a static definition in `vite.config.ts`. Inspection of both the Shabdsanchay repository and UNDRIFT's analyzer shows that `import.meta.env.VITE_API_BASE_URL` has **no authoritative static value** in tracked source or build configuration:

- `client/vite.config.ts` does **not** inject or `define` `VITE_API_BASE_URL`. It sets `envDir: path.resolve(__dirname, "..")` (pointing to gitignored `website/.env*` files) and configures a dev-only Vite proxy for `"/api"`.
- No `.env.production`, `.env.development`, `.env.staging`, or `wrangler.*` file is committed in the repository. Only `.env.example` (`VITE_API_BASE_URL=/api/v1`, never loaded by Vite) and a gitignored local `website/.env` exist on disk.
- In **production**, Shabdsanchay uses a split-origin architecture (`https://shabdsanchay.co.in` on Cloudflare Pages -> `https://api.shabdsanchay.co.in/api/v1` on VPS). Production `VITE_API_BASE_URL` is stored outside Git in the **Cloudflare Pages Dashboard** and injected at build time (`docs/operations/architecture-and-hosting.md` & `docs/operations/environment-and-secrets.md`, both explicitly marking the live Cloudflare Pages value `NEEDS CONFIRMATION`).

Without explicit workspace/build-target environment input specifying `VITE_API_BASE_URL`, UNDRIFT cannot prove that the fallback `"/api/v1"` is always the effective runtime base URL.

---

## 2. Actual Shabdsanchay Wrapper Behavior (`apiRequest`)

Primary source: `website/client/src/services/api/client.ts` (read-only inspection).

1. **Base URL definition (`client.ts:45`):**
   ```ts
   export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "/api/v1";
   ```
   No string `.replace(...)`, regex cleanup, or path manipulation is performed on `API_BASE_URL`.

2. **Request execution (`client.ts:155-185`):**
   ```ts
   export async function apiRequest<T>(
     path: string,
     options: RequestOptions = {},
   ): Promise<T> {
     // ... header and token setup ...
     const response = await fetch(`${API_BASE_URL}${path}`, {
       credentials: "include",
       headers: requestHeaders,
       ...init,
     });
   ```
   Every call concatenates `${API_BASE_URL}` directly in front of `path` with no trailing/leading slash insertion or query rewriting. (On `401`, lines `197-204` retry `apiRequest<T>(path, ...)` recursively with refreshed credentials.)

3. **Representative endpoint callers:**
   - **Same-file helpers (`client.ts:213-298`):**
     - `apiLogin()` -> `apiRequest<AuthLoginResponse>("/auth/login", { method: "POST", ... })` (`line 214`)
     - `apiRegister()` -> `apiRequest<AuthRegisterResponse>("/auth/register", { method: "POST", ... })` (`line 223`)
     - `apiVerifyEmail()` -> `apiRequest<AuthVerifyEmailResponse>("/auth/verify-email", { method: "POST", ... })` (`line 232`)
     - `getHealthStatus()` -> `apiRequest<HealthCheckResponse>("/health")` (`line 297`)
   - **Cross-module helpers (e.g., `website/client/src/services/api/payments.ts:33-84`):**
     - `getPaymentConfig()` -> `apiRequest<...>("/payments/config")` (`line 36`)
     - `createPaymentOrder()` -> `apiRequest<...>("/payments/create-order", { method: "POST", ... })` (`line 42`)
     - `verifyPayment()` -> `apiRequest<...>("/payments/verify", { method: "POST", ... })` (`line 56`)
     - `markPaymentFailed()` -> `apiRequest<...>("/payments/mark-failed", { method: "POST", ... })` (`line 69`)
     - `listSubmissionPayments()` -> `apiRequest<...>(`/payments/submission/${encodeURIComponent(submissionId)}`)` (`line 81`)

---

## 3. Actual Vite & Deployment Configuration Findings

| Source / Artifact | Verified Content / Status | Static Evidence for `VITE_API_BASE_URL`? |
|---|---|---|
| `website/client/vite.config.ts` (`lines 1-35`) | Sets `envDir: path.resolve(__dirname, "..")`, `server.proxy["/api"] -> "http://localhost:4000"` (`lines 11-16`), `build.outDir: "dist"`. No `define:` entry or Vite plugin setting `import.meta.env.VITE_API_BASE_URL`. | **No** — dev proxy forwards `/api/*` locally; `vite.config.ts` does not specify or hardcode `VITE_API_BASE_URL`. |
| `website/client/src/vite-env.d.ts` (`line 1`) | Contains only `/// <reference types="vite/client" />`. | **No** — ambient Vite client types only (`ImportMetaEnv` is untyped `string`/`any`). |
| `website/package.json` & `website/client/package.json` | Dev uses `vite` (`vite: >=8.1.6`); build uses `pnpm build:shared && pnpm build:client` (`vite build && node scripts/prerender-seo.mjs`). Neither script injects `VITE_API_BASE_URL`. | **No** — build scripts rely on external env files or CI/Pages env vars. |
| `website/.env.example` (`line 8`) | Sets `VITE_API_BASE_URL=/api/v1` (template file). | **No** — Vite never loads `.env.example`; it is non-binding template documentation. |
| `website/.env` (untracked, ignored) | Present on local disk (`website/.gitignore:11` ignores `.env`); **not read/dumped for secret hygiene**. | **Not tracked/portable** — workstation-local and absent from Git / other environments. |
| Tracked mode env files (`.env.development`, `.env.production`, `.env.staging`, `wrangler.toml`) | **None exist** in either `Shabdsanchay-website/` or `Shabdsanchay-website/website/`. | **No** — no tracked Vite mode env file exists. |
| `docs/operations/architecture-and-hosting.md` (`lines 18-22, 92-99`), `deployment-and-cicd.md` (`lines 26-37`), `environment-and-secrets.md` (`lines 27, 133-139`) | Production SPA (`https://shabdsanchay.co.in`) is built/hosted on **Cloudflare Pages** calling a separate backend origin (`https://api.shabdsanchay.co.in/api/v1`). `VITE_API_BASE_URL` is set in **Cloudflare Pages Dashboard Environment Variables** (outside Git), explicitly annotated `NEEDS CONFIRMATION`. | **No** — injected externally in Cloudflare Pages Dashboard during deployment build; cannot be derived from repository files. |

**Vite loading behavior (`vite` with `envDir = website/`):**
- **Development (`pnpm dev:client`):** Vite loads `website/.env` and `website/.env.development` (if present) plus shell `process.env`. If `VITE_API_BASE_URL` is `/api/v1` (or unset, hitting `?? "/api/v1"`), requests hit `http://localhost:5173/api/v1/...` and are proxied by `vite.config.ts:12` to `http://localhost:4000/api/v1/...`.
- **Production (`vite build` on Cloudflare Pages):** Vite loads `VITE_API_BASE_URL` from Cloudflare Pages Dashboard environment variables (`https://api.shabdsanchay.co.in/api/v1` per ops docs). Because `API_BASE_URL` is compiled into the bundle via `vite` static replacement of `import.meta.env.VITE_API_BASE_URL`, **any** external build-time value overrides the `?? "/api/v1"` fallback.

---

## 4. Exact UNDRIFT Resolution Path

Traced step-by-step in UNDRIFT (`Z:\OLD PC Files\parnil - My Files\Programming\UNDRIFT\UNDRIFT-SourceCode`):

1. **`apiRequest` Wrapper Discovery ([`route-helper-resolver.ts:756-864`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts#L756-L864)):**
   - `discoverFetchWrappers(index, resolver)` finds `export async function apiRequest` containing `fetch(\`${API_BASE_URL}${path}\`, ...)` (`subs.length === 2`, `subs[0] = ${API_BASE_URL}`, `subs[1] = ${path}`, `rawBetween = ""`, matching `pathParamIndex = 0`).
   - Line `840` calls `resolveBaseUrlExpression(firstExpr /* API_BASE_URL */, uri /* client.ts */, resolver)`.

2. **Environment Expression Resolution ([`base-url-resolver.ts:684-971`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/project-index/base-url-resolver.ts#L684-L971)):**
   - Section 5 (`lines 920-970`) looks up `API_BASE_URL` in `client.ts` local variable declarations (`export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "/api/v1"`) and recurses on the `??` `binary_expression`.
   - Section 4 (`lines 863-873`) evaluates `isEnvOrRuntimeLookup(leftUnwrapped)` -> returns **`true`** (matches `text.startsWith("import.meta.env")` at `line 187`).
   - Evaluates the right operand `"/api/v1"` -> `{ state: "resolved", prefix: "/api/v1", rawValue: "/api/v1", strength: "direct" }`.
   - `buildFallbackResolution()` (`lines 840-861`) intentionally marks the result as **unverified candidate** rather than verified truth:
     ```ts
     {
       state: "resolved",
       prefix: "/api/v1",
       rawValue: "/api/v1",
       strength: "inferred",
       fallbackUsed: true,
       envExpression: "import.meta.env.VITE_API_BASE_URL",
       evidence: [...]
     }
     ```
   - Back in `discoverFetchWrappers()` (`lines 845-854`), because `baseRes.strength === "inferred"`, the descriptor stores `baseUrlPrefix: "/api/v1"`, **`baseUrlState: "inferred"`**, and `baseUrlEnvExpression: "import.meta.env.VITE_API_BASE_URL"`.

3. **Endpoint Observation Generation ([`fetch-extractor.ts:1396-1589`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/fetch-extractor.ts#L1396-L1589)):**
   - When processing `apiRequest("/payments/config")` in `payments.ts`, `resolveImportedFetchWrappers()` matches `apiRequest` to the `FetchWrapperDescriptor`.
   - `extractPath("/payments/config")` returns `known` `RoutePattern` (`/payments/config`).
   - At `lines 1475-1525`, because `wrapper.baseUrlState === "inferred"`:
     - `relativePath` preserves `/payments/config`.
     - `fallbackCandidate` is composed via `joinClientBaseUrl("/api/v1", "/payments/config")` -> `/api/v1/payments/config` (`strength: "inferred"`).
     - A completeness-affecting warning is emitted (`lines 1506-1515`):
       `{ code: "DYNAMIC_ROUTE", reasonCode: "env-fallback", affectsCompleteness: true, scope: "consumer", targetDimension: "route" }`.
     - `endpoint.path` is set to `{ state: "dynamic", expression: "import.meta.env.VITE_API_BASE_URL/payments/config", ... }` (preserving uncertainty instead of promoting the fallback).
   - Observation `source` attaches both `{ role: "consumer", ...callSpan }` and `{ role: "consumer-wrapper", ...wrapper.definitionSpan }`.
   - (Note: UNDRIFT has zero `.env` or `vite.config.*` parsing logic anywhere in `packages/`.)

4. **Normalization, Matching & Coverage Reporting ([`contract-matcher.ts:159-166`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/matching/contract-matcher.ts#L159-L166), [`analysis-engine.ts:418-485`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/engine/analysis-engine.ts#L418-L485)):**
   - `getKnownRoute(obs)` checks `pathObs.state === "known"` and returns `undefined` for `"dynamic"` paths, preventing false `UND100`/`UND120` drift findings.
   - `AnalysisEngine` checks `hasCompletenessAffectingWarning` (`lines 418-425`) and `consumerScanComplete` (`lines 456-475`). Because the `DYNAMIC_ROUTE` warnings have `affectsCompleteness: true` and `scope: "consumer"`, `coverage.complete` and `coverage.consumerComplete` become `false` (and `UND110` orphaned-provider findings are withheld while unrelated verified `UND100` checks remain active).

---

## 5. Precise Root Cause

UNDRIFT is **not discarding static Vite configuration evidence**. The exact root cause is that:

1. **UNDRIFT intentionally treats unresolved `import.meta.env.* ?? fallback` expressions as uncertain (`fallbackUsed: true`, `strength: "inferred"`, `affectsCompleteness: true`)**, because statically inspecting JavaScript/TypeScript cannot establish whether `VITE_API_BASE_URL` at Vite build time is `undefined` or overridden (e.g., `/api/v2`, `/staging/api`, or `https://api.example.com/custom`).
2. **Shabdsanchay's tracked repository files contain no binding definition for `VITE_API_BASE_URL`**: `client/vite.config.ts` does not `define` it, no `.env.production`/`.env.development` file is committed, `.env` is gitignored, and production values live externally in the Cloudflare Pages dashboard (`architecture-and-hosting.md:97-99`).
3. Furthermore, UNDRIFT currently has **no workspace input mechanism** (e.g., an explicit environment-map setting or opt-in build-env profile) for the user to supply the target environment's `VITE_API_BASE_URL` value at analysis time.

---

## 6. Expected Route Composition (Verified Against Backend Providers)

Backend Express mounting in `website/server/src/app.ts:53`, `website/server/src/routes/index.ts:15-30`, `website/server/src/routes/payment.routes.ts:20-47`, `health.routes.ts:6`, and `auth.routes.ts:41-50`:

| Frontend Wrapper Call | Effective Request URL (`VITE_API_BASE_URL` = `/api/v1` or `https://api.shabdsanchay.co.in/api/v1`) | Normalized Path | Verified Backend Provider (`app.use("/api/v1", apiRouter)`) |
|---|---|---|---|
| `apiRequest("/payments/config")` (`payments.ts:36`) | `/api/v1/payments/config` or `https://api.shabdsanchay.co.in/api/v1/payments/config` | `/api/v1/payments/config` | `paymentRouter.get("/config", ...)` mounted at `/payments` -> `GET /api/v1/payments/config` |
| `apiRequest("/payments/create-order", { method: "POST" })` (`payments.ts:42`) | `.../api/v1/payments/create-order` | `/api/v1/payments/create-order` | `paymentRouter.post("/create-order", ...)` -> `POST /api/v1/payments/create-order` |
| ``apiRequest(`/payments/submission/${encodeURIComponent(submissionId)}`)`` (`payments.ts:81`) | `.../api/v1/payments/submission/:submissionId` | `/api/v1/payments/submission/:submissionId` | `paymentRouter.get("/submission/:submissionId", ...)` -> `GET /api/v1/payments/submission/:submissionId` |
| `apiRequest("/health")` (`client.ts:297`) | `.../api/v1/health` | `/api/v1/health` | `healthRouter.get("/", ...)` mounted at `/health` -> `GET /api/v1/health` |
| `apiRequest("/auth/register", { method: "POST" })` (`client.ts:223`) | `.../api/v1/auth/register` | `/api/v1/auth/register` | `authRouter.post("/register", ...)` mounted at `/auth` -> `POST /api/v1/auth/register` |

Because `joinClientBaseUrl("https://api.shabdsanchay.co.in/api/v1", "/payments/config")` strips the origin and preserves the URL pathname prefix `/api/v1` (same as `"/api/v1"`), **both** the local fallback `/api/v1` and the documented Cloudflare Pages origin+path `https://api.shabdsanchay.co.in/api/v1` compose to `/api/v1/payments/config` — *provided* `VITE_API_BASE_URL` is indeed unset or set to `.../api/v1` in the target build environment.

---

## 7. Case-by-Case Analysis (Cases A–E)

| Case | Scenario | Safe Static Conclusion in UNDRIFT | Must Remain Uncertain? |
|---|---|---|---|
| **A. Statically declared in project/build config** | e.g., Vite `define: { "import.meta.env.VITE_API_BASE_URL": JSON.stringify("/api/v1") }`, or a tracked authoritative env config (not `.env.example`), or explicit user-configured env input (`undrift.analysis.env`) setting `VITE_API_BASE_URL`. | `import.meta.env.VITE_API_BASE_URL` resolves authoritatively (`state: "resolved"` without fallback guesswork); e.g. `apiRequest("/payments/config")` -> `known` `/api/v1/payments/config`. | **No** (if unambiguously fixed by that build/config source). |
| **B. Env variable confirmed absent, fallback `/api/v1` used** | Only when build config/env profile explicitly establishes `VITE_API_BASE_URL` is unset/nullish for the target build; fallback `?? "/api/v1"` applies. | Effective base prefix is `/api/v1`; `/api/v1/payments/config` is verified. | **Yes unless absence itself is proven** — in source code alone, absence at analysis time cannot prove absence in CI/Pages builds. |
| **C. Env variable injected only at deployment (Shabdsanchay prod case)** | Set externally in Cloudflare Pages Dashboard settings (not in Git; `vite.config.ts` does not define it). | Can safely preserve `relativePath: "/payments/config"` and `fallbackCandidate: "/api/v1/payments/config"`, and detect wrapper/endpoint shapes where body shapes are static. | **Yes (without explicit env input)** — effective pathname depends on an uninspected external dashboard variable. |
| **D. Runtime/build env overrides fallback (e.g. `/api/v2` or `https://api.example.com/v2`)** | Target build sets `VITE_API_BASE_URL=/api/v2` or another path prefix. | Fallback `"/api/v1"` would be **false** (producing bogus `UND100` against `/api/v1/*` and hiding real drift against `/api/v2/*`). Must resolve to `/api/v2/...` if explicit env is given, or remain `"dynamic"` if unknown. | **Yes unless overridden value is provided.** |
| **E. Genuinely unknown base URL** | Expression depends on runtime server response, `window.location` host routing, or arbitrary function call without known env config. | Cannot infer effective pathname prefix; preserve `relativePath` only. | **Yes (always).** |

---

## 8. Smallest Justified Correction (Design Only — Not Implemented)

If we want UNDRIFT to verify environments like Shabdsanchay without weakening soundness guarantees on `??` / `||` fallbacks:

1. **Do NOT weaken `resolveBaseUrlExpression()` (`base-url-resolver.ts`)** to assume `import.meta.env.X ?? "/api/v1"` means `"/api/v1"`.
2. **Add an explicit, opt-in environment map input** (for example `undrift.analysis.environment` or workspace `AnalysisConfig.env: Record<string, string>` covering explicit `VITE_*` / `process.env.*` keys for the selected analysis target), consulted inside `isEnvOrRuntimeLookup()` / `resolveBaseUrlExpression()` before treating an env lookup as unresolved:
   - If the user configures `VITE_API_BASE_URL: "https://api.shabdsanchay.co.in/api/v1"` (or `"/api/v1"`), `resolveBaseUrlExpression()` resolves it authoritatively via `extractPathnamePrefix()` (`"/api/v1"`) with `ProjectConfiguration` evidence, clearing `fallbackUsed`, setting `baseUrlState: "resolved"`, and eliminating the `DYNAMIC_ROUTE` incomplete-coverage blocker.
   - If the key is unconfigured in `AnalysisConfig.env`, existing conservative `"inferred"` + `DYNAMIC_ROUTE (affectsCompleteness: true)` behavior remains completely intact.
   - (Optional secondary step, only as explicit opt-in and never by reading `.env.example`: an explicit non-default setting specifying a Vite `.env` mode/file path, never silently trusting gitignored workstation `.env` files across all users.)

---

## 9. Verified Facts vs. Unresolved Questions

### Verified Facts
- `client.ts:45` computes `import.meta.env.VITE_API_BASE_URL ?? "/api/v1"` and `client.ts:181` calls `fetch(\`${API_BASE_URL}${path}\`, ...)`.
- `client/vite.config.ts` specifies `envDir: ".."` and a dev proxy `"/api" -> "http://localhost:4000"`, with zero static `define` overrides for `VITE_API_BASE_URL`.
- No `.env.production` or tracked Cloudflare config (`wrangler.toml`) exists in Shabdsanchay's repo; `website/.env.example` (`VITE_API_BASE_URL=/api/v1`) is template-only, and `website/.env` is gitignored.
- Shabdsanchay ops documentation (`architecture-and-hosting.md`, `environment-and-secrets.md`) states production frontend runs on Cloudflare Pages (`shabdsanchay.co.in`) with `VITE_API_BASE_URL` injected via Cloudflare Pages dashboard settings (`https://api.shabdsanchay.co.in/api/v1`, marked `NEEDS CONFIRMATION`), calling VPS Express backend routes mounted under `app.use("/api/v1", apiRouter)`.
- UNDRIFT (`route-helper-resolver.ts`, `base-url-resolver.ts`, `fetch-extractor.ts`, `contract-matcher.ts`, `analysis-engine.ts`) preserves `relativePath` and `fallbackCandidate`, refuses to promote `?? "/api/v1"` to `"known"`, and marks consumer scope incomplete (`coverage.consumerComplete = false`).

### Unresolved Questions (Outside Static Source Evidence)
- What exact string value is currently configured for `VITE_API_BASE_URL` in the live Cloudflare Pages **Production** and **Preview** environment variable panels (even Shabdsanchay's ops docs flag this `NEEDS CONFIRMATION`)?
- What value `VITE_API_BASE_URL` holds inside the untracked local `website/.env` file on the user's workstation (intentionally not dumped).

---

**REQUIRES EXPLICIT ENVIRONMENT INPUT**
