# UNDRIFT V1 — Real-World Reliability Update Specification

**Status:** Implemented and Verified (Pending interactive Extension Development Host GUI pass & Release Tasks)  
**Target Scope:** UNDRIFT V1 Reliability & Coverage Hardening  
**Source of Truth:** This document consolidates all findings, root causes, proposed fixes, implementation sequencing, examples, and acceptance criteria derived from the read-only real-world validation against the production Shabdsanchay TypeScript/Express 5/React codebase.

---

## 1. Overview

Real-world validation of UNDRIFT V1 (`1.0.0`) against a live, production-grade full-stack TypeScript monorepo (**Shabdsanchay** — React + Vite + TypeScript frontend, Express 5 + TypeScript backend, shared package, Prisma/PostgreSQL) showed that the project's TypeScript typecheck passed with zero errors for the files included by its TypeScript configurations, yet UNDRIFT surfaced false parser errors and missed almost all production API contracts.

### Objective

This update improves **analysis reliability, parser compatibility, and real-world API contract coverage** within the existing UNDRIFT V1 architecture. It is a targeted reliability update — **not** an architectural rewrite, new framework expansion, or post-V1 AI layer.

Specifically, it resolves six verified issues:

- **P0 (`REL-P0-EXPRESS-001`):** Custom-named Express routers are ignored, producing zero provider observations.
- **P1 (`REL-P1-PARSER-001`):** Bundled `tree-sitter-wasms@0.1.13` rejects valid TypeScript syntax (`abstract` property names and generic call trailing commas).
- **P1 (`REL-P1-UND920-001`):** `UND920` diagnostics unconditionally tell developers to "fix syntax errors" even when the parser grammar itself is at fault.
- **P2 (`REL-P2-FETCH-001`):** Centralized frontend `fetch` wrapper functions (e.g. `apiRequest<T>(path, options)`) are not resolved at callsites.
- **P3 (`REL-P3-TEST-SCOPE-001`):** Default workspace discovery includes backend integration test suites, flooding consumer observations and warnings.
- **P3 (`REL-P3-SPAN-001`):** Tree-sitter `ERROR` spans bleed backward onto the preceding line's semicolon.

---

## 2. Validation Summary

Validated stack: **React + Vite + TypeScript frontend**, **Express 5 + TypeScript backend**, **TypeScript monorepo**.

| Metric | Result |
| --- | ---: |
| Source files discovered | 239 |
| Files parsed cleanly | 231 |
| Files with parser errors | 8 |
| Parser error nodes | 12 |
| `UND920` findings | 10 |
| Consumer observations | 209 |
| Provider observations | 0 |
| `DYNAMIC_ROUTE` warnings | 28 |
| `PARTIAL_SHAPE` warnings | 5 |
| Analysis duration | 1,236 ms |
| Independent TypeScript typecheck | Passed, 0 errors |

**Key conclusion:** The validated application's independent `tsc --noEmit` check passed with zero errors across the `shared`, `server`, and `client` workspaces, providing independent evidence for the files included by the relevant TypeScript configurations (it does not prove that every single file discovered by UNDRIFT was typechecked). Across the scanned workspace, UNDRIFT reported 12 parser error nodes across 8 files, all associated with constructs identified during investigation as valid TypeScript syntax.

Additionally, **207 of 209 consumer observations** (`99.0%`) and **27 of 28 `DYNAMIC_ROUTE` warnings** (`96.4%`) originated in backend Vitest integration tests (`**/tests/**`) rather than production frontend source files.

---

## 3. Findings and Problems to Fix

### Summary Table

| ID | Priority | Component | Summary |
| --- | :---: | --- | --- |
| `REL-P0-EXPRESS-001` | **P0** | Express extractor | Hardcoded receiver names (`app`, `router`, `server`) miss custom routers (`authRouter`, `publicationRouter`, etc.) |
| `REL-P1-PARSER-001` | **P1** | Tree-sitter parser | `tree-sitter-wasms@0.1.13` rejects valid `abstract` property names and generic trailing commas |
| `REL-P1-UND920-001` | **P1** | Limitation explainer | `UND920` unconditionally blames user source syntax instead of noting possible parser limitations |
| `REL-P2-FETCH-001` | **P2** | Fetch extractor | Cross-module `fetch` wrapper callsites (`apiRequest<T>(path, options)`) are not followed |
| `REL-P3-TEST-SCOPE-001` | **P3** | Workspace discovery | Test suites dominate consumer observations and `DYNAMIC_ROUTE` warnings |
| `REL-P3-SPAN-001` | **P3** | Parser issue collection | `ERROR` node spans include the preceding line's semicolon trivia |

---

### P0 — `REL-P0-EXPRESS-001`: Express Custom Router Recognition

- **Current behavior:** UNDRIFT extracted **0** backend provider observations from a production Express 5 backend with 12 route modules.
- **Root cause:** There is an asymmetry between the mount resolver and the route extractor:
  - `packages/analyzer-js-ts/src/backend/express-mount-resolver.ts` accepts custom router receivers (`app`, `router`, `server`, or names containing `router`/`app`).
  - `packages/analyzer-js-ts/src/backend/express-extractor.ts` hardcodes only the literal identifiers `app`, `router`, and `server` (in both `findRouteCall` and `checkExpressRouteCall`).
- **Why it matters:** Real-world TypeScript/Express codebases conventionally name routers per domain (`authRouter`, `publicationRouter`, `userRouter`). Missing these silently disables all contract matching and drift detection on the backend.
- **Proposed fix:**
  - Use **declaration-based recognition** inside each file (leveraging local declaration tracking) to identify and distinguish Express binding types by their actual factory origin:
    - **Express application** binding: initialized via `express()` (default or namespace import from `"express"`).
    - **Express router** binding: initialized via `Router()` (named import from `"express"`) or `express.Router()` (member call on imported Express module).
  - Track applications and routers as distinct declaration/binding types rather than treating all receivers identically by name.
  - Support direct application route registrations, custom-named routers, nested router mounting, and chained `.route(path).<method>(...)` calls on recognized bindings.
  - Resolve nested router mounts so `apiRouter.use("/auth", authRouter)` combined with `app.use("/api/v1", apiRouter)` yields the full route `POST /api/v1/auth/login`.
  - **Safe legacy fallback (`app`, `router`, `server`):**
    - Variable names alone are **not** sufficient evidence that an object is an Express application or router.
    - Prefer declaration-based recognition whenever a binding is available.
    - A known non-Express declaration (e.g. a plain object, class instance, or Next.js `useRouter()` return value) must **never** be overridden merely because its variable is named `app`, `router`, or `server`.
    - Keep any legacy fallback for undeclared `app`, `router`, or `server` explicitly bounded so arbitrary objects are not misclassified as Express providers.
  - **Do not** accept arbitrary objects merely because their variable name contains `"router"`.
- **Relevant files:**
  - `packages/analyzer-js-ts/src/backend/express-extractor.ts`
  - `packages/analyzer-js-ts/src/backend/express-mount-resolver.ts`
  - `packages/analyzer-js-ts/src/project-index/local-declaration-index.ts` (for binding lookups if reused)

---

### P1 — `REL-P1-PARSER-001`: TypeScript Grammar Compatibility

- **Current behavior:** 12 `PARSE_ERROR` warnings (10 `UND920` findings) were reported across 8 valid TypeScript files:
  - **11 occurrences (7 files):** Contextual keyword **`abstract`** used as a property name inside `interface` declarations and inline object type literals:
    ```ts
    interface Publication {
      title: string;
      abstract: string | null;
    }

    interface CreatePublicationPayload {
      abstract?: string;
    }
    ```
  - **1 occurrence (1 file):** Valid trailing comma in a call expression with explicit generic type arguments:
    ```ts
    vi.importActual<typeof import("fs")>("fs",);
    ```
- **Root cause:** The bundled `tree-sitter-typescript.wasm` artifact shipped by `tree-sitter-wasms@^0.1.13` misparses these valid modern TypeScript constructs.
- **Why it matters:** False parse errors mark healthy production files as incomplete, decrement `filesParsed`, clutter the Problems panel, and erode developer trust in UNDRIFT. Note that `abstract` is an extremely common field name in academic, publishing, CMS, and document-management domains, and Prettier routinely emits trailing commas in generic calls.
- **Proposed fix:**
  1. Evaluate upgrading `tree-sitter-wasms` or sourcing an updated `tree-sitter-typescript.wasm` (and matching `tree-sitter-tsx.wasm`) artifact.
  2. Verify WASM ABI compatibility with `web-tree-sitter@^0.20.8` (or evaluate a synchronized minor/major bump only if necessary and safe).
  3. Verify `apps/vscode-extension/esbuild.config.mjs` WASM copying and packaged VSIX runtime loading.
  4. Only if a grammar upgrade is not viable, consider a narrowly scoped artifact filter following the existing pattern of `isJsxAmpersandArtifact` in `packages/parser-tree-sitter/src/parser.ts`.
  5. **Never** broadly suppress genuine parser errors or swallow malformed syntax.
- **Relevant files:**
  - `packages/parser-tree-sitter/package.json`
  - `packages/parser-tree-sitter/src/parser.ts`
  - `packages/parser-tree-sitter/src/grammar-registry/grammar-registry.ts`
  - `apps/vscode-extension/esbuild.config.mjs`

---

### P1 — `REL-P1-UND920-001`: Misleading Parser Diagnostic Guidance

- **Current behavior:** For `PARSE_ERROR`-backed `UND920` findings, `packages/core/src/explaining/finding-explainer.ts` emits:
  - Headline: `"Incomplete parse or analysis scope limits coverage"`
  - Suggested next step: `"Fix any syntax errors in the affected file."`
- **Root cause:** The explainer assumes every `PARSE_ERROR` originates from invalid user source code rather than a possible parser grammar limitation.
- **Why it matters:** Telling developers to fix syntax errors in code that compiles cleanly under `tsc --noEmit` is misleading and wastes debugging time.
- **Proposed fix:**
  - Update the `UND920` `PARSE_ERROR` explanation and suggested next steps to use cautious, accurate wording:
    > "UNDRIFT could not fully parse this file. The issue may be caused by invalid syntax or syntax not supported by the bundled parser. Verify the file using your project's language tooling. Analysis coverage for this file may be incomplete."
  - Preserve the existing `UND920` rule ID, severity (`warning`), category (`analysis-limit`), and finding structure for diagnostic compatibility.
  - Keep `INCOMPLETE_SCOPE` wording distinct from `PARSE_ERROR` wording where appropriate.
- **Relevant files:**
  - `packages/core/src/explaining/finding-explainer.ts`
  - `packages/core/src/rules/limitation-rules.ts`

---

### P2 — `REL-P2-FETCH-001`: Centralized Fetch Wrapper Extraction

- **Current behavior:** Only 2 consumer observations were extracted from the frontend `src/` directory (1 generic `fetch(\`${API_BASE_URL}${path}\`, ...)` inside `client.ts` and 1 presigned PUT `fetch(uploadUrl, ...)`). All 12 API service modules calling the centralized `apiRequest<T>(path, options)` wrapper produced zero endpoint observations.
- **Root cause:** `packages/analyzer-js-ts/src/frontend/fetch-extractor.ts` only recognizes direct `fetch(...)` / `window.fetch(...)` / `globalThis.fetch(...)` calls and a limited `FETCH_HELPER_NAMES` set (`"request"`), without general bounded resolution of exported cross-module `fetch` wrapper functions.
- **Why it matters:** Production React/TypeScript apps almost universally centralize `fetch` behind a single helper (`apiRequest`, `httpClient`, `apiFetch`) to handle auth headers, token refresh, and error parsing.
- **Proposed fix:**
  - Implement a **bounded, deterministic one-hop wrapper resolution** mechanism, reusing existing helpers in `packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts` and `packages/analyzer-js-ts/src/shapes/shape-extractor.ts` (`analyzeWrapperCallsites`) wherever applicable:
    1. Identify exported functions whose body invokes `fetch(...)` with a path parameter (directly or via template literal prefix such as `` `${API_BASE_URL}${path}` ``) and forwards an options parameter (`{ ...options }` / `init`).
    2. Resolve direct **one-hop** callsites of that wrapper across imported modules.
    3. Recover statically available:
       - HTTP method (defaulting to `GET` only when standard `fetch` semantics clearly apply and options do not override dynamically).
       - Request path (preserving base-path/template evidence).
       - Request body shape (e.g. `JSON.stringify(payload)` where `payload` is statically resolvable).
       - Callsite source location as the primary observation location.
       - Provenance/evidence linking the wrapper definition and the callsite invocation.
    4. **Respect source-order object-spread semantics for `RequestInit` properties** (`method`, `body`, and other relevant request options):
       - In `{ method: "POST", ...options }`, the later spread may override `method`. Do **not** confidently infer `POST` when the final effective value is unknown.
       - In `{ ...options, method: "POST" }`, the later literal overrides the earlier spread, so `POST` can be inferred when no subsequent dynamic override follows.
       - Apply the same conservative source-order reasoning to `body` and other relevant `RequestInit` properties; infer a property only when its final effective value is statically supported.
  - **Constraints:**
    - Do **not** execute arbitrary JavaScript or build unrestricted interprocedural/dataflow analysis.
    - Keep unknown or partially known values explicitly unknown/partial rather than guessing.
    - Do **not** emit duplicate consumer observations for both the generic wrapper's internal `fetch()` and its resolved callsites.
- **Relevant files:**
  - `packages/analyzer-js-ts/src/frontend/fetch-extractor.ts`
  - `packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts`
  - `packages/analyzer-js-ts/src/shapes/shape-extractor.ts`

---

### P3 — `REL-P3-TEST-SCOPE-001`: Test-File Discovery and Scope

- **Current behavior:** 207 of 209 consumer observations (`99.0%`), 27 of 28 `DYNAMIC_ROUTE` warnings (`96.4%`), and 4 of 5 `PARTIAL_SHAPE` warnings (`80.0%`) originated in backend test files (`server/tests/**/*.test.ts`).
- **Root cause:** `DEFAULT_EXCLUDE_GLOBS` in `apps/vscode-extension/src/workspace/source-snapshot-provider.ts` excludes build/generated directories (`node_modules`, `dist`, `build`, `coverage`, etc.) but has no production-vs-test scoping policy.
- **Why it matters:** Test suites routinely invoke `fetch(\`${baseUrl}/api/v1/.../${id}\`)` with dynamic runtime URLs and mock payloads, overwhelming production API findings and coverage metrics.
- **Proposed fix (deterministic default policy):**
  - **Default:** Production contract analysis **excludes** recognized test files by default.
  - **Opt-in setting:** Expose `undrift.analysis.includeTests` (boolean, default `false`) to explicitly include test files when desired.
  - **Distinguishable when enabled:** When `undrift.analysis.includeTests` is `true`, test observations must remain distinguishable from production observations in analysis results and diagnostics wherever applicable.
  - **Live reconfiguration:** Changing `undrift.analysis.includeTests` must trigger a clean workspace re-analysis.
  - **Pattern coverage:** Detect common test patterns across supported JS/TS extensions (`.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.tsx`) without hardcoding project-specific paths or accidentally excluding ordinary production files:
    - `**/tests/**`
    - `**/__tests__/**`
    - `**/*.test.{js,mjs,cjs,jsx,ts,tsx}`
    - `**/*.spec.{js,mjs,cjs,jsx,ts,tsx}`
- **Relevant files:**
  - `apps/vscode-extension/src/workspace/source-snapshot-provider.ts`
  - `apps/vscode-extension/package.json` (`undrift.analysis.includeTests` configuration contribution)
  - `apps/vscode-extension/src/activation/` (configuration change listener)

---

### P3 — `REL-P3-SPAN-001`: Parser Error Span Attribution

- **Current behavior:** In 6 of the 11 `abstract` parse errors, Tree-sitter's `ERROR` node began at the trailing `;` of the **previous** line (e.g. `;\n  abstract: string | null`), producing highlights starting on line `N-1` instead of line `N`.
- **Root cause:** `collectParseIssues` in `packages/parser-tree-sitter/src/parser.ts` converts raw `ERROR` node byte offsets directly via `mapper.toSourceSpanForNode(node, uri)` without skipping leading trivia/preceding statement terminators when Tree-sitter bundles them into the error recovery span.
- **Why it matters:** Highlighting the previous unrelated property line confuses developers investigating a reported parse issue.
- **Proposed fix:**
  - Improve reported `ERROR` span attribution when an `ERROR` node starts with leading punctuation/whitespace trivia (such as `;` followed by a newline and indentation) before the offending token.
  - **Do not** blindly trim semicolons from all parser errors — preserve exact offsets when `;` itself is genuinely part of the syntax error, and keep byte offsets and VS Code UTF-16 `line`/`character` positions strictly consistent through `PositionMapper`.
- **Relevant files:**
  - `packages/parser-tree-sitter/src/parser.ts`
  - `packages/parser-tree-sitter/src/position-mapping.ts`

---

## 4. Known Conservative Limitations

These behaviors observed during validation are **not** bugs and should remain conservative rather than fabricating contracts from insufficient static evidence:

| Limitation Category | Validation Count | Explanation |
| --- | ---: | --- |
| Dynamic runtime-generated routes (`DYNAMIC_ROUTE`) | 28 | Presigned storage URLs (`uploadUrl` parameter) and template literals with runtime IDs (`${baseUrl}/api/v1/.../${id}`). Note that 27/28 came from test files addressed by `REL-P3-TEST-SCOPE-001`. |
| Unresolved URL parameters | — | Parameters passed dynamically without a statically resolvable literal or helper binding. |
| External or unavailable payload types (`PARTIAL_SHAPE`) | 5 | Browser global types (e.g. `file: File`) and identifiers declared outside the analyzed scope (e.g. `rawCaptured`). |
| Unsupported dynamic wrapper patterns | — | Indirect higher-order factories, runtime-selected helper maps, or multi-hop dynamic dispatch beyond bounded one-hop wrapper resolution. |

UNDRIFT must continue reporting uncertainty explicitly when static evidence is insufficient.

---

## 5. Implementation Plan

Execute in the following order so each step is isolated, testable, and low-risk:

1. **Establish regression fixtures and baseline tests**
   - **What changes:** Add standalone synthetic TypeScript/Express/React fixture files and failing/baseline tests covering every finding ID (`REL-P0-EXPRESS-001` through `REL-P3-SPAN-001`).
   - **Subsystem:** `tests/analyzer/`, `packages/parser-tree-sitter/test/`, `tests/core/`, `tests/workspace/`.
   - **Gate:** Confirm baseline reproduction of current gaps without altering production code.

2. **Fix Express custom-router recognition (`REL-P0-EXPRESS-001`)**
   - **What changes:** Add declaration-based recognition distinguishing Express application (`express()`) and router (`Router()`, `express.Router()`) bindings in `express-extractor.ts`; ensure non-Express declarations are never overridden by name; align route extraction with `express-mount-resolver.ts`.
   - **Subsystem:** `packages/analyzer-js-ts/src/backend/`.
   - **Tests:** Distinct app vs. router bindings, custom router names, nested mounts, chained `.route()`, negative tests for unrelated objects named `router` or `app`.
   - **Gate:** All new and existing Express extractor and effective-route tests pass.

3. **Fix TypeScript grammar compatibility (`REL-P1-PARSER-001`) and `UND920` guidance (`REL-P1-UND920-001`)**
   - **What changes:** Evaluate and apply grammar/WASM upgrade (or narrowly scoped artifact filter if upgrade is blocked); update `UND920` explanation text in `finding-explainer.ts`.
   - **Subsystem:** `packages/parser-tree-sitter/`, `packages/core/src/explaining/`, `apps/vscode-extension/esbuild.config.mjs`.
   - **Tests:** `abstract` property names, generic trailing commas, genuinely malformed syntax still failing, JSX/TSX ampersand and rendering tests, updated `UND920` explanation assertions.
   - **Gate:** Full parser test suite and WASM loading tests pass.

4. **Implement bounded cross-module `fetch` wrapper resolution (`REL-P2-FETCH-001`)**
   - **What changes:** Resolve exported one-hop `fetch` wrappers (`apiRequest<T>(path, options)`) at callsites with source-order object-spread handling for `method`, `body`, and relevant `RequestInit` properties; link evidence and suppress duplicate generic wrapper observations.
   - **Subsystem:** `packages/analyzer-js-ts/src/frontend/`.
   - **Tests:** Wrapper callsites with static method/path/body, `{ method: "POST", ...options }` staying unknown, `{ ...options, method: "POST" }` resolving `POST`, dynamic path staying unresolved, no duplicate consumers, direct `fetch()` and Axios regression tests.
   - **Gate:** All analyzer tests pass with zero duplicate observation regressions.

5. **Enforce deterministic test-file scoping (`REL-P3-TEST-SCOPE-001`)**
   - **What changes:** Exclude recognized test files from production contract analysis by default; add `undrift.analysis.includeTests` (default `false`) to opt in while keeping test observations distinguishable; hook setting changes to clean workspace re-analysis.
   - **Subsystem:** `apps/vscode-extension/src/workspace/`, extension configuration.
   - **Tests:** Default excludes test files, `undrift.analysis.includeTests: true` includes them as distinguishable observations, ordinary production files unaffected, config change triggers re-analysis.
   - **Gate:** Workspace snapshot and continuous analysis tests pass.

6. **Correct parser error span attribution (`REL-P3-SPAN-001`)**
   - **What changes:** Refine `ERROR` span reporting in `collectParseIssues` so leading unrelated `;`/newline trivia does not pull the start position onto the previous line.
   - **Subsystem:** `packages/parser-tree-sitter/src/parser.ts`.
   - **Tests:** Multi-line error recovery span checks alongside genuine missing-semicolon/unexpected-token offset checks.
   - **Gate:** `position-mapping.test.ts` and `parser-adapter.test.ts` pass.

7. **Run full integration and release validation**
   - **What changes:** None unless fixing regressions surfaced by verification.
   - **Gate:** All unit/integration tests, typecheck, lint, clean build, synthetic end-to-end validation fixture, Extension Development Host smoke check, and VSIX packaging inspection pass.

---

## 6. Examples and Expected Behavior

All examples below are **synthetic** and self-contained.

### 6.1 Custom Express Router Extraction (`REL-P0-EXPRESS-001`)

```ts
import { Router } from "express";

export const articlesRouter = Router();

articlesRouter.post("/publish", (req, res) => {
  res.status(201).json({ ok: true });
});
```

- **Current behavior:** Ignored (`0` provider observations) because `articlesRouter` is not literally named `app`, `router`, or `server`.
- **Expected behavior:** Recognized via its `Router()` declaration; emits provider observation `POST /publish`.

### 6.2 Nested Router Mounting (`REL-P0-EXPRESS-001`)

```ts
import express, { Router } from "express";

const app = express();
const apiRouter = Router();
const authRouter = Router();

authRouter.post("/login", handler);
apiRouter.use("/auth", authRouter);
app.use("/api/v1", apiRouter);
```

- **Current behavior:** `express-mount-resolver.ts` discovers mounts, but `express-extractor.ts` emits no observation for `authRouter.post("/login", ...)`, so no mounted route is produced.
- **Expected behavior:** Emits provider observation for `POST /api/v1/auth/login`.

### 6.3 Direct `express()` Application and `express.Router()` Bindings (`REL-P0-EXPRESS-001`)

```ts
import express from "express";

const app = express(); // Express application binding
const publicationRouter = express.Router(); // Express router binding

app.get("/health", (_req, res) => res.json({ status: "ok" }));
publicationRouter.get("/:id", getPublicationHandler);
```

- **Current behavior:** `app.get("/health", ...)` is matched; `publicationRouter.get("/:id", ...)` is missed.
- **Expected behavior:** Both produce provider observations (`GET /health` from the application binding and `GET /:id` from the router binding).

### 6.3a Negative Case: Non-Express Objects Named `router` or `app` (`REL-P0-EXPRESS-001`)

```ts
const router = {
  get(key: string) {
    return key;
  },
};

const app = new Map<string, string>();

router.get("/not-a-route");
app.get("/also-not-a-route");
```

- **Expected behavior:** Neither call produces an Express provider observation because the known declarations are not initialized from `express()`, `Router()`, or `express.Router()`. Variable names alone must never override declaration evidence.

### 6.4 Valid `abstract` TypeScript Properties (`REL-P1-PARSER-001`, `REL-P3-SPAN-001`)

```ts
export interface Publication {
  title: string;
  abstract: string | null;
}

export interface CreatePublicationPayload {
  title: string;
  abstract?: string;
}
```

- **Current behavior:** Fails parsing with `PARSE_ERROR` (`UND920`). On `Publication`, the error span starts at the semicolon on the `title: string;` line.
- **Expected behavior:** Parses cleanly with **0** `PARSE_ERROR` issues and **0** `UND920` findings.

### 6.5 Generic Call Expression with Trailing Comma (`REL-P1-PARSER-001`)

```ts
const actual = await vi.importActual<typeof import("node:fs")>(
  "node:fs",
);
```

- **Current behavior:** Fails parsing with `Syntax error: unexpected token: ','`.
- **Expected behavior:** Parses cleanly with **0** `PARSE_ERROR` issues.

### 6.6 Valid vs. Genuinely Malformed Syntax (`REL-P1-PARSER-001`, `REL-P1-UND920-001`)

```ts
// Valid TypeScript — must NOT produce PARSE_ERROR
interface Article {
  abstract?: string;
}

// Genuinely malformed TypeScript — MUST still produce PARSE_ERROR / UND920
export function broken( {
  return 1;
```

- **Current behavior:** Both produce `UND920` telling the user `"Fix any syntax errors in the affected file."`
- **Expected behavior:** Only `broken` produces `PARSE_ERROR` / `UND920`, and the `UND920` guidance cautiously notes that the issue may be invalid syntax **or** syntax not supported by the bundled parser.

### 6.7 Centralized `fetch` Wrapper Extraction (`REL-P2-FETCH-001`)

```ts
// client/src/api/http.ts
export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...options,
  });
  return res.json() as Promise<T>;
}

// client/src/api/publications.ts
import { apiRequest } from "./http";

export function createPublication(payload: { title: string }) {
  return apiRequest("/publications", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}
```

- **Current behavior:** Emits 1 generic observation for the internal `fetch()` inside `http.ts` and **0** observations for `createPublication`.
- **Expected behavior:** Resolves the callsite in `publications.ts` as consumer `POST /publications` with request body shape `{ title: string }`, callsite location in `publications.ts`, and evidence referencing the wrapper in `http.ts`. Does not emit a duplicate consumer for the wrapper's internal `fetch()`.

### 6.7a Object-Spread Ordering in `RequestInit` (`REL-P2-FETCH-001`)

```ts
// Case A: dynamic spread AFTER literal — effective method may be overridden
export function requestWithOverrideRisk(url: string, options: RequestInit) {
  return fetch(url, {
    method: "POST",
    ...options,
  });
}

// Case B: literal AFTER dynamic spread — effective method is statically guaranteed
export function postWithOptions(url: string, options: RequestInit) {
  return fetch(url, {
    ...options,
    method: "POST",
  });
}
```

- **Expected behavior:**
  - **Case A:** Do **not** confidently infer `method: "POST"`; keep effective method unknown/partial because `options` may override it at runtime.
  - **Case B:** Infer `method: "POST"` because the later literal overrides any earlier `method` in `options` and no subsequent dynamic spread follows.
  - Apply the same source-order rule to `body` and other relevant `RequestInit` properties.

### 6.8 Dynamic Paths Must Remain Unresolved (`REL-P2-FETCH-001`, Conservative Limitations)

```ts
export function downloadFromSignedUrl(uploadUrl: string, file: File) {
  return fetch(uploadUrl, { method: "PUT", body: file });
}
```

- **Current behavior:** Emits `DYNAMIC_ROUTE` and `PARTIAL_SHAPE` warnings.
- **Expected behavior:** Unchanged — remains conservatively unresolved with no fabricated route or payload contract.

### 6.9 Test-File Exclusion by Default (`REL-P3-TEST-SCOPE-001`)

```ts
// server/tests/publications.test.ts
const res = await fetch(`${baseUrl}/api/v1/publications/${created.id}`);
```

- **Current behavior:** Counted in the same pool as production frontend consumers, inflating `consumerObservations` and `DYNAMIC_ROUTE` warnings.
- **Expected behavior:** Excluded from production contract analysis when `undrift.analysis.includeTests` is `false` (the default). When `undrift.analysis.includeTests` is explicitly set to `true`, the file is analyzed and its observations remain distinguishable from production observations.

---

## 7. Definition of Done — Acceptance Criteria

### Parser
- [x] All previously failing valid TypeScript constructs (`abstract` properties in interfaces/inline object types and trailing commas in generic calls) parse with **0** `PARSE_ERROR` issues.
- [x] Genuinely malformed syntax still produces `PARSE_ERROR` and `UND920`.
- [x] Existing JSX/TSX parsing (including ampersand handling) does not regress.
- [x] Packaged WASM runtime initializes and parses JS/TS/TSX cleanly in the built extension.

### Express
- [x] Express application bindings (`express()`) and router bindings (`Router()`, `express.Router()`) are tracked as distinct declaration/binding types.
- [x] Custom-named routers declared via `Router()`, `express.Router()`, and applications via `express()` produce provider observations.
- [x] Nested mounts compose the exact full route (e.g. `POST /api/v1/auth/login`).
- [x] Existing supported direct application, router, and `.route(path).<method>()` patterns continue working.
- [x] Known non-Express declarations (even if named `app`, `router`, or `server`, or containing `"router"`) are never misclassified as Express providers.
- [x] Any legacy fallback for undeclared `app`, `router`, or `server` is explicitly bounded and does not misclassify arbitrary objects.
- [x] Duplicate provider observations are not emitted.

### Fetch Wrappers
- [x] Supported one-hop exported wrapper callsites produce consumer observations.
- [x] Static HTTP method, route path, and request body shape are extracted with callsite location and wrapper provenance.
- [x] Object-spread ordering is respected for `method`, `body`, and other relevant `RequestInit` properties (`{ method: "POST", ...options }` does not confidently infer `POST`; `{ ...options, method: "POST" }` does infer `POST` when no later override follows).
- [x] Dynamic paths/methods/bodies remain explicitly unknown/partial.
- [x] No duplicate consumer observations are emitted for wrapper internal `fetch()` + callsite.
- [x] Existing direct `fetch()` and Axios extraction continue working without regression.

### Workspace Scope
- [x] Recognized test files (`**/tests/**`, `**/__tests__/**`, `**/*.test.{js,mjs,cjs,jsx,ts,tsx}`, `**/*.spec.{js,mjs,cjs,jsx,ts,tsx}`) are excluded from production contract analysis by default.
- [x] Setting `undrift.analysis.includeTests` to `true` includes test files while keeping test observations distinguishable from production observations wherever applicable.
- [x] Changing `undrift.analysis.includeTests` triggers a clean workspace re-analysis.
- [x] Ordinary production source files are not accidentally excluded.

### Diagnostics
- [x] `UND920` no longer unconditionally blames user source syntax.
- [x] Parser error spans point to the offending token rather than unrelated preceding line semicolons.
- [x] Existing `UND920` rule ID, severity, and finding contract remain compatible with diagnostics, sidebar, and report panel.

### Overall Integration
- [x] All new regression tests pass.
- [x] All existing unit and integration tests pass.
- [x] `npm run typecheck` passes with 0 errors.
- [x] `npm run lint` passes with 0 errors/warnings.
- [x] `npm run build` succeeds from a clean state (no pre-existing `dist/`).
- [ ] Extension activates without errors in the Extension Development Host.
- [x] VSIX packaging succeeds and contains required WASM and brand assets.
- [x] No unrelated functionality regresses.

### Real-World Validation Equivalent (Repeatable Synthetic Fixture)

Create an isolated synthetic fixture outside the repository containing:
- A React/TS client using a centralized `apiRequest<T>(path, options)` wrapper (`http.ts`) and multiple service modules (`publications.ts`, `auth.ts`).
- Valid TypeScript interfaces and inline object types using `abstract: string | null` and `abstract?: string`.
- A call expression with a generic type argument and trailing comma.
- An Express 5 backend using custom-named routers (`authRouter`, `publicationRouter`), an `apiRouter` mounted under `/api/v1`, and `app = express()`.
- At least one genuinely malformed `.ts` file (in a negative test case) and at least one dynamic presigned URL `fetch(uploadUrl, ...)`.
- A backend test file (`server/tests/api.test.ts`) issuing dynamic `fetch(\`${baseUrl}/api/v1/...\`)` calls.

**Verification criteria (do not assert historical exact counts):**
- Supported Express providers are discovered and mounted with full `/api/v1/...` routes.
- Supported frontend wrapper callsites generate consumer observations.
- Expected frontend/backend relationships match cleanly (and an intentional mismatch is detected as drift).
- Valid `abstract` properties and generic trailing commas generate **0** false parser errors.
- Genuinely malformed syntax still triggers `UND920` with cautious guidance.
- Test files are excluded from production contract analysis by default, and included as distinguishable observations only when `undrift.analysis.includeTests` is set to `true`.
- Coverage limitations (`DYNAMIC_ROUTE`, `PARTIAL_SHAPE`) are communicated accurately.

---

## 8. Release Readiness Checklist

- [x] All implementation phases completed.
- [ ] All acceptance criteria satisfied.
- [x] Regression tests added and passing.
- [x] Existing test suite passing.
- [x] Typecheck, lint, and build successful.
- [ ] Extension Development Host smoke test passed.
- [x] VSIX generated and inspected.
- [x] WASM assets verified in packaged extension.
- [ ] Version and changelog updated.
- [ ] GitHub tag and extension manifest version consistent.
- [ ] Marketplace publishing workflow verified.
- [ ] Release notes prepared.

---

## 9. Non-Goals

This reliability update explicitly does **not** aim to:

- Add new programming languages beyond JS/TS/JSX/TSX.
- Add new backend frameworks beyond existing Express and Next.js support.
- Execute arbitrary application code during analysis.
- Implement unrestricted interprocedural dataflow analysis.
- Replace or embed the TypeScript compiler as a mandatory runtime dependency.
- Resolve every dynamic route, runtime expression, or external payload shape.
- Introduce an AI/LLM analysis or repair layer.
- Re-architect the UNDRIFT monorepo or core domain model.

The sole goal is making existing UNDRIFT V1 capabilities significantly more reliable and accurate on real-world full-stack TypeScript/Express applications.
