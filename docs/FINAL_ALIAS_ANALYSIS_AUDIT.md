# UNDRIFT — Final Adversarial Alias Analysis & False-Certainty Audit

## 1. Objective & Invariant

This audit verified and hardened Axios configuration object alias and mutation tracking in [`axios-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-extractor.ts) and the new bounded scope-aware tracker [`axios-config-alias-tracker.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-config-alias-tracker.ts) under the core invariant:

> **If UNDRIFT cannot establish that a spread-derived configuration object remains unchanged, it must not report its original `baseURL` as known.**

---

## 2. Cases Investigated & Fixed

### A. Destructuring & Container Aliases
- **Root gap found:** Prior `collectLocalAliasGroup()` only matched `const a = b` and `a = b` identifier-to-identifier pairs and could not track object/array destructuring or single-hop container wrappers (`holder.cfg`, `bag[0]`).
- **Fixed:**
  - `const { objCfg: objAlias } = { objCfg }; objAlias.baseURL = "/api/v2"` (and shorthand/pair/assignment-pattern destructuring).
  - `const [arrAlias] = [arrCfg]; arrAlias.baseURL = "/api/v2"` and elided arrays `const [, elidedAlias] = [other, elidedCfg]`.
  - Nested destructuring and intermediate containers (`const holder = { nested: { cfg: nestedCfg } }; const { nested: { cfg: nestedAlias } } = holder`).
  - Direct container member writes (`const bag = { cfg: bagCfg }; bag.cfg.baseURL = "/api/v2"`).
  - Verified shallow copies & primitive extractions (`const { baseURL } = cleanCfg; const shallowCopy = { ...cleanCfg }; shallowCopy.baseURL = "/api/v2"`) do **not** falsely invalidate `cleanCfg`.

### B. Computed, Parenthesized & Indirect Mutation Methods
- **Root gap found:** Prior `hasIdentifierMutation()` matched flat stripped text (`callee.text().replace(/\s+/g, "") === "Object.assign"`), missing bracket notation, parenthesized callees, destructured/aliased built-ins, and dynamic `Object`/`Reflect` calls.
- **Fixed:**
  - `Object["assign"](cfg, ...)`, `(Object.assign)(cfg, ...)`, `(Reflect)["set"](cfg, ...)`, `const { defineProperty } = Object; defineProperty(cfg, ...)`, `const assignRef = Object.assign; assignRef(cfg, ...)`, plus `window.`/`globalThis.` prefixes and TypeScript transparent casts.
  - Dynamic unknown `Object[opName](cfg, ...)` / `Reflect[opName](cfg, ...)` where `cfg` is arg 0 and the property cannot be statically proven safe is marked uncertain (`mutated = true`).
  - Read-only helpers (`Object.freeze(safeCfg)`, `Object.keys(safeCfg)`, `Object.assign({}, safeCfg)`) remain clean (`known`), and explicit later `baseURL: "/api/v3"` overrides after a mutated spread continue to honor source order.

### C. Mutation Through Function Calls
- **Root gap found:** Prior code ignored mutations inside callee functions and lacked argument-to-parameter tracking.
- **Fixed (evidence-based conservative handling):**
  - Locally (and cross-module indexed) resolvable functions/arrows/destructured parameters/multi-hop helpers up to `MAX_CALL_DEPTH = 3`:
    - `function mutate(value) { value.baseURL = "/api/v2"; }` called via `mutate(aliasMut)` marks `cfgMutated` dynamic.
    - `mutateContainer({ cfg: cfgContainerMut })` where parameter destructures `{ cfg }` marks `cfgContainerMut` dynamic.
    - Multi-hop `outerHop(v) -> innerHop(x) -> x.baseURL = "/api/v2"` is detected.
    - Functions using `arguments` (`arguments[0].baseURL = "/api/v2"`) or receiving args after an earlier `...spread` arg are conservatively marked uncertain.
  - **Evidence-based non-false-positive guarantee:** `mutateFirstReadSecond(otherTarget, safeCfg)` mutates parameter 0 (`first`) while only reading parameter 1 (`second.baseURL`); because arg position `1` maps strictly to parameter `second`, `safeCfg` stays `known`.
  - Unresolved or ambiguous callees (`declare function externalConfigure(v: any): void`, ambiguous reassigned `let maybeMutate = ...`, unresolvable method call `externalHelper.configure(cfg)`, constructor `new Foo(cfg)`) receiving a tracked config or container conservatively mark the spread configuration uncertain.

### D. Scope & Binding Identity
- **Root gap found:** Prior code keyed alias sets and mutations by identifier **text** (`Set<string>`) and rejected any variable whose name appeared more than once in `localVars` (`match.length !== 1`), causing both false uncertainty on shadowed names and scope bleed.
- **Fixed:**
  - `buildDocumentScopeIndex()` creates per-block/per-function/per-module lexical scopes keyed deterministically by AST node coordinates (`${kind}:${start}:${end}`), honoring `const`/`let`/parameter block scope and `var` function-scope hoisting, while ignoring overload-only `function_signature` nodes.
  - Mutations to shadowed inner declarations (`function unrelated() { const config = {}; config.baseURL = "/api/v2"; }`) or unrelated parameters (`function unrelatedParam(config) { ... }`) do **not** invalidate outer `config`.
  - Inner aliases genuinely capturing an outer binding (`function nestedCapture() { const alias = capturedCfg; alias.baseURL = "/api/v2"; }`) **do** invalidate the captured outer binding.
  - Same-file `axios.create({ ...outer })` inside clean scopes is no longer poisoned merely because another function declares a shadowed local of the same name.

### E. Imported Configuration & Cross-Module Isolation
- **Fixed:**
  - `resolveStaticObjectSpreadNode()` resolves the exact `spreadTarget` lexical binding first, distinguishes local declarations from imports, checks local alias/destructuring/call mutations in the consuming module, checks the exact defining declaration in the target module via `findBindingForVariableDeclaration()`, and checks other indexed workspace modules **only** when their import or `import * as ns` resolves to that exact `(documentUri, declStart)` target.
  - Same-named exported & mutated `config` in unrelated modules (`unrelated-cfg.ts`) and shadowed inner `config` variables in consuming modules do not poison clean imports from `clean-cfg.ts`.

---

## 3. Evidence for Conservative Behavior & Rule-Level Verification

End-to-end `AnalysisEngine` rule tests in [`axios-alias-adversarial-audit.test.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/tests/analyzer/axios-alias-adversarial-audit.test.ts) verified:
1. **Uncertain aliased consumer + verified missing endpoint:** When `mutCfg` is mutated through destructuring (`const { mutCfg: alias } = { mutCfg }`), `client.get("/users")` produces `path.state === "dynamic"`, `baseUrlState === "dynamic"`, and `DYNAMIC_ROUTE` (`affectsCompleteness: true`). False `UND100`/`UND120` findings are suppressed for `/users`, `UND110` is suppressed only because the consumer scope is incomplete, and the unrelated statically verified `UND100` on `/api/v1/verified-missing` **remains emitted**.
2. **Shadowed-variable control:** When only a shadowed variable `const config = {}` inside `unrelated()` is mutated, consumer and provider scopes remain `complete: true` (zero `DYNAMIC_ROUTE` blockers), `/api/v1/users` matches cleanly, `UND100` fires on `/api/v1/verified-missing`, and `UND110` fires normally on `/api/v1/unused-provider`.

---

## 4. Intentionally Unsupported Cases & Remaining Limitations

1. **No whole-program points-to analysis:** Property/container alias tracking is bounded (`MAX_ALIAS_PASSES = 5`, depth-1 container keys on objects/arrays, depth `4` nested expression resolution, and `MAX_CALL_DEPTH = 3` across resolved function calls). Complex multi-hop dynamic storage such as pushing a config object into a `Map`/`Set`/external mutable collection, storing and reading back after runtime branching in unindexed modules, or dynamically mutating an exported `{ ... }` default export binding defined via `export { config }` when an unrelated identically named inner variable appears *before* top-level `const config` in [`base-url-resolver.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/project-index/base-url-resolver.ts) lines 401/420 (`targetVars.find`) can degrade rather than perform full SSA/dataflow.
2. **Untracked mutation via unindexed third-party side-effects on captured closures:** If a module captures `config` inside an exported function or callback returned to external code that later invokes it indirectly, AST scope analysis sees no direct argument escape unless `config` itself is mutated inside the closure or passed out.
3. **Computed `Object.assign` target via aliased spread array variable (`Object.assign(...args)` where `args` was built dynamically elsewhere):** Spread args resolved to tracked aliases/containers are flagged, whereas completely opaque `[unknownVar]` arrays that never reference a tracked alias remain untrackable without whole-program points-to analysis.
4. **`let` / `var` spread targets & unresolvable imports:** Preserved conservatively as `"dynamic"` whenever spread mutability cannot be disproven.
5. **Fallback without `spreadTargetNode`:** When callers invoke `resolveSpreadBindingInScope` without a syntax reference node, it falls back to file-wide ambiguity rejection if more than one binding shares that name.

---

## 5. Files Changed

- **Added:** [`packages/analyzer-js-ts/src/frontend/axios-config-alias-tracker.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-config-alias-tracker.ts) — Bounded lexical scope indexer, pattern destructuring/container alias tracker, computed/parenthesized built-in classifier, and depth-bounded function-call mutation checker.
- **Modified:** [`packages/analyzer-js-ts/src/frontend/axios-extractor.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/packages/analyzer-js-ts/src/frontend/axios-extractor.ts) — Replaced string-matched `hasIdentifierMutation` / `collectLocalAliasGroup` / `match.length !== 1` checks with `DocumentScopeIndex`-backed `resolveSpreadBindingInScope` and `isConfigBindingMutatedOrUncertain`, and passed `spreadTarget` + `resolvedObj.rootNode` during recursive spread extraction.
- **Added:** [`tests/analyzer/axios-alias-adversarial-audit.test.ts`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/tests/analyzer/axios-alias-adversarial-audit.test.ts) — 8 adversarial test suites covering Categories A–E and end-to-end `UND100`/`UND110`/`UND120` rule isolation.
- **Added:** [`docs/FINAL_ALIAS_ANALYSIS_AUDIT.md`](file:///z:/OLD%20PC%20Files/parnil%20-%20My%20Files/Programming/UNDRIFT/UNDRIFT-SourceCode/docs/FINAL_ALIAS_ANALYSIS_AUDIT.md) (this audit report).

---

## 6. Validation Results

All checks executed after final source and test edits:

| Check | Command | Outcome |
|---|---|---|
| Focused adversarial, Axios & false-drift matrix | `npx vitest run tests/analyzer/axios-alias-adversarial-audit.test.ts tests/analyzer/axios-extractor.test.ts tests/integration/analysis-reliability-false-drift-matrix.test.ts` | **Passed** (`3` files, `57` tests, `0` failed) |
| Full monorepo build | `npm run build` | **Passed** (`@undrift/core`, `@undrift/parser-tree-sitter`, `@undrift/analyzer-js-ts`, and `undrift` VS Code bundle; `0` errors) |
| TypeScript typecheck | `npm run typecheck` | **Passed** (`0` errors across all workspaces) |
| ESLint | `npm run lint` | **Passed** (`0` errors, `0` warnings) |
| Full Vitest suite | `npm test` (`vitest run`) | **Passed** (`62` test files, `1,128` tests passed, `0` failed, `0` skipped) |

---

## 7. Safety & Boundary Confirmations

- **Shabdsanchay / production isolation:** Confirmed — no Shabdsanchay source files, workspaces, databases, or production systems were accessed, executed, or modified; all tests use isolated in-memory synthetic fixtures exclusively.
- **Git & release hygiene:** Confirmed — no `git commit`, `git push`, tag creation, package publish, or Marketplace release was executed.
