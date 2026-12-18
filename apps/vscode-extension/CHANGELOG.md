# Changelog

All notable changes to the UNDRIFT VS Code Extension (`ParnilVyawahare.undrift`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.1.0] - Unreleased

### Added

- **Workspace-Aware Vite Environment Resolution**
  - Discovers active Vite environment files (`.env`, `.env.local`, `.env.<mode>`, `.env.<mode>.local`) and statically reads supported `vite.config.*` `mode`, `envDir`, and `envPrefix` settings.
  - Resolves supported environment lookups with value-free provenance in analysis results. Environment values are kept in memory and are not written to snapshots or reports.
  - `.env.example`, `.env.sample`, and `.env.template` files are ignored.

- **New Settings**
  - `undrift.analysis.includeTests` controls whether recognized test files are included in analysis. Excluded test findings stay hidden from active views without changing saved snapshots.
  - `undrift.analysis.viteMode` sets an explicit Vite mode for workspace environment resolution.

- **Configuration Monitoring**
  - Changes to `.env*`, `vite.config.*`, and `package.json` trigger re-analysis.

- **Evidence and Coverage Reporting**
  - Resolved workspace environment values, explicit static fallbacks, and unresolved environment lookups are reported with explicit evidence and completeness status.

### Changed

- **Improved Fetch Wrapper Resolution**
  - Shared 1-hop Fetch wrappers now extract callsites in the wrapper's defining module and in importing modules, without duplicating the wrapper's internal `fetch` call.
  - Wrapper base URL resolution preserves uncertainty instead of silently using an empty prefix.

- **Improved Static Endpoint and Route Resolution**
  - Improved Fetch and Axios base URL composition for static templates, environment fallbacks, shared constants, cross-module Axios clients, request-level `baseURL` overrides, object-spread precedence, and absolute URLs.
  - Improved Express mounted router prefix resolution, including static constant prefixes and nested router chains.
  - Improved Next.js dynamic route normalization and parser recovery around localized syntax errors while keeping coverage incomplete.

- **Conservative Matching and Diagnostics**
  - Unresolved base URLs and incomplete scans do not produce absence-based findings (`UND100`, `UND110`, `UND130`).
  - Environment fallback expressions (`??` and `||`) preserve JavaScript semantics and explicit uncertainty.
  - Unsupported grammar constructs are separated from invalid source syntax.

- Extension metadata updated to version `1.1.0`.

### Fixed

- Same-module Fetch wrapper callsites were skipped, causing missing consumer observations and false `UND110` findings.
- Malformed or truncated route calls are no longer extracted as valid contracts.

### Known Limitations

- Dynamic URL values that cannot be resolved statically remain uncertain. Client response provenance is not modeled, so external presigned-storage destinations returned by a backend response are not classified automatically.
- Static extraction does not establish runtime reachability.
- Incomplete analysis coverage can prevent completeness-dependent findings from being emitted.
- Supported languages and frameworks remain bounded to the documented JavaScript/TypeScript, Fetch/Axios, Express, and Next.js patterns.

---

## [1.0.0] - Initial Release

### Added

- **Continuous Workspace Analysis & Live Drift Detection**
  - Automatic workspace analysis triggered on project open (`undrift.analysis.runOnStartup`).
  - Background document change monitoring with intelligent debounce scheduler (`undrift.analysis.debounceMs`).
  - Real-time unsaved editor buffer analysis, detecting contract drift as you type and automatically resolving findings when code is restored.
  - Granular change detection differentiating between consumer/provider changes, limitation triggers, and unrelated files.

- **Tree-sitter WASM Syntax Analysis Engine**
  - In-process WebAssembly Tree-sitter parsers for JavaScript, TypeScript, and TSX.
  - Zero external server or runtime compilation requirements.
  - Fault-tolerant AST parsing with resilient position mapping and syntax node facades.

- **API Contract Extraction**
  - **Frontend Consumers:** Extraction of HTTP methods, target URLs, dynamic path parameters, query parameters, request body schemas, and response expectations for `fetch()` and `axios` calls.
  - **Backend Providers:** Route extraction, HTTP method verbs, dynamic route segments, nested router prefixes, and handler response schemas for Express.js (`app.*`, `express.Router()`) and Next.js (App Router Route Handlers & Pages Router API Routes).

- **Deterministic Contract Drift Evaluation**
  - Missing endpoint / unrouted consumer detection.
  - HTTP method mismatch verification (e.g., consumer `POST` against provider `GET`).
  - Dynamic route parameter incompatibility detection.
  - Request payload and response structure divergence detection.
  - Static evaluation limitation rules for opaque or dynamic runtime values.

- **In-Editor Diagnostics & Quick Fixes**
  - Real-time diagnostic squiggles placed at precise source locations for drifted consumers and providers.
  - Evidence-backed hover cards detailing opposing contract endpoints, parameter schemas, and root causes.
  - Automated Quick Fix code actions (`Ctrl+.` / `Cmd+.`) proposing deterministic alignment for routes and methods.

- **VS Code Workbench & Visual Presentation**
  - Dedicated Activity Bar icon with dynamic badge indicating total active contract findings.
  - Persistent Sidebar Overview panel featuring workspace status indicators, finding tallies, and rapid navigation.
  - Full-page, theme-aware Integration Report (`UNDRIFT: Show Integration Report`) with consumer-provider topology mapping.
  - Commands for on-demand scanning, refreshing, cache clearing, and drift history reset.
