# UNDRIFT V1.1.0 — Local Checkpoint and Upload Resolution Attempt Report

Date: 2026-12-18

Scope: Create and verify a local Git checkpoint of the current UNDRIFT V1.1.0 implementation, then perform exactly one narrow investigation/attempt for the dynamic upload URL completeness issue in Shabdsanchay. No push, merge, tag, publish, or release action was performed. No Shabdsanchay file, snapshot, server, or API was touched.

## 1. Checkpoint branch and commit hash

Verified with Git:

- Branch: `release/v1.1.0-checkpoint`
- Commit hash (full): `682d92af61e8352798aef7c3f6f1d6eb0aeaff48`
- Commit hash (short): `682d92a`
- Commit message: `fix: resolve same-module fetch wrapper callsites`
- Parent HEAD before commit: `9974f23 chore(docs) - added CONTRIBUTING.md docs and updated README`
- Working tree after checkpoint commit: clean (`git status --short` returned no output)
- Current branch was `main` before creating the checkpoint branch. The work was never switched back to `main`.

The checkpoint branch was created from the existing `main` HEAD with the full uncommitted V1.1.0 working tree preserved. No existing branch was overwritten or reset.

## 2. Exact files included in the checkpoint

The checkpoint commit contains exactly 72 files (51 modified tracked files plus 21 newly added files):

```text
README.md
apps/vscode-extension/package.json
apps/vscode-extension/src/activation/coordinator.ts
apps/vscode-extension/src/activation/scheduler.ts
apps/vscode-extension/src/commands/register-commands.ts
apps/vscode-extension/src/diagnostics/diagnostic-provider.ts
apps/vscode-extension/src/extension.ts
apps/vscode-extension/src/status/status-bar.ts
apps/vscode-extension/src/storage/state-persistence-adapter.ts
apps/vscode-extension/src/views/findings-tree.ts
apps/vscode-extension/src/views/index.ts
apps/vscode-extension/src/views/location-role.ts
apps/vscode-extension/src/views/overview-view.ts
apps/vscode-extension/src/views/report-panel.ts
apps/vscode-extension/src/workspace/index.ts
apps/vscode-extension/src/workspace/source-snapshot-provider.ts
docs/ANALYSIS_RELIABILITY_IMPLEMENTATION_REPORT.md
docs/API_BASE_URL_ROUTE_PREFIX_INVESTIGATION.md
docs/CORRECTIVE_RELIABILITY_IMPLEMENTATION_REPORT.md
docs/ENVIRONMENT_FALLBACK_CONSISTENCY_AUDIT.md
docs/ENVIRONMENT_VARIABLE_RESOLUTION_IMPLEMENTATION_REPORT.md
docs/FINAL_ALIAS_ANALYSIS_AUDIT.md
docs/FINAL_CORRECTNESS_FOLLOWUP_REPORT.md
docs/POST_IMPLEMENTATION_CORRECTNESS_AUDIT.md
docs/REAL_WORLD_RELIABILITY_UPDATE.md
docs/SAME_MODULE_FETCH_WRAPPER_FIX_REPORT.md
docs/SHABDSANCHAY_BASE_URL_ROOT_CAUSE.md
docs/UNDRIFT_V1_1_0_FINAL_UND110_VERIFICATION.md
packages/analyzer-js-ts/src/backend/express-extractor.ts
packages/analyzer-js-ts/src/backend/express-mount-resolver.ts
packages/analyzer-js-ts/src/backend/nextjs-extractor.ts
packages/analyzer-js-ts/src/frontend/axios-config-alias-tracker.ts
packages/analyzer-js-ts/src/frontend/axios-extractor.ts
packages/analyzer-js-ts/src/frontend/fetch-extractor.ts
packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts
packages/analyzer-js-ts/src/frontend/template-url-parser.ts
packages/analyzer-js-ts/src/index.ts
packages/analyzer-js-ts/src/project-index/base-url-resolver.ts
packages/analyzer-js-ts/src/project-index/local-declaration-index.ts
packages/analyzer-js-ts/src/project-index/local-reference-resolver.ts
packages/analyzer-js-ts/src/project-index/workspace-environment.ts
packages/analyzer-js-ts/src/registry/js-ts-analyzer.ts
packages/analyzer-js-ts/src/shapes/cross-module-flow-resolver.ts
packages/analyzer-js-ts/src/shapes/shape-extractor.ts
packages/core/src/config/undrift-config.ts
packages/core/src/domain/evidence.ts
packages/core/src/domain/finding.ts
packages/core/src/domain/observation.ts
packages/core/src/domain/snapshot.ts
packages/core/src/domain/types.ts
packages/core/src/engine/analysis-engine.ts
packages/core/src/explaining/finding-explainer.ts
packages/core/src/index.ts
packages/core/src/ports/analyzer.ts
packages/core/src/ports/engine.ts
packages/core/src/ports/parser.ts
packages/core/src/ports/persistence.ts
packages/core/src/rules/protocol-rules.ts
packages/core/src/rules/shape-rules.ts
packages/parser-tree-sitter/src/parser.ts
packages/parser-tree-sitter/src/syntax-view/syntax-node-facade.ts
packages/parser-tree-sitter/test/parser-adapter.test.ts
tests/analyzer/axios-alias-adversarial-audit.test.ts
tests/analyzer/static-route-helper-resolution.test.ts
tests/analyzer/workspace-environment-resolution.test.ts
tests/commands/commands-status.test.ts
tests/core/effective-route-resolution.test.ts
tests/diagnostics/diagnostic-provider.test.ts
tests/fixtures/golden/incomplete-coverage.golden.json
tests/integration/analysis-reliability-false-drift-matrix.test.ts
tests/integration/real-world-reliability-regression.test.ts
tests/integration/shabdsanchay-coverage-reliability.test.ts
```

Included implementation areas verified in the staged diff:

- Workspace Vite environment resolution and base URL handling.
- Fetch/Axios wrapper resolution, including the same-module Fetch wrapper fix.
- Parser recovery and classification changes.
- Analysis engine, rules, evidence/observation contracts, persistence/UI updates, tests, fixtures, and related reports.

Exclusion checks performed before staging:

- No `.env`, key, certificate, secret, or generated build-output file was staged.
- No temporary verification artifact was present or staged.
- No file outside the UNDRIFT repository was staged.
- A staged-diff secret scan found only synthetic test-fixture strings (`super-secret-token-value-91234`, `db-password-value-55667`), which are part of an existing test that verifies secret values are never leaked.

## 3. Source evidence for the upload URL classification

Read-only inspection was performed in the Shabdsanchay workspace at `Z:/Painganga Publication/Shabdsanchay-website/website`. No Shabdsanchay file was modified.

### Client-side source

- `client/src/services/api/uploads.ts:31-41` — `presignUpload` calls the shared API wrapper:
  `apiRequest("/uploads/presign", { method: "POST", body: JSON.stringify(payload) })`.
- `client/src/services/api/uploads.ts:16-21` — the presign response type includes `uploadUrl: string`, `bucket`, `objectKey`, and `expiresInSeconds`.
- `client/src/services/api/uploads.ts:74-98` — `uploadFileToPresignedUrl(uploadUrl, file, mimeType)` contains the direct `fetch(uploadUrl, { method: "PUT", headers: { "Content-Type": mimeType }, body: file })` call. Its own documentation states: "Uploads a File directly to the presigned R2 URL via HTTP PUT."
- `client/src/services/api/uploads.ts:111-120` — `uploadFileWithPresign` awaits `presignUpload(...)`, destructures `const { uploadUrl, objectKey } = presignRes.data`, and then calls `uploadFileToPresignedUrl(uploadUrl, params.file, mimeType)`.
- A repository search found only two occurrences of `uploadFileToPresignedUrl`: its definition at line 78 and its single callsite at line 120. No other production or test callsite exists in the repository (outside documentation references).

### Backend-side source

- `server/src/routes/upload.routes.ts:17-22` defines `POST /presign` on `uploadRouter`, handled by `presignUploadController`.
- `server/src/routes/index.ts:19` mounts `uploadRouter` at `/uploads`.
- `server/src/app.ts:53` mounts `apiRouter` at `/api/v1`. Together this confirms the backend endpoint is `POST /api/v1/uploads/presign`.
- `server/src/controllers/upload.controller.ts:20-28` calls `createPresignedUpload(...)` and returns its result as `data` in the JSON response.
- `server/src/services/storage.service.ts:137-139` derives the R2 endpoint from `CLOUDFLARE_R2_ENDPOINT` or `https://${accountId}.r2.cloudflarestorage.com`.
- `server/src/services/storage.service.ts:167-180` creates an AWS SDK `S3Client` configured with the R2 endpoint.
- `server/src/services/storage.service.ts:247-263` creates a `PutObjectCommand` and returns `uploadUrl` from `getSignedUrl(client, command, { expiresIn: PRESIGN_UPLOAD_TTL_SECONDS })`.

### Classification

Verified from source inspection: **B — an external presigned-storage upload**. The `PUT uploadUrl` request targets a signed Cloudflare R2 object-storage URL returned by the backend presign endpoint; it is not an ordinary backend API route consumer. The actual backend call `POST /api/v1/uploads/presign` remains a normal API consumer/provider relationship.

Limits of this evidence:

- The exact runtime R2 host is configured by environment/account data and was not resolved or contacted. The classification is based on the signed-URL construction in source, not on a live request.
- The backend response shape is not statically linked to the client `uploadUrl` variable by UNDRIFT; this linkage was established by manual source inspection.

## 4. Whether the single attempt was successful, unsuccessful, or inconclusive

**Inconclusive — no Phase 2 implementation was applied.**

The source proves the call is an external presigned-storage upload (Outcome B classification), but the existing analyzer has no principled, evidence-backed way to distinguish this destination from an ordinary backend API consumer at the analyzer abstraction layer without one of the prohibited changes.

Verified analyzer behavior and gaps:

- `packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts` (`discoverFetchWrappers`, around lines 755-996) discovers exported module-scope functions that forward a URL parameter to `fetch`. It records `baseUrlPrefix`/`baseUrlState` and path parameter information, but it does not classify whether the forwarded value is an external destination or a backend route.
- `packages/analyzer-js-ts/src/frontend/fetch-extractor.ts` (wrapper callsite branch, around lines 1405-1600) extracts each wrapper callsite. When the path argument cannot be resolved statically, the existing `extractPath` logic emits `DYNAMIC_ROUTE` with `affectsCompleteness: true` for a non-parameter-forwarded expression such as `uploadUrl`.
- `packages/core/src/domain/observation.ts:161` defines `ObservationRole` as only `"consumer" | "provider"`. There is no external-destination role or classification.
- Client Fetch extraction sets `responses: []`; the analyzer has no client response-dataflow linkage from `presignRes.data.uploadUrl` to the URL argument. Backend response shape extraction does not establish signed-storage semantics and is not connected to client URLs.
- The only available generic distinction would be to treat bare-URL transport wrappers or dynamic wrapper arguments as advisory. That would affect arbitrary dynamic URLs passed through generic helpers such as `request(dynamicUrl)`, suppress unknown dynamic destinations, and weaken global completeness semantics. That is prohibited by the task and would not be evidence that a destination is external storage.
- A rule based on URL provenance, HTTP `PUT`, file bodies, endpoint names, or presign terminology would either require a new response-dataflow/classification subsystem or rely on heuristics/hardcoded semantics. It would not be proven external-storage classification and could discard legitimate backend API observations.

Because no correction met the required evidence and safety constraints, the attempt was stopped rather than changing analyzer behavior merely to remove the warning.

## 5. Files changed during Phase 2

- UNDRIFT implementation/test files changed during Phase 2: **none**.
- Phase 2 source inspection was read-only outside the UNDRIFT repository. No Shabdsanchay file or snapshot was modified.
- Final report file created as requested: `docs/V1_1_0_CHECKPOINT_AND_UPLOAD_FIX_REPORT.md`.

## 6. Regression tests and results

No Phase 2 regression tests were added because no justified Phase 2 implementation was made.

The checkpoint itself was validated before committing:

- `npm test -- --reporter=dot` — passed, 63 test files, 1,151 tests, 0 failed, 0 skipped.
- No existing tests were modified, removed, or weakened for the upload investigation.

## 7. Full validation results

Verified on the checkpoint state before commit:

| Check | Command | Result |
|---|---|---|
| Tests | `npm test -- --reporter=dot` | Passed: 63 files, 1,151 tests |
| Build | `npm run build` | Passed |
| Typecheck | `npm run typecheck` | Passed for all workspaces |
| Lint | `npm run lint` | Passed |

These results match the checkpoint baseline of 63 test files and 1,151 passing tests. No Phase 2 implementation exists, so no additional implementation validation was run.

## 8. Fresh read-only integration results, if performed

**Not performed.** The task specifies fresh Shabdsanchay validation only if the Phase 2 implementation passes all automated checks. Since no Phase 2 implementation was applied, no fresh in-memory analysis was run, no snapshot was written, and no Shabdsanchay server or API was started or called.

Only read-only source inspection of Shabdsanchay was performed for the classification evidence above. The previously recorded Shabdsanchay integration results belong to the checkpoint state and are not new Phase 2 validation results.

## 9. Final Git branch, HEAD hash, and working-tree status

Verified with Git after the checkpoint and before creating this report:

- Branch: `release/v1.1.0-checkpoint`
- HEAD: `682d92af61e8352798aef7c3f6f1d6eb0aeaff48`
- `git status --short`: clean (no output)
- No Phase 2 implementation changes exist in the working tree.

After creating this requested report, the only working-tree entry is the intentional untracked report file:

```text
?? docs/V1_1_0_CHECKPOINT_AND_UPLOAD_FIX_REPORT.md
```

No checkpoint commit modification, commit amendment, push, merge, tag, publish, or release was performed.

## 10. Clear recommendation

**Use the untouched checkpoint.** No Phase 2 fix is retained for review.

The checkpoint at `682d92a` preserves the complete verified V1.1.0 implementation, including workspace environment resolution and same-module fetch-wrapper resolution. The dynamic upload URL issue remains an honest unresolved limitation: the upload call is an external presigned R2 storage PUT, but the current analyzer lacks an evidence-backed external-destination/response-provenance model. Resolving it safely would require a separately scoped design for external destination classification without suppressing arbitrary dynamic URLs or weakening completeness gates.
