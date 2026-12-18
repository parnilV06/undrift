# UNDRIFT

Live frontend-backend API contract drift detection inside Visual Studio Code.

UNDRIFT statically analyzes frontend API calls and backend route handlers in JavaScript and TypeScript workspaces. It reports route, HTTP method, request shape, and response shape mismatches with source-linked evidence directly in the editor.

UNDRIFT does not execute your application, run your build, or send source code to a hosted service.

---

## What UNDRIFT Does

- Parses supported JavaScript, TypeScript, JSX, and TSX files with bundled Tree-sitter WebAssembly grammars.
- Extracts frontend API calls from supported `fetch()` and Axios patterns, including supported 1-hop Fetch wrappers and cross-module Axios clients.
- Extracts backend routes from supported Express route declarations and Next.js App Router/Pages Router patterns.
- Resolves workspace Vite environment files through supported static `vite.config.*` inspection (`mode`, `envDir`, `envPrefix`) and keeps unresolved values explicitly uncertain.
- Compares normalized contracts with deterministic rules and reports findings as diagnostics, in the Findings view, and in the Integration Report.
- Monitors supported editor and workspace changes, re-analyzes the workspace, and reconciles resolved findings.

---

## Installation

### VS Code Marketplace

Search for **UNDRIFT** in the Extensions view, or run:

```bash
code --install-extension ParnilVyawahare.undrift
```

[UNDRIFT on VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=ParnilVyawahare.undrift)

### Open VSX

Install from [UNDRIFT on Open VSX](https://open-vsx.org/extension/ParnilVyawahare/undrift).

### Manual VSIX

```bash
code --install-extension ParnilVyawahare.undrift-1.1.0.vsix
```

Requires VS Code `>=1.100.0`.

---

## Usage

1. Open a workspace containing JavaScript or TypeScript frontend and backend code.
2. UNDRIFT runs the configured startup analysis when the workspace opens.
3. Open the **UNDRIFT** Activity Bar view to inspect findings and analysis status.
4. Edit API calls or route handlers. Diagnostics update after the configured debounce interval, including for unsaved editor buffers.
5. Open the **UNDRIFT: Show Integration Report** command for a workspace report with evidence and guidance.

---

## Supported Analysis Patterns

### Consumer patterns

- Standard `fetch()` calls with static routes, supported methods, and statically discoverable request bodies.
- Shared 1-hop Fetch wrappers, including callsites in the defining module and in importing modules.
- Axios method calls, `axios.create({ baseURL })`, `axios(config)`, `client.request(config)`, request-level `{ baseURL }` overrides, and bounded cross-module client resolution.
- Static base URL expressions, template composition, trailing-slash sanitizers, environment fallbacks (`import.meta.env.X ?? "/api/v1"`), and supported workspace Vite environment lookup.

### Provider patterns

- Express `app.<method>()` and `router.<method>()` route declarations, including supported mounted router prefixes and dynamic route segments.
- Express `res.json(...)` and `res.status(...).json(...)` response shapes.
- Next.js App Router route handlers in supported `app/**/route.ts` patterns.
- Next.js Pages Router API routes in bounded `pages/api/**` patterns.

### Workspace environment resolution

UNDRIFT discovers active `.env`, `.env.local`, `.env.<mode>`, and `.env.<mode>.local` files, `vite.config.*`, and package manifests. It statically reads `mode`, `envDir`, and `envPrefix`. Template files such as `.env.example` are ignored. Environment values are kept in memory and are not written to snapshots, diagnostics, or reports.

### Scope boundaries

- Supported patterns use static syntax and bounded local/cross-file resolution. The analyzer does not execute application code.
- Supported languages are JavaScript and TypeScript (`.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`).
- Unsupported or unresolved expressions remain explicitly uncertain and can affect analysis coverage.

---

## Configuration

UNDRIFT provides settings under `undrift.analysis.*`:

| Setting | Type | Default | Description |
|---|---|---:|---|
| `undrift.analysis.autoRun` | `boolean` | `true` | Run background analysis when relevant files are edited, created, or deleted. |
| `undrift.analysis.debounceMs` | `number` | `800` | Debounce delay in milliseconds before scheduled analysis runs. Supported range: `100`–`5000`. |
| `undrift.analysis.runOnStartup` | `boolean` | `true` | Run an initial workspace analysis when a workspace opens. |
| `undrift.analysis.includeTests` | `boolean` | `false` | Include recognized test files (`**/tests/**`, `**/__tests__/**`, `*.test.*`, `*.spec.*`) in analysis. Test observations are marked separately. |
| `undrift.analysis.viteMode` | `string` | `""` | Optional explicit Vite mode for workspace environment resolution (for example `development` or `production`). Leave empty to derive the mode from package scripts (default: `development`). |

Example `settings.json`:

```json
{
  "undrift.analysis.autoRun": true,
  "undrift.analysis.debounceMs": 800,
  "undrift.analysis.runOnStartup": true,
  "undrift.analysis.includeTests": false,
  "undrift.analysis.viteMode": ""
}
```

---

## Diagnostics and Findings

UNDRIFT reports deterministic findings and analysis limitations:

- `UND100` — missing provider. Requires a complete backend scan and a known consumer route.
- `UND110` — provider with no known consumer in scope. Informational; requires a complete consumer scan.
- `UND120` — HTTP method conflict on a matching route.
- `UND130` — suspected route mismatch for a conservative single-segment difference.
- `UND200`–`UND220` — request shape mismatch, type mismatch, or nullability conflict.
- `UND300`–`UND330` — response shape mismatch, type mismatch, optionality conflict, or shape limitation.
- `UND900`–`UND920` — unsupported pattern, unresolved reference, parse error, or incomplete analysis scope.

Findings include source locations, evidence, and guidance in hover text and the Integration Report. Quick Fix proposals are available only for supported mechanical cases and must be reviewed before use. UNDRIFT does not silently rewrite application code.

---

## Commands

| Command | Identifier | Description |
|---|---|---|
| **UNDRIFT: Scan Workspace** | `undrift.scanWorkspace` | Run a full workspace scan. |
| **UNDRIFT: Show Integration Report** | `undrift.showReport` | Open the theme-aware Integration Report. |
| **UNDRIFT: Refresh Analysis** | `undrift.refresh` | Re-run analysis and refresh diagnostics. |
| **UNDRIFT: Explain Finding** | `undrift.explainFinding` | Show the explanation for a selected finding. |
| **UNDRIFT: Reset Drift History** | `undrift.resetHistory` | Reset finding history for the workspace. |
| **UNDRIFT: Clear In-Memory Workspace State Cache** | `undrift.clearCache` | Clear cached parse and analysis state. |
| **UNDRIFT: Reset Baseline Snapshot & Re-scan** | `undrift.resetBaseline` | Reset the saved baseline snapshot and scan again. |

---

## Known Limitations

- **Dynamic URLs:** URL values that depend on runtime computation cannot be resolved statically and remain uncertain.
- **External storage uploads:** Client response provenance is not modeled. An external presigned-storage upload URL returned by a backend response is not classified automatically, so the upload callsite can remain a completeness-affecting warning.
- **No runtime reachability:** Static extraction does not prove that a route or helper is called at runtime. Declared but unused helpers can still be extracted.
- **Coverage gating:** Incomplete analysis coverage can prevent completeness-dependent findings from being emitted.
- **Bounded framework support:** The current release supports supported Fetch, Axios, Express, and Next.js patterns. Fastify, NestJS, Koa, Python, Go, and other stacks are not supported.
- **Bounded environment resolution:** Deployment-only environment variables, unsupported dynamic Vite config expressions, and the extension host `process.env` are not used implicitly.
- **No AI resolution:** Automatic AI-based fixes are not part of this release.
- **Out of scope:** Database, ORM, and schema migration drift are outside UNDRIFT's scope.

---

## Links

- **VS Code Marketplace:** [ParnilVyawahare.undrift](https://marketplace.visualstudio.com/items?itemName=ParnilVyawahare.undrift)
- **Open VSX:** [ParnilVyawahare.undrift](https://open-vsx.org/extension/ParnilVyawahare/undrift)
- **Documentation:** [https://undrift.pages.dev/docs](https://undrift.pages.dev/docs)
- **Source Repository:** [https://github.com/parnilV06/undrift](https://github.com/parnilV06/undrift)
- **Issue Tracker:** [https://github.com/parnilV06/undrift/issues](https://github.com/parnilV06/undrift/issues)
- **License:** GNU General Public License v3.0 only ([GPL-3.0-only](LICENSE.md))
