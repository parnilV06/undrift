# UNDRIFT V1.1.0 — Workspace Environment Variable Resolution Implementation Report

## 1. Implementation Summary

Workspace-aware Vite environment resolution is now integrated into the existing UNDRIFT analysis pipeline:

```text
Workspace discovery (source + configuration snapshots)
    ↓
Vite project/config discovery and static envDir/envPrefix/mode resolution
    ↓
Vite environment file loading and safe dotenv parsing
    ↓
Environment lookup resolution (present / absent / unknown)
    ↓
Base URL evaluation → shared Fetch/Axios wrapper discovery → endpoint extraction
    ↓
Route normalization → contract matching → coverage/finding evaluation
```

Key implementation locations:

| File | Change |
|---|---|
| `packages/analyzer-js-ts/src/project-index/workspace-environment.ts` | **New.** Static Vite config inspection, dotenv-compatible parser, variable expansion, mode selection, envPrefix filtering, value-free project summaries, and `WorkspaceEnvironmentResolver` with cached project maps. |
| `packages/analyzer-js-ts/src/project-index/base-url-resolver.ts` | Integrated present/absent/unknown environment lookup outcomes into `??`/`||`, standalone lookups, and complete template interpolation while preserving existing static evaluator behavior. |
| `packages/analyzer-js-ts/src/project-index/local-reference-resolver.ts` | Carries the optional workspace environment resolver through reference resolution. |
| `packages/analyzer-js-ts/src/registry/js-ts-analyzer.ts` | Builds the resolver once per analysis request, caches it on the project index, attaches `environmentStatus`, and supplies it to all resolver creation paths. |
| `packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts` | Propagates uncertainty reason/reasonCode through Fetch wrapper descriptors; caches wrappers per resolver instance so environment changes invalidate them. |
| `packages/analyzer-js-ts/src/frontend/fetch-extractor.ts`, `axios-extractor.ts`, `template-url-parser.ts` | Consume resolved env/verified fallback provenance, preserve uncertainty warnings for genuinely unknown values, and carry workspace-env evidence onto resolved base URLs. |
| `packages/core/src/ports/engine.ts`, `packages/core/src/ports/analyzer.ts`, `packages/core/src/domain/types.ts`, `packages/core/src/config/undrift-config.ts`, `packages/core/src/engine/analysis-engine.ts`, `packages/core/src/index.ts` | Added optional configuration file snapshots, explicit mode/overrides/incomplete flags, project index raw configuration fields, and value-free `environmentStatus` in analysis results. |
| `apps/vscode-extension/src/workspace/source-snapshot-provider.ts` | Discovers and snapshots active `.env*`, `vite.config.*`, and `package.json` files alongside source documents; ignores template files; records acquisition failures separately as `configurationFilesIncomplete`; captures open buffers. |
| `apps/vscode-extension/src/activation/coordinator.ts` | Passes configuration files, incomplete flag, and configured Vite mode into `AnalysisRequest`. |
| `apps/vscode-extension/src/activation/scheduler.ts` | Treats configuration files as relevant analysis inputs and watches config patterns without applying test-file exclusion; existing generation/cancellation protections are unchanged. |
| `apps/vscode-extension/src/extension.ts`, `apps/vscode-extension/package.json` | Added optional `undrift.analysis.viteMode` setting; selected mode is visible in `AnalysisResult.environmentStatus`. |

No new dependency was added. The existing repository has no dotenv dependency, so the parser was implemented as a state-machine parser rather than a regex-only or code-executing parser. All pre-existing uncommitted work was preserved; no commits, pushes, tags, or releases were made.

## 2. Environment File and Mode Precedence Behavior

- Supported active files are `.env`, `.env.local`, `.env.<mode>`, and `.env.<mode>.local` for any valid mode token, not only hardcoded staging/development/production.
- Files are loaded in Vite order: `.env` → `.env.local` → `.env.<mode>` → `.env.<mode>.local`; later files override earlier files. Explicit analysis process overrides have highest precedence.
- `.env.example`, `.env.sample`, and `.env.template` are excluded by both discovery and resolver loading.
- Mode selection precedence:
  1. Explicit analysis request/config `environmentMode` (for example `undrift.analysis.viteMode`).
  2. Nearest workspace `package.json` Vite dev/start/serve script `--mode`; otherwise development for a plain `vite` dev script.
  3. Vite build/preview script `--mode`; otherwise production.
  4. Default IDE analysis target: `development`.
- Multiple conflicting modes across relevant package scripts produce an **ambiguous** project state. No environment files are combined in that case, and dependent expressions remain unknown.
- Each project summary records `mode`, `modeState`, `modeSource`, `envPrefix`, `envPrefixState`, `envDir`, `envDirState`, `loadedFiles` (file names only), and state (`loaded`/`unknown`).

## 3. Vite Config / `envDir` Discovery Behavior

- Vite configuration files are inspected statically as text; no user configuration code is executed.
- Comments are stripped while preserving string contents, then `envDir`, `root`, and `envPrefix` property expressions are read.
- Supported static forms include quoted paths, relative paths resolved against the Vite configuration/project directory, `path.resolve`/`path.join` with `__dirname` or `import.meta.dirname`, `new URL(..., import.meta.url)`, and `fileURLToPath`.
- When `envDir` is omitted, Vite's default project-root directory is used. `envDir` values resolving outside workspace roots are reported as `outside-workspace` and are not loaded.
- Unresolvable expressions (for example identifiers/calls or `process.cwd()`) produce `envDirState: "unresolvable"` with a limitation reason; dependent lookups remain unknown rather than guessing.
- `envPrefix` defaults to `["VITE_"]`; string and static string-array forms are supported. Unprefixed variables are not exposed through `import.meta.env`.

## 4. Environment Expression Resolution Behavior

The resolver classifies lookups as present, absent, or unknown:

- **Present** (`VITE_API_BASE_URL=/api/v2`): returns a resolved base URL with `provenance: "workspace-env"` and project-configuration evidence. The fallback is not used; no fallback uncertainty warning is emitted. Empty strings are preserved as present values.
- **Absent in an established project environment** (no matching key in the loaded mode files, or no active env files, with complete configuration acquisition): applies the fallback with statically resolved strength and `provenance: "statically-evaluated-fallback"`; no `env-fallback` warning is emitted.
- **Unknown**: external process environment values without explicit trusted overrides, unresolved `envDir`/`envPrefix`, ambiguous mode, incomplete configuration acquisition, dynamic construction (for example `import.meta.env[key]`), and runtime globals remain uncertain. Relative path, method, and fallback candidate are preserved separately; route is dynamic; a completeness-affecting `DYNAMIC_ROUTE` warning with `reasonCode: "env-fallback"` is emitted; false UND100/UND110/UND120/UND130 or shape-drift findings are avoided while unrelated verified endpoints continue to be analyzed.

JavaScript semantics are preserved:

- `??` uses the fallback only for `null`/`undefined`; an empty-string env value keeps an empty base prefix.
- `||` uses the fallback for falsy values, including an empty string.
- Supported expression forms include direct env lookups, `??`/`||` fallbacks, `axios.create({ baseURL })`, cross-module Fetch wrappers (`apiRequest`), and template expressions such as `` `${import.meta.env.VITE_API_HOST}/api/v1` ``.
- The extension host `process.env` is never used implicitly. Only explicit `AnalysisRequest.environmentOverrides.processEnv` values are trusted as process environment input.

## 5. Security and Secret-Handling Measures

- Environment files are parsed with a state-machine dotenv parser supporting comments, optional `export`, single/double/backtick quotes, escapes, multiline quoted values, inline comments, and `${VAR}` expansion (including `:-`/`-` defaults). No JavaScript, shell commands, or arbitrary code are evaluated.
- Only `envPrefix`-matching variables are retained in the exposed `import.meta.env` map. Raw values stay in memory for analysis and are never written to snapshots or telemetry.
- Evidence descriptions, warning messages, errors, summaries, and diagnostics use variable names, file names, mode names, and value-free reasons only. Base URL evidence records the resolved variable source without printing the value.
- The project summary contains only config URI/path metadata, mode, prefix list, loaded file names, and states.
- Discovery excludes template files and records configuration read failures as incomplete acquisition rather than claiming absence.
- Tests explicitly assert that secret/DB values and resolved env values do not appear in serialized observations, relationships, findings, warnings, statistics, or `environmentStatus`.

## 6. Incremental Analysis / Cache Invalidation Behavior

- The workspace snapshot provider discovers configuration files alongside source files on every snapshot acquisition. Open configuration buffers take precedence over disk and are revision-checked; reads are captured as immutable `SourceDocument` snapshots.
- The analysis engine passes configuration snapshots into the project index; `JsTsAnalyzer` constructs one `WorkspaceEnvironmentResolver` per analysis request, so environment files are parsed once per project/config generation and lookups reuse cached maps.
- Wrapper discovery cache is keyed by the resolver instance as well as the declaration index, preventing stale wrapper base URLs after environment changes.
- The scheduler treats `.env`, `.env.*`, `vite.config.*`, and `package.json` as relevant inputs for open/change/save/delete/create/rename events and registers configuration watchers. Changing, creating, deleting, or renaming environment/config files triggers re-analysis without window reload; template files are not treated as active config.
- Existing generation/version checks and cancellation mechanisms remain in the coordinator/scheduler; stale lower-generation results cannot replace newer results.
- No unrelated files are watched by the new configuration watcher pattern.

## 7. New Regression Tests

Added `tests/analyzer/workspace-environment-resolution.test.ts` (15 tests) covering:

- Dotenv parsing (quotes, comments, `export`, multiline, escapes, invalid-line recovery) and variable expansion/defaults/process expansion precedence.
- `envPrefix` filtering, `.env.example`/`.sample`/`.template` exclusion, and value-free summary serialization.
- Cross-module Fetch wrapper resolution with rule-level UND100/UND110/UND120/UND130 matching and exact relationship matching.
- `.env` precedence: `.env` < `.env.local` < `.env.development` < `.env.development.local`, plus explicit production mode.
- Package script `--mode staging` selection and explicit analysis mode override.
- Parent `envDir` resolution and `.env.example` ignored when no active env exists.
- Absent-variable fallback and empty-string `??` vs `||` semantics.
- `/api/v2` overriding fallback, Axios cross-module baseURL, and template base URL `${import.meta.env.VITE_API_HOST}/api/v1`.
- External `process.env` uncertainty, explicit process override, unresolvable `envDir`, and dynamic environment access.
- Ambiguous package script modes.
- Multiple Vite projects in nested packages with independent modes and envDirs.
- Incomplete configuration acquisition treated as unknown.
- Incremental `.env` modification, rename, deletion, and recreation through workspace discovery, including `.env.example` exclusion.
- Secret/unrelated environment variables never exposed in results, warnings, or status.

Existing tests were not modified. All existing parser recovery, fallback semantics, Axios alias analysis, matching, and coverage tests pass unchanged.

## 8. Full Build / Typecheck / Lint / Test Results

Verified locally after implementation:

- `npm run build` — **passed** (core, parser, analyzer, and VS Code extension bundle built successfully).
- `npm run typecheck` — **passed** (all workspaces, exit code 0).
- `npm run lint` — **passed** (`eslint .`, exit code 0).
- `npm test` — **passed**: 63 test files, 1143 tests, 0 failures.
- Focused suite `npx vitest run tests/analyzer/workspace-environment-resolution.test.ts` — **passed**: 15 tests.

## 9. Shabdsanchay Read-Only Validation Results

Validated against `Z:/Painganga Publication/Shabdsanchay-website/website` using a temporary read-only validation harness with real filesystem snapshots and the same extension discovery/provider/engine path. No Shabdsanchay file was modified, and the temporary harness was deleted after validation.

Verified results (default production scope: test files excluded, 190 documents, 239 documents when tests are included):

1. **Vite config discovery:** `client/vite.config.ts` was discovered alongside root/client/server/shared `package.json` files and root `.env`.
2. **`envDir` respected:** `envDir` resolved statically from `client/vite.config.ts` to the website root (`.../website`), `envDirState: "resolved"`.
3. **Local environment value resolved:** the selected development environment loaded `[".env"]`; `VITE_API_BASE_URL` was present in the selected local Vite environment and provided the `/api/v1` prefix. Value-free status: `state: "loaded"`, `mode: "development"`, `modeState: "resolved"`, `envPrefix: ["VITE_"]`, `loadedFiles: [".env"]`.
4. **`.env.example` ignored:** `.env.example` was not acquired as an active configuration file and was not loaded by the resolver.
5. **Shared `apiRequest` wrapper resolved:** cross-module wrapper observations resolved from dynamic/inferred to known `/api/v1/...` effective routes.
6. **Representative endpoints:**
   - `/api/v1/payments/config` — consumer and provider extracted and matched.
   - `/api/v1/payments/create-order` — consumer and provider extracted and matched.
   - `/api/v1/health` — consumer and provider extracted and matched.
   - `/api/v1/auth/register` — provider extracted; no frontend consumer callsite for that route exists in the current production source snapshot.
7. **Backend provider matching:** all four representative provider paths (`/api/v1/payments/config`, `/api/v1/payments/create-order`, `/api/v1/auth/register`, `/api/v1/health`) are extracted by the backend analyzer under `/api/v1`.
8. **Env-fallback limitations removed:** default production scope baseline with configuration files omitted produced **63** `DYNAMIC_ROUTE` warnings with `reasonCode: "env-fallback"`; with configuration files supplied it produced **0**. (The current workspace snapshot yields 63 in the default production scope and 72 when test files are included; earlier reported count of 65 was not reproduced on the current tree, and no Shabdsanchay file was changed to force a count.) Of 64 consumer observations, 63 are now known resolved consumers; the one remaining dynamic consumer is the intentionally dynamic `uploadUrl` helper parameter.
9. **Unrelated verified findings remain visible:** the resolved default production result contains **12 UND110** findings (provider endpoints with no known consumer, including provider-only auth routes such as `/api/v1/auth/register`). No verified missing-provider UND100 findings remained in the default production scope; a supplemental run including test files retained 5 test-only UND100 findings and 2 UND120 findings.
10. **Genuine unresolved limitations remain visible:** one non-env `DYNAMIC_ROUTE` diagnostic remains for the dynamic URL parameter forwarded in the `uploadUrl` helper (`Dynamic URL parameter forwarded in helper function; individual endpoints are analyzed at wrapper callsites: uploadUrl`). It is not an env-fallback warning and was not suppressed.

## 10. Remaining Limitations

- Static Vite config inspection intentionally does not execute `vite.config.*`; `envDir`/`root`/`envPrefix` expressions outside the supported static forms remain explicitly unresolvable, and dependent routes stay uncertain.
- Deployment-only environment variables not present in the selected local workspace environment and not supplied through explicit analysis overrides remain unknown by design; UNDRIFT does not treat the extension host `process.env` as the project Vite process environment.
- Mode ambiguity across package scripts is preserved as unknown rather than resolved heuristically.
- Environment file discovery is limited to active Vite env files, Vite config files, and package.json; arbitrary custom env files are not assumed active.
- Validation was read-only and did not run Shabdsanchay build/dev servers, make network/API calls, run migrations, or modify deployment/database configuration.
