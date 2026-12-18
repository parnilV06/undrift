# UNDRIFT V1.1.0 — Same-Module Fetch Wrapper Fix Report

Date: 2026-12-18

Scope: Targeted fix for same-module fetch-wrapper callsite extraction in UNDRIFT.

Work was confined to the UNDRIFT repository. Existing uncommitted work was preserved. No commit, push, tag, publish, or release action was performed. No Shabdsanchay files or existing snapshots were modified.

## 1. Root Cause

A discovered exported fetch wrapper (for example `apiRequest` in `client.ts`) was loaded into `docWrappers` during extraction, but only imported wrapper names were bound in `importedWrappers`. The wrapper callsite branch in `extractFetchObservations` checked only `importedWrappers`, and `resolveImportedFetchWrappers` intentionally skipped wrappers defined in the current document (`if (targetUri === documentUri) continue;`).

Cross-module callsites still triggered `hasCrossModuleWrapperCallsites`, which suppressed the wrapper's internal `fetch` call. As a result, calls to the wrapper inside its own defining module were neither extracted as consumers nor covered by the underlying `fetch` extraction. This produced missing consumer observations and false `UND110` findings.

A second related detail was confirmed during implementation: a self-recursive call inside the wrapper's own definition body must not be treated as a separate consumer callsite. Extracting it produced a spurious completeness-affecting warning and an extra dynamic observation.

## 2. Exact Files and Functions Changed

1. `packages/analyzer-js-ts/src/frontend/fetch-extractor.ts`
   - `extractFetchObservations`
     - Builds a combined `wrapperLookup` map from imported wrappers and locally defined `docWrappers`.
     - Uses `wrapperLookup` for wrapper callsite matching instead of only `importedWrappers`.
     - Skips calls that occur inside the wrapper's own definition span when the wrapper is local, so recursive/internal calls are not extracted as consumers.
     - Adds `hasSameModuleWrapperCallsites(wrapper, resolver.index)` to the condition that suppresses the wrapper's internal `fetch`.

2. `packages/analyzer-js-ts/src/frontend/route-helper-resolver.ts`
   - Added exported `hasSameModuleWrapperCallsites(wrapper, index)`.
     - Scans the wrapper's defining document for `call_expression` nodes whose callee identifier matches `wrapper.fnName`.
     - Ignores calls located inside the wrapper's own definition range.
     - Reuses the existing `LocalDeclarationIndex` and syntax-node traversal conventions.

3. `tests/analyzer/workspace-environment-resolution.test.ts`
   - Appended a new `Same-module fetch-wrapper callsite resolution` test group. Existing tests were not modified, removed, or weakened.

4. `docs/SAME_MODULE_FETCH_WRAPPER_FIX_REPORT.md`
   - This report.

No other UNDRIFT source files were changed. In particular, `discoverFetchWrappers`, `resolveImportedFetchWrappers`, `hasCrossModuleWrapperCallsites`, Axios extraction, environment resolution, route normalization, provider matching, coverage calculation, rule semantics, persistence, and UI code were not changed.

## 3. Minimal Implementation Explanation

The fix extends the existing wrapper callsite path rather than adding a second resolver:

- An imported wrapper is still resolved by `resolveImportedFetchWrappers`.
- A locally defined wrapper inside its defining module is now bound under its own function name from the existing `discoverFetchWrappers` metadata.
- The existing wrapper callsite block in `extractFetchObservations` handles both imported and local wrappers with the same path extraction, base URL composition, method extraction, warning, evidence, and observation construction logic.
- Calls inside the wrapper's own definition (including self-recursive retry calls) are treated as part of the wrapper definition, not as external consumer callsites.
- The underlying wrapper `fetch` is suppressed when the wrapper has either cross-module callsites or same-module callsites outside its definition, preventing duplicate observations.
- Existing safety conditions were kept: `resolveImportedFetchWrappers` still skips the current document, `suppressedWrapperFetchStarts` was not globally disabled, and only names present in the discovered/imported wrapper lookup are treated as wrappers.

## 4. New Regression Tests and Results

Added eight focused tests in `tests/analyzer/workspace-environment-resolution.test.ts`:

1. Same-module wrapper callsite extracts one observation with correct path, POST method, source roles, and no dynamic warning.
2. Mixed same-module and cross-module callsites extract both observations, correct GET/POST methods, and do not duplicate the internal fetch.
3. Cross-module-only wrapper behavior remains unchanged, including GET method and normalized path.
4. Two local wrappers in the same module resolve independently against the correct wrapper definitions (GET and POST).
5. Unresolved same-module wrapper argument remains dynamic with a `DYNAMIC_ROUTE` consumer warning and no fabricated `UND100` endpoint.
6. Environment-aware same-module wrapper resolves the `.env` base URL to `/api/v2`, preserves evidence, avoids `env-fallback` warnings, and keeps complete coverage.
7. Wrapper-internal recursive call is ignored, producing only the real consumer observation and no duplicate/downgrading warning, with complete coverage.
8. Ordinary local helper function that does not wrap `fetch` is not treated as an API wrapper.

Result: all eight new tests passed. The focused test run also included existing fetch, environment-resolution, and reliability integration tests; the final complete run passed all tests.

## 5. Existing Test Suite Comparison

Baseline before the fix:

- 63 test files.
- 1,143 tests passed.

After the fix:

- 63 test files.
- 1,151 tests passed (+8 new tests).
- No existing test was removed, skipped, weakened, or modified.

The baseline matched the previously reported 63-file / 1,143-test baseline.

## 6. Build, Typecheck, and Lint Results

Verified on the final working tree:

- `npm run build` — passed.
- `npm run typecheck` — passed for all workspaces.
- `npm run lint` — passed.
- `npm test` — passed (63 files, 1,151 tests).

## 7. Duplicate-Observation Verification

Verified by the new synthetic tests:

- Same-module wrapper calls produce one consumer observation per callsite, not a second observation from the wrapper's internal `fetch`.
- Mixed usage produces one observation per local callsite and one per imported callsite with no duplicate internal fetch observation.
- Wrapper-internal recursive calls do not create an extra consumer observation.

Read-only fresh Shabdsanchay run also showed no duplicate `(method, path)` pairs across all consumer observations, and each of the 10 authentication endpoints appeared exactly once.

## 8. Shabdsanchay Validation Result

A fresh read-only analysis was performed safely without writing to Shabdsanchay and without changing existing snapshots. A temporary script outside both repositories used the existing read-only snapshot and analysis modules, scanned 191 production files, and was deleted after the run. No server was started and no API calls were made. Configuration file discovery found `.env`, `client/vite.config.ts`, and the package manifests; no read failures occurred.

Observed relationships and observations:

- All 10 authentication endpoints were extracted as in-workspace consumers with exact normalized paths and HTTP methods, and each matched its backend provider exactly:
  - `POST /api/v1/auth/login`
  - `POST /api/v1/auth/register`
  - `POST /api/v1/auth/verify-email`
  - `POST /api/v1/auth/resend-verification`
  - `POST /api/v1/auth/forgot-password`
  - `POST /api/v1/auth/reset-password`
  - `POST /api/v1/auth/refresh`
  - `GET /api/v1/auth/me`
  - `POST /api/v1/auth/logout`
  - `POST /api/v1/auth/google`
- Each authentication consumer had evidence roles `consumer` and `consumer-wrapper`, and `baseUrlState: "resolved"`.
- No duplicate endpoint observations were generated.
- `GET /api/v1/health` was now also extracted as an in-workspace consumer from the same-module `apiRequest("/health")` call inside `getHealthStatus`, and matched its provider exactly. Note that `getHealthStatus` itself is not called by production UI code; static extraction does not perform reachability analysis, and this matches existing cross-module wrapper semantics. The endpoint is still externally checked by the deployment workflow as documented in the prior verification report.
- `POST /api/v1/payments/webhook` remained the only unmatched provider relationship (no consumer observation), which is the expected external-consumer classification.
- Total observations: 75 consumers, 75 providers; relationship kinds: 74 exact, 2 unmatched (the webhook provider and the existing dynamic uploads consumer).

Fresh run advisory observations (reported exactly as seen):

- A new non-completeness `PARTIAL_SHAPE` warning on `client.ts` for payload type `LoginRequest` appears because the newly extracted authentication wrapper callsites now extract request payloads. It has `affectsCompleteness: false`.
- `DYNAMIC_ROUTE` on `uploads.ts` remains present. In this fresh run it is reported from the same-module call to the discovered wrapper `uploadFileToPresignedUrl` with unresolved argument `uploadUrl`, and has `affectsCompleteness: true`.
- Because of that completeness-affecting `DYNAMIC_ROUTE` warning, the fresh run has `complete: false`; existing coverage gating therefore withholds active `UND110` findings. The webhook remains the unmatched provider relationship, but no active `UND110` finding was emitted in this fresh incomplete run. The saved baseline snapshot (complete coverage) still shows the expected external webhook finding.
- The prior `uploads.ts` `PARTIAL_SHAPE` warning for `File` was not emitted in the fresh run because the discovered local wrapper's internal `fetch` is now suppressed and its internal body option is not forwarded through the wrapper descriptor.

No uncertainty, completeness, or evidence rule was weakened to make findings disappear. These advisory differences are reported as observed side effects of activating same-module resolution for the existing discovered wrapper `uploadFileToPresignedUrl`.

## 9. Confirmation of Environment-Resolution Preservation

Existing workspace Vite environment resolution behavior was preserved and verified by:

- The existing environment-resolution tests continuing to pass.
- New same-module environment-aware regression test resolving `.env` base URL `/api/v2`, producing `baseUrlState: "resolved"`, environment evidence on the observation, no `env-fallback` warning, and complete coverage.
- Fresh Shabdsanchay run resolving all authentication and health consumer routes under `/api/v1` with `baseUrlState: "resolved"` and no environment-fallback warnings.

No environment parser, env file lookup, mode selection, or base URL resolver code was modified.

## 10. Remaining Limitations

- Static same-module wrapper extraction does not perform reachability analysis. A declared but unused helper containing a wrapper call (such as `getHealthStatus`) is extracted as a consumer callsite, consistent with existing cross-module wrapper behavior.
- The fresh Shabdsanchay run became consumer-incomplete because the existing discovered wrapper `uploadFileToPresignedUrl` has a same-module dynamic callsite; existing coverage gating withheld active `UND110` findings in that incomplete run. This side effect was not suppressed because doing so would weaken existing uncertainty/completeness rules.
- Wrapper-internal request body options are not shape-extracted when the options are fixed inside the wrapper definition rather than forwarded from callsites; this is existing wrapper behavior and explains the absent `File` `PARTIAL_SHAPE` advisory in the fresh run.
- A fresh Shabdsanchay snapshot was not written because the task forbade modifying existing snapshots. Fresh verification was in-memory and read-only only.
- No UI rendering or extension runtime behavior was manually viewed or tested beyond the automated suite and build checks.
