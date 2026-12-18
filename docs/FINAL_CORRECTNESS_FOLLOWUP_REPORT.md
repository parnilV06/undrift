# UNDRIFT — Final Correctness Follow-up Report

## 1. Executive Summary

This follow-up milestone resolved three remaining correctness concerns identified after the initial corrective reliability pass:
1. Removed the unsupported origin-only assumption on empty runtime environment fallbacks (`process.env.API_URL || ""`, `import.meta.env.VITE_API_URL ?? ""`, and `(import.meta.env.VITE_API_URL || "").replace(/\/$/, "")`) across template URL extraction and helper-callsite resolution.
2. Verified end-to-end `registerSyntaxErrorTracker()` registration in [`TreeSitterParserAdapter.parse()`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/parser-tree-sitter/src/parser.ts) with real Tree-sitter WASM grammars and [`SyntaxNodeFacade`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/parser-tree-sitter/src/syntax-view/syntax-node-facade.ts) across documents, parse generations, suppressed artifacts, and genuine `ERROR`/`MISSING` nodes.
3. Implemented bounded alias-aware mutation detection in [`axios-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-extractor.ts) so spreading a config object whose properties are mutated through local or imported aliases marks the derived Axios `baseURL` dynamic rather than trusting the unmutated literal.

---

## 2. Root Causes

### Item 1 — Empty Environment Fallback Origin-Only Assumption
In [`template-url-parser.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/template-url-parser.ts):
- `extractTemplateRoute()` previously skipped `envFallbackInfo` whenever `directBaseRes.fallbackUsed` had an empty prefix/raw value (`|| ""` or `?? ""`), assuming the runtime variable contributed only an origin (no pathname prefix).
- When `extractFetchObservations()` ran without a cross-module `resolver` (`resolver === undefined`), `resolveBaseUrlExpression(exprNode, documentUri, undefined)` did not resolve local `const` initializers from `rootNode`, causing template base interpolations like ``fetch(`${API_BASE}/api/transactions`)`` to strip `${API_BASE}` silently and emit `routeValue: { state: "known" }`.
- Helper-resolved template callsites (`resolveRouteHelperCallsites` returning `status: "resolved"`) and unfallback-guarded `dynamic` base interpolations did not attach `envFallbackInfo` / `dynamicBaseInfo` uncertainty metadata onto [`ResolvedHelperRoute`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts).

### Item 2 — End-to-End Parser Tracker Verification
Code inspection confirmed the call path is already wired:
- `TreeSitterParserAdapter.parse()` ([`parser.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/parser-tree-sitter/src/parser.ts)) allocates a dedicated `mapper = new PositionMapper(document.text, document.uri)` per parse, collects `unsuppressedNodeKeys` via `getSyntaxNodeTrackingKey(node)` inside `collectParseIssues()`, calls `registerSyntaxErrorTracker(mapper, { unsuppressedNodeKeys })`, and passes that exact `mapper` to `new SyntaxNodeFacade(tree.rootNode, mapper)` and all child/parent facades.
- `WeakMap<PositionMapper, SyntaxErrorTracker>` isolates tracker state per document and per parse generation.
- Previously, no test in [`parser-adapter.test.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/parser-tree-sitter/test/parser-adapter.test.ts) exercised this full real-adapter + facade path end to end.

### Item 3 — Axios Object Spread Mutation Through Aliases
`hasIdentifierMutation(rootNode, identName)` in [`axios-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-extractor.ts) only checked direct mutations on `identName` and did not inspect imported config mutations inside the consuming document or mutations performed via local aliases (`const alias = config; alias.baseURL = "/api/v2"`).

---

## 3. Behavior Before vs. After

| Scenario | Behavior Before | Behavior After |
|---|---|---|
| `const API_BASE = process.env.API_URL \|\| ""; fetch(\`${API_BASE}/api/transactions\`)` (with or without `resolver`) | Emitted `endpoint.path.state: "known"` (`"/api/transactions"`) and zero warnings when unresolved/standalone | Emits `endpoint.path.state: "dynamic"`, preserves `relativePath: "/api/transactions"`, `fallbackCandidate: "/api/transactions"`, `baseUrlState: "inferred"`, and `DYNAMIC_ROUTE` (`affectsCompleteness: true, reasonCode: "env-fallback"`); suppresses `UND100`/`UND110` on that uncertain endpoint while keeping unrelated verified `UND100` active |
| `API_BASE_URL = (import.meta.env.VITE_API_URL \|\| '').replace(...)` in local route helper callsites (`requestUser('register')`) | Emitted `endpoint.path.state: "known"` (`"/api/users/register"`) | Preserves resolved helper path in `relativePath` & `fallbackCandidate`, marks `endpoint.path.state: "dynamic"`, `baseUrlState: "inferred"`, and emits `DYNAMIC_ROUTE` (`affectsCompleteness: true, reasonCode: "env-fallback"`) |
| `const alias = config; alias.baseURL = "/api/v2"; axios.create({ ...config })` | Trusted `{ baseURL: "/api/v1" }` and emitted `GET /api/v1/users` as `"known"` | Bounded alias expansion (`collectLocalAliasGroup`) detects direct/bracket/compound/`Object.assign`/`Reflect.set`/`Object.defineProperty` mutations via aliases; marks spread-derived `baseConfig` `"dynamic"`, preserving `relativePath: "/users"` |
| `{ ...mutatedConfig, baseURL: "/api/v3" }` | Already overridden by source order | Preserved: later explicit `baseURL` literal resolves `"GET /api/v3/overridden"` (`"known"`) |
| Unmodified immutable config copied via `Object.assign({}, immutCfg)` | Resolved as static `"/api/v1"` | Preserved: `immutCfg` is only the read source (second arg), not mutated, so `immutClient.get("/immut")` resolves `"GET /api/v1/immut"` |

---

## 4. Files Changed

- [`packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts): Added optional `relativePath`, `fallbackCandidate`, `baseUrlState`, and `warning` on `ResolvedHelperRoute`.
- [`packages/analyzer-js-ts/src/frontend/template-url-parser.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/template-url-parser.ts): Added AST local `const` initializer lookup for standalone mode (`findConstInitializerInAst`), removed the empty-fallback exemption, preserved uncertainty on helper-resolved env/dynamic routes, and treated unresolved non-origin runtime bases conservatively.
- [`packages/analyzer-js-ts/src/frontend/fetch-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/fetch-extractor.ts): Propagated helper route `relativePath`, `fallbackCandidate`, `baseUrlState`, and warnings in both `"resolved"` and `"mixed"` helper resolution branches.
- [`packages/analyzer-js-ts/src/frontend/axios-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-extractor.ts): Propagated helper route uncertainty metadata, added bounded `collectLocalAliasGroup()`, extended `hasIdentifierMutation()` for aliases, `delete`, and `Object.defineProperties`, and checked mutations on imported bindings in both source and consuming modules.
- [`packages/parser-tree-sitter/test/parser-adapter.test.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/parser-tree-sitter/test/parser-adapter.test.ts): Added Section 13 end-to-end `SyntaxErrorTracker` + `SyntaxNodeFacade` test across real Tree-sitter parses.
- [`tests/core/effective-route-resolution.test.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/tests/core/effective-route-resolution.test.ts): Updated Expense Tracker empty-fallback template test to assert dynamic effective route + preserved `relativePath` + `fallbackCandidate` + completeness-affecting warning.
- [`tests/analyzer/static-route-helper-resolution.test.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/tests/analyzer/static-route-helper-resolution.test.ts): Updated Test A to verify helper-resolved relative routes with empty env-fallback uncertainty instead of fabricated `"known"` effective routes.
- [`tests/integration/analysis-reliability-false-drift-matrix.test.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/tests/integration/analysis-reliability-false-drift-matrix.test.ts): Added Section H covering all 6 Item 1 empty/runtime/static fallback cases and all 8 Item 3 aliased mutation, immutable object, and override cases.
- [`docs/FINAL_CORRECTNESS_FOLLOWUP_REPORT.md`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/docs/FINAL_CORRECTNESS_FOLLOWUP_REPORT.md) (this report).

---

## 5. Regression Cases Added & Verified

- **Item 1 (`analysis-reliability-false-drift-matrix.test.ts` Section H, `effective-route-resolution.test.ts`, `static-route-helper-resolution.test.ts`):**
  1. `process.env.API_URL || ""` with `/api/transactions` -> `"dynamic"` effective route, `relativePath: "/api/transactions"`, `fallbackCandidate: "/api/transactions"`, `baseUrlState: "inferred"`.
  2. `import.meta.env.VITE_API_URL ?? ""` with `/api/transactions` -> `"dynamic"` effective route, `relativePath: "/api/transactions"`, `fallbackCandidate: "/api/transactions"`, `baseUrlState: "inferred"`.
  3. `process.env.API_URL || "/api/v2"` with `/items` -> `relativePath: "/items"`, `fallbackCandidate: "/api/v2/items"`.
  4. `import.meta.env.VITE_API_URL ?? "https://api.example.com/api/v2"` with `/items` -> `relativePath: "/items"`, `fallbackCandidate: "/api/v2/items"`.
  5. Static literal `https://static.example.com/api/v1` + `/verified` -> remains `"known"` (`/api/v1/verified`).
  6. Explicit `/api/v1/explicit-missing` without runtime base -> remains `"known"` and still emits `UND100` while `UND110` stays suppressed under incomplete consumer coverage.
- **Item 2 (`parser-adapter.test.ts` Section 13):**
  - Real `TreeSitterParserAdapter` parse verifying suppressed trailing generic comma and `abstract` property inside clean `fetch(...)` calls report `containsSyntaxError() === false`, genuine `ERROR` and `MISSING ')'` report `containsSyntaxError() === true` / `isMissingToken() === true`, clean sibling calls remain clean, and tracker state isolates cleanly across two documents and parse generations.
- **Item 3 (`analysis-reliability-false-drift-matrix.test.ts` Section H):**
  - Covers direct alias mutation (`const alias = config; alias.baseURL = "/api/v2"`), chained aliases (`a1 = rootCfg; a2 = a1; a2["baseURL"] = ...`), compound assignment (`+=`), `Object.assign`, `Reflect.set`, `Object.defineProperty`, unmodified immutable object with `Object.assign({}, immutCfg)`, and explicit later `baseURL: "/api/v3"` override after mutated spread.

---

## 6. Validation Results

Executed after all final code, test, and configuration edits:

| Check | Command | Outcome |
|---|---|---|
| Targeted regression tests | `npx vitest run packages/parser-tree-sitter/test/parser-adapter.test.ts tests/core/effective-route-resolution.test.ts tests/analyzer/static-route-helper-resolution.test.ts tests/integration/analysis-reliability-false-drift-matrix.test.ts` | Passed (`4` files, `84` tests, `0` failed) |
| Full build | `npm run build` | Passed (`0` errors across `@undrift/core`, `@undrift/parser-tree-sitter`, `@undrift/analyzer-js-ts`, and `undrift` VS Code bundle) |
| Typecheck | `npm run typecheck` | Passed (`0` errors across all workspaces) |
| Lint | `npm run lint` | Passed (`0` errors, `0` warnings) |
| Full test suite | `npm test` (`vitest run`) | Passed (`61` test files, `1,120` tests passed, `0` failed, `0` skipped) |

---

## 7. Remaining Limitations & Unresolved Uncertainty

- **Bounded alias scope:** `collectLocalAliasGroup()` tracks identifier-to-identifier aliases up to depth `4` within a document AST. Unbounded whole-program pointer aliasing—such as storing a config reference in an array/map slot (`list.push(config)`), mutating via a nested function parameter in a separate callback (`mutateCfg(config)` where `mutateCfg` mutates its argument), or indirect mutation through an unindexed third file—cannot be established by bounded AST analysis and remains outside static soundness guarantees without inter-procedural points-to analysis.
- **Computed property mutations:** Mutations using computed runtime keys (`alias[dynamicKey] = "/api/v2"`) where the object root `alias` is in the alias set ARE caught conservatively because `getRootIdentifierOfMember(left)` extracts the root object identifier regardless of the bracket property expression.
- **Uncalled module-scope helpers (`no-callsites`):** When an unexported helper function forwarding a path parameter has zero discoverable callsites in its file, `template-url-parser.ts` still marks the effective route `"dynamic"` without guessing any contract while keeping the missing-callsite notice advisory (`affectsCompleteness: false`) consistent with existing coverage design unless a separate non-helper route issue applies.
- **Runtime environment values:** Any `import.meta.env.*`, `process.env.*`, or `window.__ENV__.*` lookup—even with empty string fallback `""`—remains unresolved unless statically proven by an authoritative configuration source.
