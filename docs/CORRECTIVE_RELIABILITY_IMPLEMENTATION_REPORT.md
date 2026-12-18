# UNDRIFT — Corrective Reliability Implementation Report

**Baseline prior to corrections:** `npm run build`, `npm run typecheck`, `npm run lint`, and `npm test` (`61` test files, `1,111` tests) passed, with five verified soundness defects documented in [`docs/POST_IMPLEMENTATION_CORRECTNESS_AUDIT.md`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/docs/POST_IMPLEMENTATION_CORRECTNESS_AUDIT.md).  
**Final post-correction validation:** `npm run build`, `npm run typecheck`, `npm run lint`, and `npm test` (`61` test files, `1,116` tests, zero failures, zero skipped tests) passed, and all five audit probes were re-executed with verified remediation.

---

## 1. Executive Summary

This corrective milestone resolves the five confirmed defects (`BUG-01` through `BUG-05`) identified during the post-implementation adversarial audit, upholding UNDRIFT's core invariant: never fabricate contract certainty from suppressed grammar artifacts, runtime-dependent environment fallbacks, directory-name heuristics, mutable object spreads, or unverified `api` client bindings.

All five fixes were implemented at the causal layer in `@undrift/parser-tree-sitter`, `@undrift/core`, and `@undrift/analyzer-js-ts`, followed by expansion of [`tests/integration/analysis-reliability-false-drift-matrix.test.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/tests/integration/analysis-reliability-false-drift-matrix.test.ts). No external dependencies were added, no existing user changes were discarded, [`docs/POST_IMPLEMENTATION_CORRECTNESS_AUDIT.md`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/docs/POST_IMPLEMENTATION_CORRECTNESS_AUDIT.md) remains unmodified, and the production Shabdsanchay repository was never accessed or modified.

---

## 2. BUG-01 — Suppressed Tree-Sitter Artifacts Inside Valid API Constructs

### Root Cause
`TreeSitterParserAdapter.collectParseIssues()` filtered recognized grammar artifacts (`isJsxAmpersandArtifact`, `isTsAbstractPropertyArtifact`, `isGenericCallTrailingCommaArtifact`) and unsupported-syntax nodes (`isTsAccessorFieldUnsupportedSyntax`, `isTsxNestedGenericUnsupportedSyntax`) when emitting `ParseIssue` warnings, but native `inner.hasError()` and `inner.isMissing()` on Tree-sitter nodes still returned `true`. Enclosing `call_expression` nodes in Fetch, Axios, and Express extractors called `node.containsSyntaxError()` and silently dropped valid endpoints.

### Resolution
- Added `SyntaxErrorTracker` tracking via a `WeakMap<PositionMapper, SyntaxErrorTracker>` (`registerSyntaxErrorTracker`, `getSyntaxNodeTrackingKey`) in [`syntax-node-facade.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/parser-tree-sitter/src/syntax-view/syntax-node-facade.ts).
- Updated [`parser.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/parser-tree-sitter/src/parser.ts) (`collectParseIssues` and `parse`) to register only genuine `isError: true` (`invalid-syntax`) node keys before constructing the root `SyntaxNodeFacade`.
- Updated `SyntaxNodeFacade.containsSyntaxError()` and `isMissingToken()` to consult the registered unsuppressed node keys (`hasTrackedErrorDescendant`), returning `false` when native errors belong solely to suppressed artifacts or classified unsupported-syntax nodes while preserving `true` for genuine syntax errors.
- Preserved `Object.keys(facade)` shape by storing tracker mappings externally via `WeakMap`.

### Verified Outcome
- `fetch("/api/x", { body: JSON.stringify(vi.importActual<typeof import("fs")>("fs",)) })` and `app.post("/api/z", (req: { body: { abstract: string } }, res) => ...)` extract cleanly with `UND920: 0` and `complete: true`.
- Genuine malformed calls still fail `containsSyntaxError()`, drop partial expressions, emit `PARSE_ERROR`/`UND920`, and set `complete: false`.

---

## 3. BUG-02 — Environment Fallback Semantics (`??` vs `||`) & False Drift Prevention

### Root Cause
1. In `resolveBaseUrlExpression()`, `binary_expression` handling checked `isEnvOrRuntimeLookup(left)` without first checking static truthiness/nullishness of `left`, mis-resolving non-empty constants (`FIXED ?? "/api/v1"`) and failing to distinguish `"" ?? "/api/v1"` from `"" || "/api/v1"`.
2. When a runtime lookup fallback (`import.meta.env.X ?? "/api/v1"`, `process.env.X || "/api/v1"`) was used, `fetch-extractor.ts` and `axios-extractor.ts` emitted `DYNAMIC_ROUTE` with `affectsCompleteness: false` while letting `UND100`, `UND110`, `UND120`, `UND130`, and shape drift evaluate against the unverified fallback path.

### Resolution
- Updated `binary_expression` evaluation in [`base-url-resolver.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/project-index/base-url-resolver.ts):
  - Evaluates static nullish (`null`, `undefined`, `void ...`) and non-string falsy (`false`, `0`, `NaN`) operands per JS `??` vs `||` rules.
  - Resolves statically known non-empty string constants cleanly to `leftRes` instead of switching to the right-hand fallback.
  - Preserves empty string `""` for `??` (`"" ?? "/api/v1"` -> `""`) and falls back for `||` (`"" || "/api/v1"` -> `"/api/v1"`).
  - Marks unverified runtime env/dynamic left operands with `strength: "inferred"`, `fallbackUsed: true`, and `envExpression`.
- Added optional `fallbackCandidate?: ObservedValue<RoutePattern>` on `EndpointObservation` in [`observation.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/domain/observation.ts).
- Updated [`fetch-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/fetch-extractor.ts) and [`axios-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-extractor.ts) (`applyEffectiveBaseUrl`) so env-fallback routes emit `DYNAMIC_ROUTE` with `affectsCompleteness: true`, `scope: "consumer"`, `targetDimension: "route"`, `reasonCode: "env-fallback"`, and populate `fallbackCandidate` + `baseUrlState: "inferred"`.
- Added `hasUncertainConsumerRoute()` in [`protocol-rules.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/rules/protocol-rules.ts) and route-uncertainty gating in [`shape-rules.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/rules/shape-rules.ts) so unverified fallback/dynamic/unknown consumer routes suppress false `UND100`, `UND110`, `UND120`, `UND130`, and shape findings on the uncertain endpoint while unrelated statically verified consumers continue reporting genuine drift when `backendComplete` is true.

---

## 4. BUG-03 — Evidence-Based Document Scope Classification

### Root Cause
`inferDocumentScope(uri)` in [`analysis-engine.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/engine/analysis-engine.ts) relied exclusively on URI directory substrings, including ambiguous `/src/api/` and `/services/` mapped unconditionally to `"consumer"`. When an Express route file under `src/api/` or a shared module under `services/` had a parse error, `backendScopeHasFailures` remained `false`, allowing false `UND100` or `UND110` emissions.

### Resolution
Replaced `inferDocumentScope(uri)` with evidence-based `inferDocumentScope(doc)` in [`analysis-engine.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/engine/analysis-engine.ts):
- Checks source-level provider signals (`express` imports/instantiation, `Router()`, `next/server`, `NextApiRequest`/`NextRequest`, exported HTTP method handlers) and consumer signals (`axios` imports/calls, `fetch(`, `react` imports, `.jsx`/`.tsx`/React language IDs).
- Source evidence overrides directory hints; files exhibiting both provider and consumer signals return `"unknown"` (mapping to `"workspace"` scope).
- Directory fallback applies only when source evidence is absent or neutral, with ambiguous `/src/api/` and `/services/` removed so unclassifiable broken files default conservatively to `"workspace"`.

---

## 5. BUG-04 — Axios Object Spread Immutability & Reassignment Safety

### Root Cause
`resolveStaticObjectSpreadNode()` in [`axios-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-extractor.ts) accepted `let`/`var` bindings and mutated `const` objects, and `extractAxiosConfigBaseUrl()` ignored unresolved leading spreads (`{ ...mutableDefaults }`) when `currentBase.state === "none"`.

### Resolution
- Enforced `isConstant === true` (or `const ` declaration in AST fallback mode) and checked `hasIdentifierMutation()` for assignments, compound/update expressions, `Object.assign`, `Reflect.set`, and `Object.defineProperty` on spread targets in [`axios-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-extractor.ts).
- Updated `extractAxiosConfigBaseUrl()` so any unresolvable/mutable `spread_element` sets `currentBase` to `{ state: "dynamic", ... }` even when `currentBase.state === "none"`, while still allowing subsequent explicit `baseURL` keys (`{ ...mutableDefaults, baseURL: "/api/v3" }`) to override cleanly in source order.

---

## 6. BUG-05 — CommonJS Client Resolution & Hardened `api` Identifier Rules

### Root Cause
1. `resolveImportedTargetDeclaration()` in [`base-url-resolver.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/project-index/base-url-resolver.ts) only handled ESM `"named"` and `"default"` imports, ignoring `"require"` imports, CommonJS `module.exports`/`exports.*` assignments, object shorthand exports, `require(...).prop`, and re-exports.
2. `checkAxiosCall()` matched any call on identifier `api`, causing local non-Axios objects (`const api = { get: ... }`) and unresolved imported `api` references to emit false consumer endpoints.

### Resolution
- Added `resolveModuleMemberTarget()` and supporting CommonJS/ESM re-export resolution up to `MAX_RESOLUTION_DEPTH` in [`base-url-resolver.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/project-index/base-url-resolver.ts), supporting `module.exports = expr`, `module.exports = { prop }`, `exports.prop = expr`, `module.exports.prop = expr`, nested `require()` re-exports, ESM `export { ... } from ...`, and mixed ESM/CJS imports.
- Updated `discoverAxiosClients()` and `checkAxiosCall()` in [`axios-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-extractor.ts) to:
  - Resolve `const client = require("./mod").prop` and standard `require()` client imports.
  - Record local or resolved non-Axios bindings in `nonAxiosBindings` so `api.get(...)` on non-HTTP objects produces zero observations.
  - Record unresolved workspace `import` / `require` bindings named `api` as `baseConfig.state = "unknown"` so `applyEffectiveBaseUrl()` preserves `relativePath` + `DYNAMIC_ROUTE` uncertainty without emitting false unprefixed routes, while retaining compatibility for undeclared `api` snippets in standalone single-file analysis.

---

## 7. Modified Files

| File | Summary of Change |
|---|---|
| [`packages/parser-tree-sitter/src/syntax-view/syntax-node-facade.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/parser-tree-sitter/src/syntax-view/syntax-node-facade.ts) | Added `WeakMap`-backed `SyntaxErrorTracker` filtering for `containsSyntaxError()` and `isMissingToken()` |
| [`packages/parser-tree-sitter/src/parser.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/parser-tree-sitter/src/parser.ts) | Registered unsuppressed `invalid-syntax` error node keys per parsed document |
| [`packages/core/src/domain/observation.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/domain/observation.ts) | Added optional `fallbackCandidate` field to `EndpointObservation` |
| [`packages/core/src/engine/analysis-engine.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/engine/analysis-engine.ts) | Replaced directory-only `inferDocumentScope` with evidence-first scope classification |
| [`packages/core/src/rules/protocol-rules.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/rules/protocol-rules.ts) | Suppressed `UND100`/`UND120`/`UND130` on uncertain (`inferred`/`dynamic`/`unknown`) consumer routes |
| [`packages/core/src/rules/shape-rules.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/core/src/rules/shape-rules.ts) | Skipped shape drift rules on consumer matches with unverified/uncertain routes |
| [`packages/analyzer-js-ts/src/project-index/base-url-resolver.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/project-index/base-url-resolver.ts) | Fixed `??`/`||` static evaluation and added CommonJS + re-export resolution |
| [`packages/analyzer-js-ts/src/frontend/fetch-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/fetch-extractor.ts) | Marked env-fallback Fetch wrapper warnings completeness-affecting (`reasonCode: "env-fallback"`) and recorded `fallbackCandidate` |
| [`packages/analyzer-js-ts/src/frontend/axios-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-extractor.ts) | Enforced immutable spread checks (`BUG-04`), CommonJS/member client discovery, and `api` safety (`BUG-05`) |
| [`tests/integration/analysis-reliability-false-drift-matrix.test.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/tests/integration/analysis-reliability-false-drift-matrix.test.ts) | Replaced env-fallback wrapper in Test 38 with verified static base URL, fixed `evaluateShapeRules` call signature at Test 38, and added Section G (`BUG-01` through `BUG-05`) |

---

## 8. Validation Summary

All checks were executed after the final source and test edits:

| Check | Command | Outcome |
|---|---|---|
| Workspace build | `npm run build` | Passed (0 errors; built `@undrift/core`, `@undrift/parser-tree-sitter`, `@undrift/analyzer-js-ts`, and `undrift` VS Code bundle) |
| TypeScript typecheck | `npm run typecheck` | Passed (0 errors across all workspaces) |
| ESLint | `npm run lint` | Passed (0 errors, 0 warnings) |
| Automated test suite | `npm test` (`vitest run`) | Passed (`61` test files, `1,116` tests passed, `0` failed, `0` skipped) |
| Adversarial probe verification | Re-ran `audit-5-and-tree-bugs.mjs`, `audit-artifacts.mjs`, `audit-run.mjs` | All `BUG-01`–`BUG-05` probes verified resolved |

---

## 9. Known Boundaries & Remaining Limitations

- Computed dynamic property mutations inside Axios spread objects (e.g., bracket keys driven by arbitrary runtime variables `obj[dynamicKey] = ...`) cannot be statically enumerated without execution; static member/bracket mutations and `Object.assign`/`Reflect.set` are detected.
- CommonJS resolution covers top-level `module.exports`, `exports.<prop>`, `module.exports.<prop>`, shorthand/keyed object exports, `require(...).prop`, and bounded re-exports; conditional or dynamically computed `exports[expr]` assignments remain conservatively unresolved.
- Single-file extraction without a `ProjectIndex` retains backward-compatible handling for standalone `api.get(...)` snippets; full cross-module `api` verification applies whenever `LocalReferenceResolver`/`AnalysisEngine` analyzes a workspace.

---

## 10. Git & Release State Confirmation

- Work remained strictly inside `UNDRIFT-SourceCode` using synthetic test fixtures only.
- [`docs/POST_IMPLEMENTATION_CORRECTNESS_AUDIT.md`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/docs/POST_IMPLEMENTATION_CORRECTNESS_AUDIT.md) was not modified.
- No Git commits, tags, pushes, or Marketplace workflow edits were performed.
