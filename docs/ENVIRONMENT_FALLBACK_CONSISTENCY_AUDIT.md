# UNDRIFT — Environment Fallback Consistency Audit

## 1. Executive Summary

This audit resolved contradictory test expectations and downstream extraction/normalization inconsistencies around runtime-dependent environment variable fallbacks (such as `import.meta.env.VITE_API_URL ?? "/api/v1"` and `process.env.API_URL || "/api/v1"`).

Previously, even after marking runtime fallback warnings as completeness-affecting (`BUG-02`), three gaps allowed unresolved runtime fallbacks to be represented or tested as `"known"` routes:
1. [`fetch-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/fetch-extractor.ts) (`importedWrappers`) and [`axios-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-extractor.ts) (`applyEffectiveBaseUrl`) emitted `endpoint.path.state === "known"` (`strength: "inferred"`) alongside `fallbackCandidate`, allowing `matchCandidates()` (`getKnownRoute()`) to pair uncertain consumers against unverified fallback paths.
2. [`template-url-parser.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/template-url-parser.ts) matched literal path segments inside `initText` (e.g., `const ENV_BASE = (import.meta.env.VITE_API_URL ?? "/api/v1").replace(...)`) with a regex fallback and emitted `routeValue: { state: "known" }` with zero warnings for direct template calls such as ``fetch(`${ENV_BASE}/users`)``.
3. [`analysis-engine.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/engine/analysis-engine.ts) (`normalizeObservation`) normalized `endpoint.path` only when `path.state === "known"` and left `endpoint.relativePath` and `endpoint.fallbackCandidate` unnormalized.

As a result, Sections A (`1-4, 6-10`) and C (`27-32`) of [`analysis-reliability-false-drift-matrix.test.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/tests/integration/analysis-reliability-false-drift-matrix.test.ts) still asserted that `envVarApi`, `inlineEnvApi`, and `reqV1("/wrapped")` became `"known"` routes (`/api/v1/env-var`, `/api/v1/inline-env`, `/api/v1/wrapped`), contradicting the Section G uncertainty invariant.

---

## 2. Reconciled Uncertainty Model

For any consumer endpoint whose effective base URL relies on an unresolved runtime environment/dynamic fallback (`import.meta.env.*`, `process.env.*`, `window.__ENV__.*`, or dynamic left operand with fallback literal):

| Field / Output | Guaranteed Representation |
|---|---|
| `endpoint.path` | `{ state: "dynamic", expression, reason, evidence }` — never `"known"` |
| `endpoint.method` | Preserved cleanly (`state: "known"` when statically known) |
| `endpoint.relativePath` | `{ state: "known", value: RoutePattern, ... }` preserved and normalized separately |
| `endpoint.fallbackCandidate` | `{ state: "known", value: RoutePattern, strength: "inferred", evidence }` preserved and normalized separately |
| `endpoint.baseUrlState` | `"inferred"` |
| `warnings` / `limitations` | `DYNAMIC_ROUTE` with `affectsCompleteness: true`, `scope: "consumer"`, `targetDimension: "route"`, `reasonCode: "env-fallback"` |
| `matchCandidates()` (`getKnownRoute`) | Returns `undefined` for `endpoint.path`, preventing false `"exact"`, `"method-conflict"`, or `"suspected-route-conflict"` pairs |
| Rule evaluation | Suppresses `UND100`, `UND110`, `UND120`, `UND130`, and shape drift (`UND200`–`UND330`) on uncertain endpoints while preserving genuine `UND100` for unrelated statically verified consumers |

Note on empty origin placeholders (`(import.meta.env.VITE_API_URL || '').replace(/\/$/, '')` followed by an explicit `/api/...` route inside the template, e.g. `` `${API_BASE_URL}/api/transactions` ``): existing `effective-route-resolution.test.ts` and `static-route-helper-resolution.test.ts` behavior is preserved when the template's fallback is empty (`""`) and the pathname prefix `/api/...` appears explicitly in the template body. Whenever a non-empty fallback path prefix (e.g. `"/api/v1"`) or wrapper/Axios baseURL fallback is involved, full uncertainty is enforced.

---

## 3. Contradictory Expectations Audited & Corrected

### Section A (`1-4, 6-10`) in [`analysis-reliability-false-drift-matrix.test.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/tests/integration/analysis-reliability-false-drift-matrix.test.ts)
- **Previously contradictory assertion:** Expected `envVarApi` (`ENV_BASE = (import.meta.env.VITE_API_URL ?? "/api/v1").replace(/\/+$/, "")`) and `inlineEnvApi` (`import.meta.env.VITE_API_URL ?? "/api/v1"`) to appear in `consumerPaths` (`endpoint.path.state === "known"`) as `"GET /api/v1/env-var"` and `"GET /api/v1/inline-env"`.
- **Why it contradicted the invariant:** Even after passing through `.replace(/\/+$/, "")` and cross-module export (`api-clients.ts` -> `consumer.ts`), `VITE_API_URL` remains unresolved at static analysis time and could be `/api/v2` or an external origin at runtime.
- **Corrected behavior & assertions:** Verifies `consumerPaths` does NOT contain known `GET /api/v1/env-var` or `GET /api/v1/inline-env`, and asserts both observations have `endpoint.path.state === "dynamic"`, `endpoint.method.state === "known"`, `endpoint.relativePath` (`"/env-var"`, `"/inline-env"`), `endpoint.fallbackCandidate` (`"/api/v1/env-var"`, `"/api/v1/inline-env"` with `strength: "inferred"`), `endpoint.baseUrlState === "inferred"`, and completeness-affecting `DYNAMIC_ROUTE` (`reasonCode: "env-fallback"`). Verified static peers (`staticApi`, `constApi`, `importedConstApi`, `spreadBeforeApi`, `spreadAfterApi`, `slashApi`, request override, absolute URL) continue resolving as `"known"`.

### Section C (`27-32`) in [`analysis-reliability-false-drift-matrix.test.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/tests/integration/analysis-reliability-false-drift-matrix.test.ts)
- **Previously contradictory assertion:** Expected `const V1 = import.meta.env.VITE_V1 ?? "/api/v1"; export function reqV1(p: string) { return fetch(\`${V1}${p}\`); }` called as `reqV1("/wrapped")` to produce `"/api/v1/wrapped"` inside `knownPaths` (`endpoint.path.state === "known"`).
- **Why it contradicted the invariant:** Wrapping an unresolved runtime environment fallback inside an exported helper across files (`clients.ts` -> `mixed.ts`) does not verify `VITE_V1`.
- **Corrected behavior & assertions:** Asserts `"/api/v1/wrapped"` is absent from `knownPaths`, verifies `wrappedV1` retains `endpoint.path.state === "dynamic"`, `endpoint.method.state === "known"`, `endpoint.relativePath === "/wrapped"`, `endpoint.fallbackCandidate === "/api/v1/wrapped"`, `endpoint.baseUrlState === "inferred"`, wrapper provenance (`role: "consumer-wrapper"`), and `DYNAMIC_ROUTE` (`affectsCompleteness: true, reasonCode: "env-fallback"`), while static `reqV2("/wrapped")` continues resolving as `"/api/v2/wrapped"`.

### Section G Consistency & Rule Isolation Additions
- Added an explicit 3-form consistency test in Section G verifying that:
  1. Inline env fallbacks (both `axios.create({ baseURL: import.meta.env.VITE_API_URL ?? "/api/v1" })` and direct `fetch(\`${process.env.API_URL || "/api/v1"}/inline-fetch\`)`),
  2. Env fallbacks stored in constants (for both Axios and direct template `fetch`), and
  3. Env fallbacks transformed with `.replace(/\/+$/, "")` and imported across modules into a Fetch wrapper
  all produce identical uncertainty semantics.
- Extended the Section G mixed rule-isolation test to confirm that `envObsIds` never form non-`"unmatched"` relationships in `matchCandidates()`, zero `UND100`/`UND110`/`UND120`/`UND130`/`UND300` findings are emitted for env-dependent consumers, and genuine `UND100` (`GET /api/v1/definitely-missing`) continues firing for unrelated verified consumers when backend coverage is complete.
- Retained all existing Section G JavaScript `??` / `||` static semantics tests (`FIXED ?? "/api/v1"` -> `/api/v2`, `FIXED || "/api/v1"` -> `/api/v2`, `"" ?? "/api/v1"` -> `""`, `"" || "/api/v1"` -> `/api/v1`).

---

## 4. Downstream Pipeline Audit (Section 5 Checks)

| Stage / Module | Finding & Resolution |
|---|---|
| `EndpointObservation` & Cloning/Normalization ([`analysis-engine.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/engine/analysis-engine.ts)) | Added `normalizeObservedRoute()` in `normalizeObservation()` so `relativePath` and `fallbackCandidate` are normalized identically to `path` while preserving `baseUrlState`. |
| Template URL parser ([`template-url-parser.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/template-url-parser.ts)) | Replaced raw initializer regex matching for env fallbacks with `resolveBaseUrlExpression()`, emitting `"dynamic"` route + `relativePath` + `fallbackCandidate` + `baseUrlState: "inferred"` + `DYNAMIC_ROUTE` (`affectsCompleteness: true`) for non-empty env fallback prefixes across both static and parameterized templates, while preserving empty `""` origin placeholders for explicit `/api/...` routes. |
| Fetch extractor ([`fetch-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/fetch-extractor.ts)) | Wrapper `baseUrlState === "inferred"` and `extractPath` template extractions now emit `endpoint.path.state = "dynamic"` and preserve `relativePath`, `fallbackCandidate`, `baseUrlState`, and completeness-affecting warnings. |
| Axios extractor ([`axios-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-extractor.ts)) | `applyEffectiveBaseUrl()` and `axios.request({ url })` propagate `path.state = "dynamic"`, `relativePath`, `fallbackCandidate`, and `baseUrlState: "inferred"` whenever fallback resolution is used. |
| Wrapper & cross-module resolution ([`base-url-resolver.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/project-index/base-url-resolver.ts), [`route-helper-resolver.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts)) | Verified `fallbackUsed`, `strength: "inferred"`, and `envExpression` propagate cleanly across `.replace`/`.trim`, local constants, and cross-module imports. |
| Matcher & rules ([`contract-matcher.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/matching/contract-matcher.ts), [`protocol-rules.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/rules/protocol-rules.ts), [`shape-rules.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/rules/shape-rules.ts)) | With `endpoint.path.state === "dynamic"`, `getKnownRoute()` returns `undefined` so `matchCandidates()` produces no false matches, and protocol/shape rules enforce `hasUncertainConsumerRoute()` / `baseUrlState` guards redundantly. |

---

## 5. Modified Files

- [`packages/core/src/engine/analysis-engine.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/engine/analysis-engine.ts)
- [`packages/analyzer-js-ts/src/frontend/template-url-parser.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/template-url-parser.ts)
- [`packages/analyzer-js-ts/src/frontend/fetch-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/fetch-extractor.ts)
- [`packages/analyzer-js-ts/src/frontend/axios-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-extractor.ts)
- [`tests/integration/analysis-reliability-false-drift-matrix.test.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/tests/integration/analysis-reliability-false-drift-matrix.test.ts)
- [`docs/ENVIRONMENT_FALLBACK_CONSISTENCY_AUDIT.md`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/docs/ENVIRONMENT_FALLBACK_CONSISTENCY_AUDIT.md) (this report)

---

## 6. Validation Results

All checks ran after the final code and test edits:

| Check | Command | Outcome |
|---|---|---|
| Targeted fallback tests | `npx vitest run tests/integration/analysis-reliability-false-drift-matrix.test.ts tests/core/effective-route-resolution.test.ts tests/analyzer/static-route-helper-resolution.test.ts tests/integration/real-world-reliability-regression.test.ts tests/analyzer/fetch-extractor.test.ts tests/analyzer/axios-extractor.test.ts tests/core/protocol-drift-rules.test.ts tests/core/analysis-engine.test.ts` | Passed (`8` files, `190` tests) |
| Full build | `npm run build` | Passed (`0` errors across all workspaces and VS Code bundle) |
| Typecheck | `npm run typecheck` | Passed (`0` errors across all workspaces) |
| Lint | `npm run lint` | Passed (`0` errors, `0` warnings) |
| Full test suite | `npm test` | Passed (`61` files, `1,117` tests, `0` failed, `0` skipped) |
