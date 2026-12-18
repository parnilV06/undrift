# UNDRIFT — Analysis Reliability & False Drift Elimination Implementation Report

**Status:** Implemented and Validated  
**Scope:** Workstreams A through E (Base URL / Prefix Resolution, Parser Reliability & Recovery, Extractor Resilience, Conservative Contract Matching & Drift Prevention, Coverage Lifecycle & Synthetic Regression Verification)

---

## 1. Executive Summary

This milestone eliminates UNDRIFT's primary false-drift failure mode—where unresolved or indirect frontend API prefixes degraded silently into empty prefixes (`""`) and produced false reciprocal `UND100`/`UND110` warnings—while simultaneously improving parser syntax classification, recoverable AST preservation, cross-layer extractor resilience, and conservative drift gating.

Key outcomes verified against isolated synthetic workspaces:
- **Zero silent empty-string base URL fallbacks:** Unresolvable base URLs preserve uncertainty (`path.state: "dynamic"`, `baseUrlState: "dynamic" | "unknown"`) and suppress false `UND100`/`UND110` while keeping independently known `method` and `relativePath` intact.
- **Full prefix accuracy across Fetch wrappers, Axios clients, and Express mounts:** Bounded AST resolution handles literals, local constants, 1-hop imported constants, `.replace(/\/+$/, "")`/`.trim()` sanitizers, environment fallbacks (`import.meta.env.X ?? "/api/v1"`), cross-module Axios exports, request-level `{ baseURL }` overrides, JavaScript spread ordering, absolute URLs, `axios(config)`/`client.request(config)`, and Express constant mounts—while preserving repeated prefix segments honestly.
- **Recoverable parsing & error isolation:** Localized syntax errors no longer discard intact sibling endpoints or cross-file exports in `AnalysisEngine`, while genuinely corrupted call expressions are rejected and incomplete coverage flags protect accepted snapshots.
- **Distinguishing unsupported grammar constructs from invalid source syntax:** Bundled `tree-sitter-wasms@0.1.13` limitations such as TS 4.9 `accessor` class fields emit `issueKind: "unsupported-syntax"` (`UNSUPPORTED_PATTERN` / `UND900`) instead of claiming `"Syntax error:"`.
- **No regressions across the monorepo:** Test suite expanded cleanly from **60 files / 1,093 tests** to **61 files / 1,111 tests passing**, with clean `build`, `typecheck`, and `lint`.

---

## 2. Confirmed Root Causes

1. **Silent Fetch Wrapper Empty Prefix (`route-helper-resolver.ts`):** `resolveBaseExpressionPrefix()` returned `undefined` for environment fallbacks, `.replace()` chains, and imported constants; `discoverFetchWrappers()` coalesced `undefined ?? ""` while keeping `pathSupported = true` and zero warnings, emitting unprefixed `"/payments/config"` as `"known"` under `complete: true`.
2. **Whole-File Drop on Recoverable Parse Errors (`analysis-engine.ts`):** `if (!docParseFailed)` excluded any document with at least one `isError` `ParseIssue` from `parsedDocMap` and `parsedEntries`, erasing all healthy endpoints and exports in the file instead of analyzing recoverable statements while keeping completeness `false`.
3. **Root `ERROR` Node Short-Circuit in AST Traversals:** When Tree-sitter assigned `kind === "ERROR"` to `program` root due to a localized/unclosed construct, skipping `node.kind === "ERROR"` at root level exited before inspecting valid top-level statements; additionally, parser error checks needed clean subtree isolation via `containsSyntaxError()` / `isMissingToken()` without breaking `SyntaxNodeFacade` encapsulation rules.
4. **Extractor Prefix & Config Gaps (`axios-extractor.ts`, `express-mount-resolver.ts`):** File-local-only `discoverAxiosClients`, ignored inline `binary_expression` fallbacks, missing request-level `{ baseURL }`, missing `http(s)://` guard on configured Axios clients, unhandled trailing object spreads, omitted `axios(config)`/`api.request(config)`, duplicate-prefix collapsing in `combineRoutePaths()`, and un-resolved constant identifiers in Express `app.use(API_PREFIX, r)`.
5. **Unmatched Route Swallow Between Stage 3 and `UND130` (`protocol-rules.ts`):** Equal-length unrelated routes classified as Stage 3 `"suspected-route-conflict"` by `ContractMatcher` suppressed `UND100`/`UND110` even when `evaluateSuspectedRouteMismatchRule()` rejected them for failing typo similarity.

---

## 3. Base URL and Route Resolution Changes

### Shared Bounded Base Expression Evaluator
- **File:** `packages/analyzer-js-ts/src/project-index/base-url-resolver.ts` *(New)*
- **Component:** `resolveBaseUrlExpression()`, `joinClientBaseUrl()`, `resolveImportedTargetDeclaration()`, `isEnvOrRuntimeLookup()`, `extractPathnamePrefix()`
- **Previous behavior:** Ad-hoc regex text scanning in `axios-extractor.ts` (`extractPathnameFromExpressionText`) and shallow literal-only checks in `route-helper-resolver.ts` (`resolveBaseExpressionPrefix`).
- **New behavior:** Bounded (`MAX_RESOLUTION_DEPTH = 4`), cycle-guarded AST evaluator supporting literal strings, static templates, authority-interpolated `http(s)://${host}/path` templates, TypeScript wrapper nodes (`as`, `satisfies`, `!`), safe trailing-slash sanitizers (`.replace(/\/+$/, "")`, `.trim()`), `??` / `||` environment fallbacks (`import.meta.env.*`, `process.env.*`, `window.__ENV__.*` -> `"inferred"` provenance with fallback metadata), and same-file or 1-hop imported constants. Unresolvable expressions return `"dynamic"` or `"unknown"`—never `""`.
- **Test:** `tests/integration/analysis-reliability-false-drift-matrix.test.ts` (Section A tests `1-15`).
- **Remaining limitation:** Multi-hop re-export chains deeper than depth 4 or dynamic runtime builders (`getBaseUrl()`, `new URL(...)`) remain `"dynamic"`.

### Fetch Wrapper Base URL & Uncertainty Preservation
- **File:** `packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts`, `packages/analyzer-js-ts/src/frontend/fetch-extractor.ts`
- **Functions:** `discoverFetchWrappers()`, `extractFetchObservations()`
- **Previous behavior:** Failed `resolveBaseExpressionPrefix()` became `""`, local `const target = ...` inside wrapper bodies bypassed wrapper discovery, and `combineRoutePaths` + `!raw.startsWith(wrapper.baseUrlPrefix)` deduplicated prefixes.
- **New behavior:** Unwraps 1-hop local `const` URL variables in wrappers; propagates `baseUrlState` (`"known" | "resolved" | "inferred" | "dynamic" | "unknown"`), preserves `endpoint.relativePath` and `endpoint.method` when base URL is unresolved while setting `endpoint.path` to `dynamic` and emitting `DYNAMIC_ROUTE` (`affectsCompleteness: true, scope: "consumer"`); uses non-deduplicating `joinClientBaseUrl()` preserving repeated segments and bypassing base prefixing for `http(s)://` URLs.
- **Test:** Section A #5, #11; Section C #27-32.

### Axios Configuration & Cross-Module Client Resolution
- **File:** `packages/analyzer-js-ts/src/frontend/axios-extractor.ts`
- **Functions:** `discoverAxiosClients()`, `extractAxiosConfigBaseUrl()`, `checkAxiosCall()`, `applyEffectiveBaseUrl()`, `extractAxiosObservations()`
- **Previous behavior:** Tracked same-file `axios.create` literals/identifiers via regex text fallback; skipped cross-file imports, inline env fallbacks, request-level `{ baseURL }`, `http(s)://` override, spread order after `baseURL`, and `axios(config)`/`client.request(config)`.
- **New behavior:** Resolves exported 1-hop Axios clients across modules; evaluates object literals and spreads in source order (`{ baseURL, ...defaults }` updates from known constant spreads and degrades cleanly on opaque trailing spreads); honors request-level `{ baseURL }`; skips `baseURL` on absolute `http(s)://` URLs; extracts `axios(config)` and `client.request(config)`; uses non-deduplicating `joinClientBaseUrl()`.
- **Test:** Section A #1-4, #6-11; Section C #28.

### Express Mounts & Duplicate Prefix Semantics
- **File:** `packages/analyzer-js-ts/src/backend/express-mount-resolver.ts`, `packages/analyzer-js-ts/src/registry/js-ts-analyzer.ts`
- **Functions:** `combineRoutePaths()`, `discoverExpressMounts()`, `ExpressMountRegistry.build()`
- **Previous behavior:** `combineRoutePaths()` stripped `cleanChild.startsWith(cleanPrefix + "/")` to compensate for `resolveTransitiveMounts()`'s iterative loop; `discoverExpressMounts()` marked `const API_PREFIX = "/api/v1"` dynamic.
- **New behavior:** Replaced iterative prefix mutation in `ExpressMountRegistry.build()` with explicit cycle-guarded parent-pointer DAG expansion (`expandMount`); removed duplicate-prefix stripping from `combineRoutePaths()`; passed `LocalReferenceResolver` into `ExpressMountRegistry.build()` and `discoverExpressMounts()` so static constant mount prefixes resolve cleanly while `process.env.*` mounts stay `dynamic`.
- **Test:** Section A #11-15.

---

## 4. Parser and Grammar Changes

- **Files:** `packages/core/src/ports/parser.ts`, `packages/parser-tree-sitter/src/syntax-view/syntax-node-facade.ts`, `packages/parser-tree-sitter/src/parser.ts`
- **Changes:**
  - Added optional `issueKind?: "invalid-syntax" | "unsupported-syntax" | "grammar-limitation"` to `ParseIssue` and optional `containsSyntaxError?()` / `isMissingToken?()` methods to `SyntaxNode` (`SyntaxNodeFacade` prototype methods preserving concrete encapsulation keys).
  - Empirically audited bundled grammars (`tree-sitter-wasms@^0.1.13`) across 17 JS/TS/TSX constructs without modifying runtime WASM dependencies: abstract classes, interface `abstract` properties, generic call trailing commas, `satisfies`, optional chaining, nullish coalescing, spread, stage-3 decorators, `#private` fields, `static {}` blocks, TSX nested generics (`<Select<Option<string>> value={v} />`), and JSX ampersands all parse with zero issues.
  - Identified TypeScript 4.9 `accessor` auto-accessor class fields as a grammar gap via `isTsAccessorFieldUnsupportedSyntax()` (+ TSX `>>` helper guard), classifying them as `issueKind: "unsupported-syntax"`, `isError: false` (`UNSUPPORTED_PATTERN` / `UND900`) rather than blaming the developer with `"Syntax error:"`.
- **Test:** Section B tests `16-18, 24`.
- **Remaining limitation:** New post-0.1.13 grammar features not yet enumerated by explicit artifact guards fall back conservatively to `PARSE_ERROR` with cautious `UND920` guidance (*"invalid syntax or syntax not supported by the bundled parser"*).

---

## 5. Parser Recovery Implementation

- **File:** `packages/core/src/engine/analysis-engine.ts`
- **Function:** `AnalysisEngine.analyze()`, `inferDocumentScope()`
- **Previous behavior:** When `docParseFailed` (`issue.isError === true`), `parsedDoc` was excluded from `parsedDocMap` and `parsedEntries`, erasing all valid endpoints in that file; `.jsx`/`.tsx`/`.services/` URIs outside `/client/` defaulted to `"unknown"` scope, needlessly failing `backendScanComplete`.
- **New behavior:** Populates `parsedDocMap` and `parsedEntries` for recoverable `parsedDoc` trees while incrementing `filesParsedCount` only on cleanly parsed documents and retaining `hasHardParseError` + scope failure flags; maps `issueKind === "unsupported-syntax"` to `UNSUPPORTED_PATTERN`; isolates `.jsx`, `.tsx`, `/services/`, and `/src/api/` files outside server directories to `"consumer"` scope.
- **Test:** Section B #19-23, #25-26; Section F #47-52.

---

## 6. Frontend and Backend Extraction Changes

- **Files:** `packages/analyzer-js-ts/src/frontend/fetch-extractor.ts`, `packages/analyzer-js-ts/src/frontend/axios-extractor.ts`, `packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts`, `packages/analyzer-js-ts/src/backend/express-extractor.ts`, `packages/analyzer-js-ts/src/backend/express-mount-resolver.ts`, `packages/analyzer-js-ts/src/backend/nextjs-extractor.ts`, `packages/analyzer-js-ts/src/project-index/local-declaration-index.ts`
- **Previous behavior:** Extractors walked into nested `ERROR`/`MISSING` nodes unconditionally and relied on `AnalysisEngine` skipping parse-errored files globally.
- **New behavior:** Traversals inspect intact top-level children even when `program` root carries `ERROR`, prune nested `ERROR`/`isMissingToken()` subtrees so garbage tokens are never interpreted as contracts, and reject `call_expression` / malformed export signatures when `node.containsSyntaxError()` is true (preventing broken declarations like truncated `app.get(..., (req, res) => { res.json({` from fabricating endpoints).
- **Test:** Section B #19-23, #25; Section C & D #27-37.

---

## 7. Matching and False Drift Prevention

- **Files:** `packages/core/src/domain/observation.ts`, `packages/core/src/rules/protocol-rules.ts`
- **Changes:**
  - Extended `EndpointObservation` with optional `relativePath` and `baseUrlState` fields preserving known local route facts separately from unresolved/inferred base prefixes.
  - Updated `evaluateMissingProviderRule()` (`UND100`) to refuse emitting missing-provider warnings when `consumer.endpoint.baseUrlState` is `"dynamic"` or `"unknown"`, and to propagate `consumer.endpoint.path.strength` (e.g., `"inferred"` vs `"direct"`).
  - Updated `evaluateProtocolRules()` so any `suspected-route-conflict` relationship rejected by `evaluateSuspectedRouteMismatchRule()` falls back to `UND100`/`UND110` evaluation rather than silently vanishing.
  - Preserved `ContractMatcher` Stage 1–4 strictness without adding heuristic prefix stripping.
- **Test:** Section E #38-46.

---

## 8. Coverage and Diagnostic Lifecycle

- Verified end-to-end across multi-generation scans (`AnalysisEngine` + `reconcileState()`):
  - Recovered endpoints participate in exact matching during incomplete runs (`gen2`).
  - `complete` stays `false` and `UND920` remains visible at accurate UTF-16 line/character spans across CRLF + multi-byte emoji content (`🚀`).
  - `reconcileState(gen2, acceptedGen1)` returns `coverageSufficient: false` and preserves `currentSnapshot.generation === 1` without overwriting accepted history.
  - Subsequent clean analysis (`gen3`) clears `PARSE_ERROR`/`UND920`, avoids duplicate endpoints, and promotes `currentSnapshot.generation === 3`.
- **Test:** Section F #47-52.

---

## 9. Regression Tests Added

Added **`tests/integration/analysis-reliability-false-drift-matrix.test.ts`** (18 `it` blocks covering Section 8 items 1–52):
- **Section A (1–15):** Axios static/const/imported/env-fallback/dynamic/override/spread-precedence/multi-instance/absolute/slash/duplicate-prefix configs + Fetch wrapper env/dynamic/duplicate-prefix + Express constant/nested/multi/dynamic mounts.
- **Section B (16–26):** Modern TS/TSX grammar matrix, `abstract` properties, generic trailing commas, recovery before/after/around malformed regions, corrupted-call rejection, TS `accessor` unsupported-syntax classification (`UND900` vs `UND920`), and consumer/provider error isolation.
- **Section C & D (27–37):** Fetch, Axios, independent multi-wrapper configs, Express nested/multi-mounts, and Next.js App Router extraction in recoverable files.
- **Section E (38–46):** Matched prefixed contracts, suppressed false `UND100`/`UND110` under unknown base or incomplete scan, preserved `UND100`, `UND110`, `UND120`, `UND130`, `UND300`, and `UND200`.
- **Section F (47–52):** UTF-16 position accuracy, `UND920` visibility & clearing, zero duplicate observations on recovery, and snapshot protection under `reconcileState()`.

---

## 10. Baseline vs Final Validation Results

| Check | Baseline (Before Edits) | Final (After Final Code/Doc Edits) | Command Executed |
|---|---|---|---|
| Workspace Build | Passed (core, parser, analyzer, extension) | **Passed** (core, parser, analyzer, extension + WASM/assets) | `npm run build` |
| TypeScript Typecheck | Passed (0 errors across 4 workspaces) | **Passed** (0 errors across 4 workspaces) | `npm run typecheck` |
| ESLint | Passed (0 errors, 0 warnings) | **Passed** (0 errors, 0 warnings) | `npm run lint` |
| Full Test Suite | 60 files, **1,093 tests passed** | **61 files, 1,111 tests passed** (0 failed, 0 skipped) | `npm test` |

---

## 11. Remaining Limitations

1. **Multi-hop / Runtime Wrapper Chains:** Base-URL and client resolution remains bounded to 1-hop imports and depth `<= 4` chains; barrel re-export chains, class-method API builders, `new URL(...)` constructors, and runtime functions (`getBaseUrl()`) remain conservatively `"dynamic"`.
2. **Express Request Body Extraction:** Express provider extraction inspects `pathParams` and `responses` (`res.json(...)`) natively; automatic Express `req.body` schema inference (e.g., Zod middleware or TS casts) is not part of this milestone (`UND200` remains verified at shape/rule level and typed consumers).
3. **Tree-sitter Severe Delimiter Merging:** If an unclosed `{`/`(` precedes valid statements downstream in the same block, Tree-sitter's LR error recovery may still merge subsequent tokens into an `ERROR` subtree, omitting them safely rather than guessing.
4. **Live Shabdsanchay & Interactive Extension UI:** Per strict project boundaries, the live Shabdsanchay repository and interactive Extension Development Host GUI were not accessed during this milestone.

---

## 12. Files Changed (This Milestone)

| File | Role |
|---|---|
| `packages/core/src/domain/observation.ts` | Added `relativePath` and `baseUrlState` to `EndpointObservation` |
| `packages/core/src/ports/parser.ts` | Added `issueKind` to `ParseIssue` and `containsSyntaxError?`/`isMissingToken?` to `SyntaxNode` |
| `packages/core/src/engine/analysis-engine.ts` | Recoverable AST retention, `unsupported-syntax` warning mapping, scoped JSX/TSX consumer inference |
| `packages/core/src/rules/protocol-rules.ts` | `baseUrlState` `UND100` guard, strength propagation, rejected-`UND130` fallback to `UND100`/`UND110` |
| `packages/parser-tree-sitter/src/syntax-view/syntax-node-facade.ts` | Implemented prototype `containsSyntaxError()` / `isMissingToken()` methods |
| `packages/parser-tree-sitter/src/parser.ts` | Classified TS `accessor` & TSX `>>` artifacts as `unsupported-syntax` (`isError: false`) |
| `packages/analyzer-js-ts/src/project-index/base-url-resolver.ts` | *(New)* Bounded base-URL, env-fallback, sanitizer, 1-hop import, and HTTP URL joiner helper |
| `packages/analyzer-js-ts/src/project-index/local-declaration-index.ts` | Pruned nested `ERROR`/`isMissingToken()` subtrees while walking recoverable roots |
| `packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts` | Removed silent `?? ""` fallback; unwrapped local target `const`; used `resolveBaseUrlExpression` |
| `packages/analyzer-js-ts/src/frontend/fetch-extractor.ts` | Preserved `relativePath`/`baseUrlState` & `DYNAMIC_ROUTE`; non-deduplicating URL join; error pruning |
| `packages/analyzer-js-ts/src/frontend/axios-extractor.ts` | Cross-module clients, spread ordering, request `baseURL`, absolute URLs, `axios(config)`/`.request()`, error pruning |
| `packages/analyzer-js-ts/src/backend/express-mount-resolver.ts` | DAG transitive mount resolution, constant mount resolution, non-dedup `combineRoutePaths()`, error pruning |
| `packages/analyzer-js-ts/src/backend/express-extractor.ts` | Pruned nested error subtrees & `node.containsSyntaxError()` call expressions |
| `packages/analyzer-js-ts/src/backend/nextjs-extractor.ts` | Pruned nested error subtrees & malformed export signatures |
| `packages/analyzer-js-ts/src/registry/js-ts-analyzer.ts` | Passed `resolver` into `ExpressMountRegistry.build()` |
| `tests/integration/analysis-reliability-false-drift-matrix.test.ts` | *(New)* 18 integration test suites covering all 52 matrix requirements |
| `README.md` | Documented updated evidence states, consumer patterns, recovery semantics, drift conditions, and limitations |

*(Pre-existing uncommitted work across `apps/vscode-extension/`, `docs/REAL_WORLD_RELIABILITY_UPDATE.md`, `docs/API_BASE_URL_ROUTE_PREFIX_INVESTIGATION.md`, etc. was preserved untouched.)*

---

## 13. Risks and Follow-up Work

1. **Re-verify against real workspace after approval:** Re-run UNDRIFT interactively on the user's target workspace in Extension Development Host to confirm the `63 UND100` / `75 UND110` counts resolve to genuine status without unprefixed consumer false positives.
2. **Optional future enhancement — Barrel re-exports & `apiFetch` helpers:** Extend depth-bounded barrel re-export tracking (`export * from`) and multi-arg builder wrappers if real-world scans show remaining `DYNAMIC_ROUTE` wrappers.
3. **Optional future enhancement — Express `req.body` schema extraction:** Add Express validation middleware (Zod/Joi) or typed `req.body` inference to enable end-to-end `UND200` on Express backends without manual shape setup.
