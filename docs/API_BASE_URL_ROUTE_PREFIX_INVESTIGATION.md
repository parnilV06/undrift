# UNDRIFT — API Base URL & Route Prefix Matching Investigation

**Status:** Completed Investigation & Design Recommendation (No Production Code Modified)  
**Target Repository:** `UNDRIFT-SourceCode`  
**Scope:** End-to-end static extraction, prefix/mount composition, normalization, contract matching, and drift reporting across Fetch wrappers, Axios clients, and Express routers.

---

## 1. Executive Summary

Investigation of UNDRIFT's full analysis pipeline—verified against source code and isolated synthetic multi-file fixtures (Axios Fixtures A–G, Express Fixtures H–M, Fetch Wrappers 1–5, Phase 4 equivalence cases, and additional `request()`/router checks)—**confirms the root cause** behind the reported symptom (`complete: true` / *"Freshly Verified Current Source"*, `63 UND100`, `75 UND110`, `0 UND120`, `0 UND130`, unprefixed consumer routes such as `GET /payments/config` referencing `client.ts` as **Consumer Wrapper**, and Express provider routes prefixed with `/api/v1/...`).

### Primary Root Cause

The **Consumer Wrapper** label (`role: "consumer-wrapper"`) is emitted **only** by the Fetch wrapper pipeline (`fetch-extractor.ts:1489` paired with `discoverFetchWrappers` in `route-helper-resolver.ts`). Its base-URL extractor, `resolveBaseExpressionPrefix()` (`route-helper-resolver.ts:680-702`), **only resolves literal strings and same-file constant string literals** via `LocalReferenceResolver.resolveConstant()`.

When a centralized `fetch` wrapper in `client.ts` builds URLs using `` `${API_BASE_URL}${path}` `` where `API_BASE_URL` is any of:

- an environment fallback expression (`import.meta.env.VITE_API_BASE_URL ?? "/api/v1"`),
- an imported constant (`import { API_BASE_URL } from "./config"`), or
- a transformed expression (`(import.meta.env.X ?? "/api/v1").replace(/\/+$/, "")`),

`resolveBaseExpressionPrefix()` returns `undefined`. At `route-helper-resolver.ts:808-809` (`discoverFetchWrappers`), that `undefined` return value is silently coalesced to `""` (`resolveBaseExpressionPrefix(firstExpr, uri, resolver) ?? ""`) with **`pathSupported = true` and zero warnings**.

Consequently:

1. Cross-module callsites in API modules (`getPaymentConfig`, `getFeedback`, etc.) resolve as confident `"known"` consumer paths **without** `/api/v1` (e.g., `GET /payments/config`, `GET /feedback/:id`), each carrying `{ role: "consumer-wrapper" }` pointing to `client.ts`.
2. Express route and mount extraction on the backend **correctly** resolves custom routers and cross-file mounts into `/api/v1/payments/config`, `/api/v1/feedback/:id`, etc.
3. `ContractMatcher` sees disjoint route shapes with unequal segment counts (`2` segments vs `4` segments), producing **`0` exact matches, `0 UND120`, `0 UND130`**, **`UND100` for every wrapped consumer**, **`UND110` for every backend provider**, and **`complete: true`** (*"Freshly Verified Current Source"*) because no `affectsCompleteness: true` warning was emitted.

### Secondary Findings Discovered During Audit

Controlled fixtures also exposed related base-URL / prefix handling gaps in Axios and Express:

- **Axios cross-module clients (`Fixture B2`):** `discoverAxiosClients()` (`axios-extractor.ts:123-200`) is file-local only; importing an exported `axios.create({ baseURL: "/api/v1" })` client into feature modules yields zero consumers (or drops `baseURL` if the imported identifier happens to be named `api`).
- **Axios inline env fallback (`Fixture C2`):** `axios.create({ baseURL: import.meta.env.VITE_API_BASE_URL ?? "/api/v1" })` silently drops `baseURL` because `binary_expression` is unhandled in `discoverAxiosClients()`, emitting `GET /payments/config` with `complete: true`.
- **Axios variable env fallback (`Fixture C`):** Extracts fallback `/api/v1` silently via regex scan in `extractPathnameFromExpressionText()` without marking the environment-dependent origin/prefix as inferred or advisory.
- **Axios request-level `baseURL`, `axios(config)`, and `api.request(config)` (`Fixture D` & `Extra 1`):** Per-call `{ baseURL: "/api/internal" }` is ignored, and `api.request(...)` / `axios({ url, baseURL })` produce 0 consumers.
- **Axios absolute URLs (`Fixture E`):** `api.get("https://example.test/api/v1/payments/config")` is corrupted into `/api/v1/https://example.test/api/v1/payments/config` because `axios-extractor.ts:1199-1208` lacks the `http://`/`https://` guard present in `fetch-extractor.ts:1433-1434`.
- **Axios object-spread ordering (`Fixture G2`):** `{ baseURL: "/api/v2", ...defaults }` ignores `spread_element`, keeping `/api/v2` even when a trailing spread could override `baseURL`.
- **Silent duplicate prefix collapsing (`Phase 4b` & `Extra 3`):** `combineRoutePaths("/api/v1", "/api/v1/payments/config")` (`express-mount-resolver.ts:280-282`) and `fetch-extractor.ts:1435` strip duplicate leading prefixes, masking double-prefixed routes as false matches.
- **Express constant mount prefix (`Fixture K`):** `app.use(API_PREFIX, apiRouter)` emits `DYNAMIC_ROUTE` (`affectsCompleteness: true`) even for a same-file literal constant.

---

## 2. Evidence from Codebase Trace

End-to-end trace across the 12 pipeline stages requested in Phase 1:

| # | Stage | File & Symbols | Input | Output | Prefix Handling & Uncertainty | Information Loss? |
|---|---|---|---|---|---|---|
| 1 | Axios client discovery | `packages/analyzer-js-ts/src/frontend/axios-extractor.ts` — `discoverAxiosClients()` (`123-200`) | Single file AST + `LocalReferenceResolver` | `Map<varName, normalizedBasePathname>` (file-local) | Deterministic for local `string` / zero-sub `template_string`; heuristic regex scan for `identifier` (`extractPathnameFromExpressionText`, `103-117`); silent skip for binary/call/imported init | **Yes**: cross-file exports/imports ignored; inline `binary_expression` / `spread_element` ignored |
| 2 | Axios `baseURL` & call extraction | `axios-extractor.ts` — `checkAxiosCall()` (`255-268`), `extractAxiosObservations()` (`1198-1208`, `1253-1265`) | Call node (`axios`/`api`/local client) + `clients` map | `ApiObservation` (`role: "consumer"`, `framework: "axios"`) | Applies `combineRoutePaths(clientBasePath, path.value.rawPath)` unconditionally when `path.state === "known"` | **Yes**: ignores request-level `{ baseURL }`; corrupts `https://...` calls on configured instances; drops `api.request()` / `axios(config)` |
| 3 | Shared Fetch wrapper discovery | `packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts` — `discoverFetchWrappers()`, `resolveBaseExpressionPrefix()` (`680-702`, `796-832`) | Workspace docs + `LocalReferenceResolver` | `FetchWrapperDescriptor` (`baseUrlPrefix`, `definitionSpan`, `pathParamIndex`, etc.) | Strictly literal string or same-file literal `const` (`resolveConstant`). Two-sub templates `${BASE}${path}` **coalesce failed `resolveBaseExpressionPrefix` to `""`** (`808-809`) | **Yes (Primary Root Cause)**: env fallbacks, `.replace()`, imported constants silently become `baseUrlPrefix: ""` with `pathSupported: true` and 0 warnings |
| 4 | Shared Fetch callsite & provenance extraction | `packages/analyzer-js-ts/src/frontend/fetch-extractor.ts` — `extractFetchObservations()` (`1353-1505`) | Caller AST + `resolvedWrappers` + `FETCH_HELPER_NAMES` (`82`) | `ApiObservation` (`role: "consumer"`, `framework: "fetch"`) | Prepends `wrapper.baseUrlPrefix` via `combineRoutePaths` only if `!raw.startsWith("http://") && !raw.startsWith("https://") && !raw.startsWith(wrapper.baseUrlPrefix)` (`1432-1436`). Attaches `{ ...wrapper.definitionSpan, role: "consumer-wrapper" }` (`1489`) | Prefix silently empty if wrapper discovery defaulted to `""`; skips prefixing if path already starts with `baseUrlPrefix` |
| 5 | Express app/router bindings | `packages/analyzer-js-ts/src/backend/express-mount-resolver.ts` — `collectExpressBindings()`, `extractImportMap()`, `resolveRelativeSpecifier()` | Workspace parsed files | Per-file receiver kinds (`express-app`, `express-router`) + local/imported aliases | Deterministic AST binding analysis for `express()`, `Router()`, `express.Router()`, CommonJS/ESM imports | Minimal (dynamic non-literal requires or factory indirection omitted) |
| 6 | Express router mount composition | `express-mount-resolver.ts` — `discoverExpressMounts()` (`503-526`), `ExpressMountRegistry`, `combineRoutePaths()` (`262-285`) | App/router `.use(...)` calls across files | Recursive composed prefix map per target router + file (`mountPrefixes`) | Deterministic for `string` and zero-sub `template_string` mounts; constant identifiers (`API_PREFIX`) and env vars marked `isDynamic = true` (`DYNAMIC_ROUTE`) | Constant identifiers lose static value (`Fixture K`); `combineRoutePaths` collapses duplicate prefix (`280-282`) |
| 7 | Backend route extraction | `packages/analyzer-js-ts/src/backend/express-extractor.ts` (`1000-1080`) | Route declarations (`app.get`, `customRouter.get`, `.route()`) + `ExpressMountRegistry` | `ApiObservation` (`role: "provider"`, `framework: "express"`) | Applies `applicableMounts` (`combineRoutePaths(mount.prefix, routePath)`) when `match.receiverKind !== "express-app"`; attaches `provider-mount` evidence | Complete for static mounts; dynamic mounts emit `DYNAMIC_ROUTE(affectsCompleteness=true)` |
| 8 | Route pattern normalization | `axios-extractor.ts` / `fetch-extractor.ts` / `express-extractor.ts` -> `parseRoutePattern()` (`@undrift/core`) | Composed `rawPath` | Structured `NormalizedRoutePattern` (`segments`, `trailingSlash`) | Deterministic normalization of `/a/b/:id` into static/param segments; preserves trailing slash compatibility metadata | None after composition; completely depends on upstream `rawPath` |
| 9 | Consumer/Provider matching | `packages/core/src/matching/contract-matcher.ts` — `ContractMatcher.match()` (`355-616`), `areRouteShapesEqual()` (`451`), `checkSuspectedRouteMismatchConditions()` (`274`) | All `consumer` & `provider` observations | `ContractRelationship[]` (`exact`, `method-conflict`, `ambiguous`, `suspected-route-conflict`, `unmatched`) | Deterministic structural segment comparison across Stage 1–4. No path-prefix stripping or fuzzy base-guessing | Unprefixed consumer vs `/api/v1` provider fails segment-count equality -> Stage 4 `unmatched` |
| 10 | `UND100` & `UND110` generation | `packages/core/src/rules/protocol-rules.ts` | `relationships` + completeness flags (`backendScanComplete`, `consumerScanComplete`) | `UND100` (`unmatched` consumer) / `UND110` (`unmatched` provider) | Gated on scan completeness; if upstream wrapper extraction produced 0 blocking warnings, `complete = true` unlocks all `UND100`/`UND110` findings | Missing prefix turns clean workspace into false reciprocal `UND100` + `UND110` flood |
| 11 | Evidence & UI rendering | `apps/vscode-extension/src/views/findings-tree.ts` (`246-247`), `apps/vscode-extension/src/views/location-role.ts` (`14`), `packages/core/src/domain/evidence.ts` | Observation `source` `SourceSpan` roles | UI labels: `Consumer`, `Consumer Wrapper`, `Provider`, `Provider Mount` | Deterministic mapping from `role` metadata | Accurately shows `client.ts` as `Consumer Wrapper` when Fetch wrapper pipeline emitted the observation |

---

## 3. Axios `baseURL` Semantics & Findings

Tested programmatically using `AnalysisEngine` + `TreeSitterParserAdapter` + `JsTsAnalyzer` on isolated synthetic fixtures (`investigate-prefix-matching.mjs` & `investigate-extra.mjs`).

| Case | Code Pattern | Observed Consumer Output | Expected Output | Findings / Warnings | Root Cause / Location |
|---|---|---|---|---|---|
| **Fixture A** | `const api = axios.create({ baseURL: "/api/v1" }); api.get("/payments/config"); api.post("/issues", payload);` | `GET /api/v1/payments/config`, `POST /api/v1/issues` | Same | `complete: true`, 0 warnings | Works (`discoverAxiosClients` string literal `axios-extractor.ts:163`) |
| **Fixture B** (same-file const) | `const API_BASE_URL = "/api/v1"; const api = axios.create({ baseURL: API_BASE_URL });` | `GET /api/v1/payments/config` | Same (plus provenance) | `complete: true`, 0 warnings | Works via `resolver.resolveConstant` (`axios-extractor.ts:166`) |
| **Fixture B2** (cross-module client) | `client.ts` exports `api = axios.create({ baseURL: "/api/v1" })`; `payments.ts` imports `api` & calls `api.get("/payments/config")` | **0 consumers** (or `/payments/config` if receiver matches generic alias behavior) | `GET /api/v1/payments/config` | `complete: true`, 0 warnings, 0 findings | **Gap:** `discoverAxiosClients` (`123-200`) and `checkAxiosCall` (`255-268`) only track same-file instances |
| **Fixture C** (var env fallback) | `const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "/api/v1"; const api = axios.create({ baseURL: API_BASE_URL });` | `GET /api/v1/payments/config` | Fallback `/api/v1` with env uncertainty / inferred strength noted | `complete: true`, **0 warnings** | **Partial Gap:** `resolveConstant` fails, regex fallback `extractPathnameFromExpressionText` (`103-117`) extracts `/api/v1` silently without recording env dependency |
| **Fixture C2** (inline env fallback) | `const api = axios.create({ baseURL: import.meta.env.VITE_API_BASE_URL ?? "/api/v1" });` | `GET /payments/config` (**baseURL lost!**) | Resolved fallback `/api/v1/payments/config` or explicit `DYNAMIC_ROUTE` / inferred base uncertainty | `complete: true`, **0 warnings** | **Bug:** `discoverAxiosClients` handles `val.kind === "string" \| "identifier" \| "template_string"` only (`163-191`); `binary_expression` is silently skipped |
| **Fixture D** (request-level override) | `api.get("/payments/config", { baseURL: "/api/internal" })` | `GET /api/v1/payments/config` | `GET /api/internal/payments/config` | `complete: true`, 0 warnings | **Gap:** Request config argument is not inspected for `baseURL` (`axios-extractor.ts:1199-1208`) |
| **Fixture E** (absolute URL on configured client) | `api.get("https://example.test/api/v1/payments/config")`; `api.get("https://other.test/v2/health")` | `GET /api/v1/https://example.test/api/v1/payments/config` and `GET /api/v1/https://other.test/v2/health` | Full URL pathname only (`/api/v1/payments/config`, `/v2/health`), overriding `baseURL` | `complete: true`, 0 warnings | **Bug:** `axios-extractor.ts:1199-1208` calls `combineRoutePaths(clientBasePath, path.value.rawPath)` without checking `http://` / `https://` (`extractPath` preserves origin text when non-empty) |
| **Fixture F** (slashes) | `baseURL: "/api/v1/"` + `"/payments/config"` and `baseURL: "/api/v1"` + `"payments/config"` | Both normalized to `GET /api/v1/payments/config` | Same | `complete: true`, 0 warnings | Works (`combineRoutePaths`) |
| **Fixture G1** (spread before `baseURL`) | `axios.create({ ...defaults, baseURL: "/api/v2" })` | `GET /api/v2/payments/config` | `GET /api/v2/payments/config` | `complete: true`, 0 warnings | Happens to pass because `spread_element` is skipped and `pair` is processed |
| **Fixture G2** (spread after `baseURL`) | `axios.create({ baseURL: "/api/v2", ...defaults })` where `defaults = { timeout: 5000 }` | `GET /api/v2/payments/config` (unsafe if `defaults` defines `baseURL`) | Unknown / inferred if trailing opaque spread could override `baseURL` | `complete: true`, 0 warnings | **Gap:** `for (const pair of args[0].namedChildren()) { if (pair.kind === "pair") ... }` ignores trailing `spread_element` |
| **Extra 1** (`request` & `axios(config)`) | `api.request({ method: "GET", url: "/payments/config" })`, `api.request({ ..., baseURL: "/api/internal" })`, `axios({ method: "POST", url: "/issues", baseURL: "/api/v1" })` | **0 consumers** | Extracted consumers (or `UNSUPPORTED_PATTERN` advisory if skipped) | `complete: true`, 0 warnings | **Gap:** `checkAxiosCall` requires HTTP verb property method name (`get`, `post`, etc.) |

> **Important Note on Root Cause Exclusion:** Notice that in the Shabdsanchay symptom, findings reference **`client.ts:155:8` as `Consumer Wrapper`**. Axios extractor (`axios-extractor.ts`) never attaches `"consumer-wrapper"` evidence, nor does it currently resolve cross-module `axios.create` exports (`Fixture B2`). Therefore, `client.ts:155:8` is unambiguously a **Fetch wrapper** (`fetch-extractor.ts`), not an Axios instance, although both share prefix-resolution weaknesses.

---

## 4. Express Route Mounting & Prefix Composition Findings

Tested programmatically with `AnalysisEngine` on isolated TypeScript/Express synthetic fixtures:

| Case | Code Pattern | Observed Provider Output | Expected Output | Warnings / Completeness | Notes |
|---|---|---|---|---|---|
| **Fixture H** (single mount) | `app.use("/api/v1", r)` where `r.get("/payments/config", ...)` | `GET /api/v1/payments/config` | `GET /api/v1/payments/config` | `complete: true`, 0 warnings | Works cleanly |
| **Fixture I** (nested cross-file mounts) | `app.use("/api", apiRouter)` -> `apiRouter.use("/v1", payRouter)` -> `payRouter.get("/payments/config")` | `GET /api/v1/payments/config` | `GET /api/v1/payments/config` | `complete: true`, 0 warnings | Works cleanly via recursive `ExpressMountRegistry` |
| **Fixture J** (multiple mounts of same router) | `app.use("/api/v1", r)` and `app.use("/internal", r)` | Emits **both** `GET /api/v1/payments/config` and `GET /internal/payments/config` | Both paths | `complete: true`, 0 warnings | Works cleanly |
| **Fixture K** (constant mount prefix) | `const API_PREFIX = "/api/v1"; app.use(API_PREFIX, r)` | Path `state: "dynamic"` (`Dynamic mount prefix expression in Express use(): API_PREFIX`) | `GET /api/v1/payments/config` (same-file constant) | `complete: false`, `DYNAMIC_ROUTE (completeness=true)` | **Gap:** `discoverExpressMounts` (`express-mount-resolver.ts:503-526`) checks only `prefixArg.kind === "string"` and 0-sub `template_string`, without calling `LocalReferenceResolver.resolveConstant` |
| **Fixture L** (dynamic env mount) | `app.use(process.env.API_PREFIX as string, r)` | Path `state: "dynamic"` | Must remain dynamic (do not guess) | `complete: false`, `DYNAMIC_ROUTE (completeness=true)` | Correct conservative behavior |
| **Fixture M** (chained `.route()` + local router) | `app.route("/api/v1/certificates").get(...).post(...)` and same-file `const certs = Router(); certs.get(...); app.use("/api/v1", certs);` | `GET /api/v1/certificates`, `POST /api/v1/certificates` | Both preserved | `complete: true`, 0 warnings | Works cleanly (`express-extractor.ts:1000-1080` excludes `express-app` from mount prefixing, only mounts `express-router`) |
| **Extra 2** (two local routers in 1 file) | `routerA.get("/items")`, `routerB.get("/items")`, `app.use("/api/v1", routerA)`, `app.use("/api/v2", routerB)` | `GET /api/v1/items`, `GET /api/v2/items` | Both distinct composed paths | `complete: true`, 0 warnings | Works cleanly |

**Conclusion on Backend Extraction:** Express custom router recognition (`Router()`, `express.Router()`), cross-file ESM/CJS mounts, nested mounts, multi-mounts, and `.route()` chaining **already work properly** for static literal mount paths. Backend Express mounting is **not** causing the unprefixed consumer mismatch; instead, Express is producing the true `/api/v1/...` routes while the Fetch wrapper frontend loses `/api/v1`.

---

## 5. Cross-Layer Normalization & Matching Analysis

### 5.1 Fetch Wrapper Deep Dive (Exact Mechanism Behind `client.ts:155:8`)

Let's examine `Fetch Wrapper 1–5` from `investigate-prefix-matching.mjs`:

1. **`Fetch Wrapper 1` — `const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "/api/v1"` inside `client.ts`:**
   - `client.ts` exports `request(path, options)` calling ``fetch(`${API_BASE_URL}${path}`, { ...options })``.
   - `client/payments.ts` calls `request("/payments/config")` and ``request(`/feedback/${id}`)``.
   - `server/app.ts` mounts `paymentRouter` at `"/api/v1"` with `/payments/config` and `/feedback/:id`.
   - **Observed Result:**
     - `complete: true`, **0 warnings**.
     - Consumers extracted: `GET /payments/config` and `GET /feedback/:id`, each with `Consumer Wrapper` (`wrapperUri: client/client.ts`).
     - Providers extracted: `GET /api/v1/payments/config` and `GET /api/v1/feedback/:id`.
     - Findings emitted: **2× `UND100`** + **2× `UND110`**, **0 `UND120`**, **0 `UND130`**.
   - **Why (`route-helper-resolver.ts:680-702, 796-815`):**
     `discoverFetchWrappers` sees 2 template substitutions (`subs.length === 2`): `${API_BASE_URL}` (`firstExpr`) and `${path}` (`secondExpr`). It calls `resolveBaseExpressionPrefix(firstExpr, uri, resolver)`. Because `API_BASE_URL` is initialized to a `binary_expression` (`import.meta.env.VITE_API_BASE_URL ?? "/api/v1"`), `resolver.resolveConstant("API_BASE_URL", ...)` returns `{ state: "unresolved" }`. Line `809` executes `?? ""` silently, sets `baseUrlPrefix = ""`, sets `pathSupported = true`, and registers the wrapper with an empty prefix!

2. **`Fetch Wrapper 2` — `import { API_BASE_URL } from "./config"`:**
   - **Observed Result:** Identical silent failure: `GET /payments/config`, `wrapperUri: client/client.ts`, `complete: true`, **0 warnings**, `UND100`.
   - **Why:** `LocalReferenceResolver.resolveConstant()` (`local-reference-resolver.ts`) only indexes constants within the same file; imported constants are `unresolved`, and `route-helper-resolver.ts:809` silently falls back to `""`.

3. **`Fetch Wrapper 3` — `const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? "/api/v1").replace(/\/+$/, "")`:**
   - **Observed Result:** Identical silent failure: `GET /payments/config`, `wrapperUri: client/client.ts`, `complete: true`, **0 warnings**, `UND100`.

4. **`Fetch Wrapper 4` — Intermediate variable inside wrapper (`const target = `${API_BASE_URL}${path}`; return fetch(target, ...)`):**
   - **Observed Result:** Wrapper template discovery fails (`target` is not inline template literal), emitting `DYNAMIC_ROUTE (completeness=true)` on `target` inside `client.ts` (`complete: false`), while `client/payments.ts` calls to `request(...)` fall back to the legacy `FETCH_HELPER_NAMES` set (`new Set(["request"])` at `fetch-extractor.ts:82`) with **no `baseUrlPrefix`** (`GET /payments/config`, no `wrapperUri`).

5. **`Fetch Wrapper 5` — Unrecognized wrapper name or `+` concatenation (`export function apiRequest(path, options) { return fetch(BASE + path, options); }`):**
   - **Observed Result:** `BASE + path` emits `DYNAMIC_ROUTE (completeness=true)` on `client.ts`; `apiRequest("/payments/config")` in `payments.ts` produces **0 consumers**.

### 5.2 Phase 4 Cross-Layer Equivalence Results

| Scenario | Observed Result | Assessment |
|---|---|---|
| **Phase 4a:** Axios static `baseURL: "/api/v1"` + Express `app.use("/api/v1", r)` (`GET /payments/config`) | Both normalize to `GET /api/v1/payments/config`. Exact match, `0` findings, `complete: true`. | **Works** for same-file static Axios + Express |
| **Phase 4b / Extra 3:** Duplicate prefix (`baseURL: "/api/v1"` + `api.get("/api/v1/payments/config")`, or Fetch wrapper `/api/v1` + `request("/api/v1/payments/config")`) | Both compose to `/api/v1/payments/config` (exact match, `0` findings) instead of `/api/v1/api/v1/payments/config`. | **Masking Risk:** `combineRoutePaths` (`express-mount-resolver.ts:280-282`) and `fetch-extractor.ts:1435` silently strip a duplicate prefix instead of faithfully representing HTTP path concatenation (Axios & Fetch actually request `/api/v1/api/v1/...` when `baseURL` is `/api/v1`). |
| **Phase 4c:** Unprefixed Fetch (`GET /payments/config`) vs Express `/api/v1` (`GET /api/v1/payments/config`) | Non-match: `UND100` + `UND110`. | **Expected** when routes genuinely differ (must NOT strip `/api/v1` heuristically during matching). |
| **Phase 4d:** Multiple Axios instances (`v1 = axios.create({ baseURL: "/api/v1" })`, `v2 = axios.create({ baseURL: "/api/v2" })`) in same file | Emits distinct `GET /api/v1/payments/config` and `GET /api/v2/payments/config`. | **Works** within one file; fails cross-file (`Fixture B2`). |

---

## 6. Explanation of `UND100`, `UND110`, and Absence of `UND120` / `UND130`

Why the real-world report showed **`63 UND100`**, **`75 UND110`**, **`0 UND120`**, **`0 UND130`**, and **`Freshly Verified Current Source`**:

1. **Why `0 UND120` (Method Conflict):**  
   In `ContractMatcher.match()` (`contract-matcher.ts:451`), Stage 2 requires `areRouteShapesEqual(cRoute, pRoute)` which checks `routeA.segments.length !== routeB.segments.length` before checking structural segment equality. Because unprefixed consumers have e.g. `["payments", "config"]` (length `2`) and prefixed providers have `["api", "v1", "payments", "config"]` (length `4`), Stage 2 rejects every candidate pair even if methods differ.
2. **Why `0 UND130` (Suspected Route Mismatch):**  
   In `checkSuspectedRouteMismatchConditions()` (`contract-matcher.ts:274`), Condition 2 explicitly enforces `if (cRoute.segments.length !== pRoute.segments.length) return false;` (Stage 3 compares single-segment substitutions of equal-length paths). A missing `/api/v1` prefix shifts segment count by `2`, so Stage 3 returns zero candidates.
3. **Why reciprocal `UND100` (`63`) and `UND110` (`75`):**  
   With Stage 1, 2, and 3 yielding no pairs, Stage 4 (`contract-matcher.ts:576-615`) classifies all 63 consumers as `unmatched` (`discovered`) -> `UND100` and all 75 providers as `unmatched` (`orphaned`) -> `UND110`.
4. **Why `"Freshly Verified Current Source"` (`complete: true`, generation `317`):**  
   `resolveBaseExpressionPrefix()` returning `undefined` triggers a silent `?? ""` default in `route-helper-resolver.ts:808-809` rather than a `DYNAMIC_ROUTE` / `affectsCompleteness: true` warning. With no parser blockers or blocking coverage warnings, `protocol-rules.ts` sees `backendScanComplete: true` and `consumerScanComplete: true`, setting `analysis.complete = true`, saving a fresh accepted snapshot, and unlocking all `UND100` and `UND110` rules.

---

## 7. Ruled-Out Hypotheses

- **Ruled out — Express router / mount composition failure:** Custom-named routers, nested cross-file router mounts, chained `.route()`, and multi-mounted routers (`Fixtures H, I, J, M, Extra 2`) are resolved accurately.
- **Ruled out — `ContractMatcher` overly strict URL matching:** `ContractMatcher` is working **as designed**. Speculatively ignoring a `/api/v1` prefix mismatch during matching would violate determinism and falsely suppress genuine mismatches (`Phase 4c`). The bug is upstream in frontend prefix acquisition.
- **Ruled out — Axios static `baseURL` entirely broken:** Same-file `axios.create({ baseURL: "/api/v1" })` and same-file literal constant `baseURL` already work (`Fixtures A, B, Phase 4a`).
- **Ruled out — Wrapper callsite extraction itself missing:** Wrapper resolution for `client.ts` **is firing** (proven by the `"Consumer Wrapper"` `sourceLocations` role in the report); it is specifically the wrapper's **`baseUrlPrefix` resolution** that silently degrades to `""`.

---

## 8. Current vs Expected Behavior Matrix

| Pattern | Current Behavior | Expected / Target Behavior |
|---|---|---|
| Fetch wrapper with env fallback (`const API_BASE_URL = import.meta.env.X ?? "/api/v1"`) | Silent `baseUrlPrefix: ""`, emits `/payments/config` as `known`, `complete: true` -> reciprocal `UND100`+`UND110` | Resolve bounded literal fallback (with `inferred` provenance + non-fabricated env note) OR emit `DYNAMIC_ROUTE` warning if no safe static prefix exists—**never** silently strip `/api/v1` and claim `complete: true` |
| Fetch wrapper with cross-file imported constant (`import { API_BASE_URL } from "./config"`) | Silent `baseUrlPrefix: ""`, emits `/payments/config`, `complete: true` | Resolve 1-hop cross-module exported constant (recursing up to bounded env-fallback / literal) -> `/api/v1/payments/config` |
| Fetch wrapper with trailing-slash sanitization (`.replace(/\/+$/, "")`) | Silent `baseUrlPrefix: ""`, emits `/payments/config`, `complete: true` | Recognize `.replace(/\/+$/, "")` / `.trim()` on a resolvable base expression without losing `/api/v1` |
| Cross-file `axios.create({ baseURL })` (`export const api = ...`) | Client ignored across files (`0` consumers in imported modules) | Exported Axios instance registry across workspace files -> `GET /api/v1/payments/config` |
| `axios.create({ baseURL: import.meta.env.X ?? "/api/v1" })` | Inline binary expression dropped -> `GET /payments/config` | Same bounded fallback/uncertainty logic as Fetch wrapper -> `/api/v1/payments/config` (`inferred`) or `DYNAMIC_ROUTE` if unknown |
| `api.get("https://host/api/v1/payments/config")` on Axios client with `baseURL` | Corrupted into `/api/v1/https://host/api/v1/payments/config` | Guard against `http://` / `https://` -> extract pathname `/api/v1/payments/config` cleanly |
| `api.get("/payments/config", { baseURL: "/api/internal" })` | Request-level `baseURL` ignored -> `/api/v1/payments/config` | Request-level `baseURL` overrides instance `baseURL` -> `/api/internal/payments/config` |
| Express `app.use(API_PREFIX, router)` with local literal const | Emits `DYNAMIC_ROUTE (completeness=true)` | Resolve same-file (and 1-hop exported) literal constant prefix -> composed route |
| Duplicate prefix (`baseURL: "/api/v1"` + `"/api/v1/..."`) | Silently deduplicated by `combineRoutePaths` | Do not silently collapse for HTTP consumers (`combineRoutePaths` HTTP path join vs Express mount vs intentional dedup requires explicit review; see Section 11) |

---

## 9. Test Coverage Gap Assessment

Existing tests inspect only narrow happy paths and do **not** exercise any of the failure modes above:

### Existing Coverage Observed

- `tests/core/effective-route-resolution.test.ts`:
  - **Express:** static single mount, root `/` under mount, nested transitive multi-file mounts, chained `.route()`, dynamic mount emitting `DYNAMIC_ROUTE` (lines 31–278).
  - **Fetch URL templates & wrappers:** direct `fetch(\`${API_BASE_URL}/api/transactions\`)` with `(import.meta.env.VITE_API_URL || '').replace(/\/$/, '')` works in *direct* `fetch()` (`fetch-extractor.ts` regex fallback, lines 282–320), `request<T>` wrapper *without* dynamic baseURL (lines 640–705), local constant `http://localhost:5000/api/v1` (lines 350–370).
  - **Axios:** same-file `axios.create({ baseURL: "/api/community/posts" })` with query concatenation (lines 374–424).
- `tests/integration/real-world-reliability-regression.test.ts`:
  - **Fetch wrapper (`REL-P2-FETCH-001`):** `apiRequest` wrapper with `fetch(\`${API_BASE}\${path}\`)` where `API_BASE` is a **same-file string literal** (`http://localhost:4000`) or empty template—no test uses an env fallback or imported `API_BASE_URL` in a wrapper (`lines 318–495`), and line 629 uses unprefixed `fetch(\`${baseUrl}/api/v1/publications/${id}\`)`.
- `tests/analyzer/axios-extractor.test.ts` & `express-extractor.test.ts`: Test direct calls, same-file `api`, and dynamic URLs; zero occurrences of `baseUrl` / `combineRoutePaths` / `discoverAxiosClients` tests outside `effective-route-resolution.test.ts`.
- `tests/core/contract-matcher.test.ts` & `protocol-drift-rules.test.ts`: Thoroughly cover Stage 1–4 matching, segment mismatch rejection, `UND100` / `UND110` completeness gating, and `UND120` / `UND130` suppression—none test cross-module wrapper base URL loss.

### Missing Regression Tests

1. Fetch wrapper (`request` / `apiRequest`) with `const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "/api/v1"` matched against Express `app.use("/api/v1", router)`.
2. Fetch wrapper with imported `API_BASE_URL` from `./config` and/or `.replace(/\/+$/, "")`.
3. Cross-file `export const api = axios.create({ baseURL: "/api/v1" })` imported into consumer modules.
4. `axios.create({ baseURL: import.meta.env.VITE_API_BASE_URL ?? "/api/v1" })` inline fallback, request-level `{ baseURL }` override, absolute URL override, and trailing `{ baseURL: "/api/v2", ...defaults }` spread safety.
5. Express `app.use(API_PREFIX, router)` with resolvable constant vs genuinely dynamic env var.
6. End-to-end test verifying **zero** silent `baseUrlPrefix: ""` fallback when wrapper base URL expression cannot be resolved.

---

## 10. Minimal Recommended Fix Architecture (Design Only)

Keep matching (`ContractMatcher`) completely unchanged and strict. Fix base-URL acquisition cleanly inside `@undrift/analyzer-js-ts` with deterministic/bounded provenance:

### 1. Bounded Base-Expression Resolution Helper (Shared by Fetch Wrapper, Axios, and Express Mounts)

Extract/extend a focused AST evaluator (reusing `LocalReferenceResolver` + optional workspace `LocalDeclarationIndex` 1-hop export resolution):

- **Literal / zero-sub template:** Resolves directly (`"resolved"`, `strength: "direct"` / `"resolved"`). Normalize `http(s)://...` origins to their pathname.
- **Same-file or 1-hop imported `const` identifier:** Follow export/import bindings safely (`maxDepth = 2`, cycle-guarded).
- **Safe `.replace(/\/+$/, "")` / `.trim()` wrapper call:** Unwrap receiver and re-evaluate cleanly (already done heuristically in `fetch-extractor.ts` for direct `fetch()`, missing in `route-helper-resolver.ts` and `axios-extractor.ts`).
- **Environment fallback `left ?? right` or `left || right`:** Inspect whether `left` is an env/runtime config lookup (`import.meta.env.*` or `process.env.*` or `window.__ENV__.*`) and `right` statically resolves to a valid pathname/URL prefix (`"/api/v1"` or `"http://.../api/v1"`).
  - If yes -> return `{ state: "fallback-resolved", prefix: "/api/v1", envExpr: "...", strength: "inferred" }` **and** record an advisory (non-completeness-blocking) limitation note stating fallback `/api/v1` was used because the runtime env variable cannot be known statically.
  - **Critical invariant (No Silent `""` Drop):** If `resolveBaseExpressionPrefix` **cannot** resolve `firstExpr` at all (not literal, not bounded const, not safe fallback, e.g., opaque `getBaseUrl()`), **never** coalesce to `""` with `pathSupported = true`! Instead, return `unresolved` and emit a `DYNAMIC_ROUTE` warning on the wrapper/client so UNDRIFT never fabricates unprefixed `"/payments/config"` routes under `complete: true`.
  - **Exception (Genuine Empty Env Fallback):** Only if a wrapper intentionally uses `import.meta.env.VITE_API_URL ?? ""` (where `right` **explicitly evaluates to `""`**), is `prefix: ""` legitimately resolved! Distinguish *"fallback is `""`"* from *"failed to evaluate `firstExpr`"*.

### 2. Cross-Module Axios Client Registry & Axios Extraction Fixes

- Mirror `discoverFetchWrappers` / `ExpressMountRegistry`: add a workspace-level `discoverAxiosClients(index, resolver)` step mapping exported `axios.create(...)` declarations and their normalized `baseURL` (plus spread/fallback status) across 1-hop ES/CommonJS imports in `JsTsAnalyzer`.
- Respect **object-spread ordering** in `axios.create({ ... })` using the same source-order pattern already established in `REL-P2-FETCH-001` (`{ baseURL: "/api/v2", ...opaqueSpread }` invalidates certainty unless overridden afterward).
- Guard `axios-extractor.ts:1199-1208` against `http://` / `https://` request URLs so instance `baseURL` is **not** prepended onto absolute URLs (aligning with Axios runtime semantics and `fetch-extractor.ts:1433`).
- Inspect request config argument (`2nd` arg on `get`/`delete`/`head`/`options`, `3rd` arg on `post`/`put`/`patch`) for literal/constant `{ baseURL }` override.
- Support or explicitly emit advisory `UNSUPPORTED_PATTERN` for `api.request(config)` / `axios(config)` when statically inspectable vs unanalyzable.

### 3. Express Constant Mount Resolution

- Pass `LocalReferenceResolver` into `discoverExpressMounts()` (`express-mount-resolver.ts`) so same-file (and 1-hop exported) literal constants in `app.use(API_PREFIX, router)` resolve cleanly without emitting false `DYNAMIC_ROUTE`, while keeping `process.env.*` dynamic (`affectsCompleteness: true`).

### 4. Careful Review of `combineRoutePaths` Duplicate-Prefix Stripping

- Audit `combineRoutePaths(prefix, child)` (`express-mount-resolver.ts:280-282`) vs `fetch-extractor.ts:1435`:
  - Check why existing tests or Express nested mounts rely on `cleanChild.startsWith(cleanPrefix + "/")`.
  - Note that in HTTP clients (Axios & Fetch), `baseURL: "/api/v1"` + `"/api/v1/payments/config"` **actually requests `/api/v1/api/v1/payments/config`** over the wire (`axios` uses `combineURLs`, Fetch uses string concatenation), unless intentionally guarded. Separating `joinClientBaseUrl(base, rawPath)` (pure path concatenation unless `rawPath` is absolute `http(s)://`) from Express mount composition avoids masking real double-prefix bugs! *(Verify existing `effective-route-resolution.test.ts` before changing `combineRoutePaths` itself!)*

---

## 11. Risk Assessment & Edge Cases

1. **Double-prefixing if wrapper caller already passes `/api/v1/...`:** Changing `combineRoutePaths` blindly might affect an existing test or wrapper convention where callers mix `request("/payments")` and `request("/api/v1/payments")` (see `Extra 3` & `fetch-extractor.ts:1435`). Must verify against `effective-route-resolution.test.ts` (line 374 Cubit test) before altering deduplication rules.
2. **Same-origin `VITE_API_URL ?? ""` + Vite proxy (`fetch("${API_URL}/api/v1/...")`):** When a wrapper resolves `right = ""`, its prefix is genuinely `""`, and the callsite string already contains `/api/v1/...`. Evaluating `left ?? right` must therefore return `""` when `right` is `""`, and only trigger `DYNAMIC_ROUTE` when `firstExpr` itself is *unresolvable* (not empty).
3. **Production deployments with domain-only or subpath `VITE_API_BASE_URL`:** An env fallback like `import.meta.env.VITE_API_BASE_URL ?? "/api/v1"` assumes `VITE_API_BASE_URL` at runtime uses the same `/api/v1` base path; if production sets `https://api.example.com` *without* `/api/v1`, fallback matching cannot detect runtime misconfiguration. Recording `"inferred"` strength and a non-blocking advisory note keeps this uncertainty honest without breaking completeness.
4. **Infinite recursion on cyclic constant exports (`a.ts` imports `b.ts` imports `a.ts`):** Any 1-hop cross-module constant lookup must keep an explicit `visited` set and strict hop cap (`<= 2` hops).
5. **Non-Express / mock functions named `request` (`FETCH_HELPER_NAMES` fallback):** `fetch-extractor.ts:82` still checks hardcoded `"request"`; ensure resolved wrapper descriptors do not suppress legitimate wrapper failure warnings if the wrapper's base URL expression fails resolution (avoid `Fetch Wrapper 4` partial split where wrapper discovery fails and legacy `"request"` silently emits unprefixed paths).

---

## 12. Acceptance Criteria for Future Fix

1. Synthetic **Fetch Wrapper 1, 2, and 3** (`import.meta.env.X ?? "/api/v1"`, imported `API_BASE_URL` from `./config`, and `.replace(/\/+$/, "")`) all resolve consumer routes to `GET /api/v1/payments/config` and `GET /api/v1/feedback/:id`, retain `role: "consumer-wrapper"` pointing to `client.ts`, match Express `app.use("/api/v1", paymentRouter)` cleanly, and yield **`0 UND100`, `0 UND110`**.
2. A Fetch wrapper with a genuinely unresolvable dynamic base (`getRuntimeBaseUrl()`) **never** emits unprefixed `/payments/config` as `known` with `complete: true`; it emits `DYNAMIC_ROUTE` preserving incomplete/uncertain route status.
3. Synthetic **Fixture B2** (cross-module exported `axios.create({ baseURL: "/api/v1" })`), **Fixture C2** (inline env fallback), **Fixture D** (request-level `baseURL` override), and **Fixture E** (absolute URL ignoring instance `baseURL`) all produce accurate normalized paths.
4. Trailing spread `{ baseURL: "/api/v2", ...opaqueDefaults }` (**Fixture G2**) does not overconfidently emit `/api/v2`.
5. **Fixture K** (`app.use(API_PREFIX, router)` with literal constant) resolves `/api/v1/...`, while **Fixture L** (`process.env.API_PREFIX`) remains `DYNAMIC_ROUTE (affectsCompleteness: true)`.
6. **Phase 4c** (genuinely unprefixed consumer vs `/api/v1` backend) continues to report `UND100` + `UND110` without false matching.
7. Existing full monorepo suite, typecheck, ESLint, and extension build continue to pass with zero regressions.

---

## 13. Confidence Assessment & Unknowns

- **Confidence in Root Cause:** **High (empirically reproduced).** The combination of `"Consumer Wrapper"` provenance (`fetch-extractor.ts:1489`), silent `resolveBaseExpressionPrefix(...) ?? ""` fallback (`route-helper-resolver.ts:808-809`), `0` parser/coverage warnings (`complete: true` / *"Freshly Verified Current Source"*), `segment.length` mismatch rejecting `UND120`/`UND130` (`contract-matcher.ts:274, 451`), and reciprocal `UND100` + `UND110` is 100% consistent across code inspection and `Fetch Wrapper 1–3` empirical test runs.
- **Confidence in Secondary Axios / Express Gaps:** **High.** Every Axios (`B2`, `C2`, `D`, `E`, `G2`, `Extra 1`) and Express (`K`) finding was directly observed in `AnalysisEngine` output.
- **Unknowns (by strict project boundary):** Because live Shabdsanchay source files were intentionally **not** inspected, the exact syntax on `client.ts:155:8` (env fallback vs imported constant vs `.replace()` chain vs intermediate helper variable) cannot be stated directly from Shabdsanchay's file. However, **every plausible centralized wrapper pattern in `client.ts` hits the exact documented bug(s) in `route-helper-resolver.ts`**. Also confirm before implementing whether any production wrapper pattern in the target stack uses chained URL builders (`new URL(path, API_BASE_URL)`).

---

## 14. Files Likely to Require Changes

*(No files modified during this investigation; list for approved implementation phase only.)*

1. `packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts` — Replace silent `?? ""` on `resolveBaseExpressionPrefix` failure; support bounded env fallbacks, `.replace(/\/+$/, "")` / `.trim()`, and 1-hop imported base constants; propagate prefix uncertainty/limitations cleanly.
2. `packages/analyzer-js-ts/src/frontend/fetch-extractor.ts` — Handle wrapper prefix provenance/limitations when wrapper base URL uses env fallback or is dynamic; guard legacy `FETCH_HELPER_NAMES` fallback so failed wrapper base URL resolution is not masked.
3. `packages/analyzer-js-ts/src/frontend/axios-extractor.ts` — Add cross-module exported Axios client discovery, inline env-fallback / `.replace()` support, request-level `{ baseURL }` override, `http(s)://` absolute URL bypass, trailing-spread invalidation, and `api.request` / `axios(config)` handling.
4. `packages/analyzer-js-ts/src/project-index/local-reference-resolver.ts` (or a small shared cross-module constant helper in `project-index/`) — Bounded 1-hop cross-file constant/env-fallback resolution with cycle protection.
5. `packages/analyzer-js-ts/src/backend/express-mount-resolver.ts` — Resolve constant mount prefixes (`Fixture K`) using `LocalReferenceResolver`; separate or carefully audit `combineRoutePaths` prefix-dedup semantics for client HTTP URLs vs Express router mounts.
6. `packages/analyzer-js-ts/src/registry/js-ts-analyzer.ts` — Pass workspace declaration index/cross-module client map cleanly into Axios & Express extractors if workspace-level Axios discovery is added.
7. `tests/core/effective-route-resolution.test.ts` & `tests/integration/real-world-reliability-regression.test.ts` — Add comprehensive regression matrix for Fetch wrappers, cross-module Axios clients, Express constant mounts, spread ordering, and uncertainty preservation.
