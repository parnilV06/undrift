# UNDRIFT V1.1.0 — Release Preparation Report

Date: 2026-12-18

Scope: Prepare the existing UNDRIFT V1.1.0 checkpoint for release. This work updated release metadata, release-facing documentation, and the GitHub Actions publishing workflow. No commit, push, merge, tag, GitHub release, marketplace publication, or workflow trigger was performed.

## 1. Starting branch and checkpoint hash

Verified with Git before any change:

- Branch: `release/v1.1.0-checkpoint`
- Starting HEAD: `682d92af61e8352798aef7c3f6f1d6eb0aeaff48`
- Commit message: `fix: resolve same-module fetch wrapper callsites`
- Existing untracked file: `docs/V1_1_0_CHECKPOINT_AND_UPLOAD_FIX_REPORT.md`
- Existing tags: `v1.0.0` only

After all release-preparation changes:

- Branch is still `release/v1.1.0-checkpoint`.
- HEAD is still `682d92af61e8352798aef7c3f6f1d6eb0aeaff48`.
- The checkpoint commit is unchanged.
- The existing untracked checkpoint/upload report is preserved and unchanged.
- No new tag was created.

## 2. Release version

The prepared release version is `1.1.0`.

- Extension manifest version: `1.1.0`.
- Lockfile workspace entry version: `1.1.0`.
- Publishing workflow manual dispatch default tag: `v1.1.0`.
- The release tag expected by the workflow is `v1.1.0`, which matches extension version `1.1.0` after the workflow strips the leading `v`.

## 3. Files modified and why

| File | Change | Reason |
|---|---|---|
| `apps/vscode-extension/package.json` | Version changed from `1.0.0` to `1.1.0`. | Required extension manifest version for this release. No other field changed. |
| `package-lock.json` | Workspace entry `apps/vscode-extension` version changed from `1.0.0` to `1.1.0`. | Keeps npm lockfile metadata consistent with the extension manifest. |
| `.github/workflows/publish.yml` | Added Open VSX OIDC publishing step and updated workflow names and default dispatch tag to `v1.1.0`. | Dual-marketplace release preparation. Existing VS Code Marketplace command is preserved. |
| `README.md` | Updated release status, test counts, capability and configuration tables, supported patterns, limitations, marketplace links, and internal documentation links. | Make the main repository documentation match the current V1.1.0 implementation and actual release state. |
| `apps/vscode-extension/README.md` | Reworked marketplace-facing documentation for installation, supported patterns, configuration, diagnostics, commands, limitations, and links. | This README is displayed on the VS Code Marketplace and Open VSX. It previously contained old version text and incomplete configuration/limitation details. |
| `apps/vscode-extension/CHANGELOG.md` | Added `1.1.0` entry with Added, Changed, Fixed, and Known Limitations sections. | Release notes for verified V1.1.0 changes. |
| `docs/V1_1_0_RELEASE_PREPARATION_REPORT.md` | New file. | Required release-preparation report. |

No other tracked file was modified. No dependency was added, removed, or changed. No Node.js engine or VS Code engine requirement changed.

## 4. Documentation updates

### Root README

- Updated project status to show that V1.0.0 is published on the Visual Studio Code Marketplace and Open VSX, and that V1.1.0 release preparation is in progress.
- Updated test counts from 58 files / 1,058 tests to 63 files / 1,151 tests.
- Added Open VSX badge and project link.
- Updated the capabilities table for same-module/cross-module Fetch wrappers, cross-module Axios clients, workspace Vite environment resolution, configuration file monitoring, test file analysis control, and both marketplaces.
- Updated supported extraction patterns for 1-hop Fetch wrappers in the defining module, workspace Vite environment lookup, and configuration/static resolution.
- Added `undrift.analysis.includeTests` and `undrift.analysis.viteMode` to the configuration table and example settings.
- Added a workspace environment resolution section that describes supported `.env*` and `vite.config.*` handling, `.env.example` exclusion, and value-free results.
- Added installation instructions for the published V1.0.0 extension and stated that V1.1.0 is not published yet.
- Updated known limitations to include unresolved dynamic URLs, external presigned-storage destinations without response provenance, lack of runtime reachability, and completeness-gated findings.
- Updated release checklist and roadmap status.
- Fixed relative documentation links to match actual file names (`LICENSE.md`, `CONTRIBUTING.MD`).

### Extension README

- Replaced outdated install and release text with VS Code Marketplace, Open VSX, and manual VSIX instructions.
- Documented supported consumer patterns, provider patterns, environment resolution, and scope boundaries.
- Added all five configuration settings, including `includeTests` and `viteMode`.
- Added diagnostics/findings summary and known limitations.
- Added commands, including `undrift.resetBaseline`.
- Kept links to the marketplace listings, Open VSX listing, documentation, source repository, issue tracker, and license.

### Changelog

Added a `1.1.0` entry. The entry includes only verified changes from the existing V1.1.0 reports and implementation:

- Workspace-aware Vite environment variable resolution.
- New `includeTests` and `viteMode` settings.
- Configuration file monitoring.
- Evidence and completeness reporting for environment resolution.
- Same-module and cross-module Fetch wrapper resolution.
- Static base URL, Axios, Express mount, and Next.js route resolution improvements.
- Parser recovery and conservative matching/diagnostic changes.
- Same-module Fetch wrapper callsite fix.
- Known limitations, clearly separated from new features.

The changelog entry has no release date, because the release has not been published.

## 5. Version and lockfile consistency

Verified:

- `node -p "require('./apps/vscode-extension/package.json').version"` returns `1.1.0`.
- `package-lock.json` line 26 contains the `apps/vscode-extension` version `1.1.0`.
- `npm ci` completed successfully after the version change.
- The root package remains private version `0.1.0`. Internal packages `@undrift/core`, `@undrift/parser-tree-sitter`, and `@undrift/analyzer-js-ts` remain version `0.1.0`. These were intentionally not changed because the release version applies to the extension and changing internal package versions would be an unrelated dependency change.
- Package name (`undrift`), publisher (`ParnilVyawahare`), extension ID components, license, homepage, repository, bug URL, and VS Code engine (`>=1.100.0`) are unchanged.
- The workflow version check runs before either publish step and exits with an error when the release tag version does not match `apps/vscode-extension/package.json`.

## 6. Workflow changes

File: `.github/workflows/publish.yml`

Preserved:

- `release.published` trigger.
- `workflow_dispatch` trigger with required `release_tag` input.
- Node.js 22 setup.
- `npm ci`.
- `npm run build`.
- `npm test`.
- `npm run typecheck`.
- `npm run lint`.
- Release tag versus extension version verification.
- VS Code Marketplace publish step and its exact command.
- Job permissions: `contents: read` and `id-token: write`.
- `runs-on: ubuntu-latest`.

Changed:

- Workflow name now includes both registries.
- Job display name now says `Publish to Marketplaces`.
- Manual dispatch default `release_tag` changed from `v1.0.0` to `v1.1.0`.
- Added a separate Open VSX step after the VS Code Marketplace step.
- Added a comment that registries publish independently and that a failure after one registry succeeds leaves that publication in place.

Publish steps:

```yaml
- name: Publish to VS Code Marketplace (OIDC Trusted Publishing)
  working-directory: apps/vscode-extension
  run: npx @vscode/vsce publish --oidc --no-dependencies

- name: Publish to Open VSX Registry (OIDC Trusted Publishing)
  working-directory: apps/vscode-extension
  run: npx ovsx publish --trusted-publishing --no-dependencies
```

Verified properties:

- Both steps use the same checked-out release ref and source tree.
- Both steps run from `apps/vscode-extension` and read the same manifest.
- Both use `--no-dependencies`.
- No `OVSX_PAT` or other token secret is present or referenced.
- No fallback to token authentication was added.
- No `continue-on-error`, retry loop, or duplicate-version flag was added.
- Each publish step is independent and returns a failure status to the workflow.
- Publication order is VS Code Marketplace first, then Open VSX.

## 7. Open VSX Trusted Publisher compatibility

Verified from repository and public sources:

- Extension manifest namespace (`publisher`): `ParnilVyawahare`.
- Git remote repository: `https://github.com/parnilV06/undrift.git`, so GitHub owner is `parnilV06` and repository is `undrift`.
- Workflow filename: `publish.yml`.
- Job permission `id-token: write` is present, as required by the Open VSX CLI trusted publishing documentation.
- Official Open VSX CLI README confirms `npx ovsx publish --trusted-publishing` and `--no-dependencies`, and confirms trusted publishing requires `id-token: write`.
- Official documentation states that a trusted publisher registration includes owner, repository, workflow filename, and an optional environment. An `environment` is only needed when the registration pins one.
- Open VSX public metadata at `https://open-vsx.org/api/ParnilVyawahare/undrift` shows:
  - The extension `ParnilVyawahare.undrift` exists with active version `1.0.0`.
  - The namespace is verified.
  - `publishedWithTrustedPublishing` is `false` for version `1.0.0`, which means that prior publication did not use trusted publishing.
- This public metadata satisfies the documented bootstrap condition that the extension already has an active published version before trusted publishing can be registered.

Not verified (assumption / manual check needed):

- The actual trusted publisher registration is in authenticated Open VSX settings at `https://open-vsx.org/user-settings/trusted-publishers`. It is not visible from the repository or from unauthenticated Open VSX API calls inspected during this task.
- Therefore it could not be confirmed that the registration already names owner `parnilV06`, repository `undrift`, workflow `publish.yml`, and namespace `ParnilVyawahare`.
- No `environment:` was added to the workflow because the registration could not be inspected and the task prohibits guessing an environment name. If the actual registration pins an environment, that exact environment must be added to the `publish` job before publishing.
- It was not verified that the namespace owner has signed the Open VSX Publisher Agreement or that the trusted publisher entry exists. This requires owner login and is listed in the manual steps.

## 8. VS Code Marketplace behavior preservation

Verified in the diff and YAML validation:

- The VS Code Marketplace step name is unchanged.
- `working-directory: apps/vscode-extension` is unchanged.
- Command is still exactly `npx @vscode/vsce publish --oidc --no-dependencies`.
- `--oidc` is preserved.
- Permissions are unchanged.
- Existing release and manual dispatch triggers are unchanged.
- No Open VSX condition or dependency was added to this step.
- No other workflow behavior unrelated to V1.1.0 was changed.

## 9. Test/build/typecheck/lint results

Commands run on the prepared working tree:

| Check | Command | Result |
|---|---|---|
| Dependency install | `npm ci` | Passed. 157 packages audited. npm reported 15 existing vulnerabilities (11 moderate, 4 critical); dependency versions were not changed. |
| Tests | `npm test -- --reporter=dot` | Passed: 63 test files, 1,151 tests, 0 failed. |
| Build | `npm run build` | Passed: core, parser, analyzer, and extension bundles built; 4 WASM assets and 5 resources copied; extension bundle created. |
| Typecheck | `npm run typecheck` | Passed for all workspaces. |
| Lint | `npm run lint` | Passed. |

These results match the expected baseline of 63 test files and 1,151 passing tests. No tests were modified, removed, skipped, or weakened.

## 10. YAML and packaging validation

### Workflow YAML

Validated with Python PyYAML parsing:

- YAML syntax: valid.
- Name: `Publish Extension to VS Code Marketplace and Open VSX`.
- Triggers: `release` with `types: [published]`; `workflow_dispatch` with required string input `release_tag`, default `v1.1.0`.
- Permissions: `contents: read`, `id-token: write`.
- Job environment: none.
- Steps are in this order: checkout release tag, Node.js 22 setup, `npm ci`, `npm run build`, `npm test`, `npm run typecheck`, `npm run lint`, version match check, VS Code Marketplace publish, Open VSX publish.
- Both publish commands and both `working-directory: apps/vscode-extension` values were confirmed.
- `--no-dependencies` is present on both publish commands.
- `--oidc` is present on the VS Code command; `--trusted-publishing` is present on the Open VSX command.
- No `OVSX_PAT` string or PAT secret is present.
- No `continue-on-error` is present.

Neither publish command was executed, and no GitHub Actions workflow was triggered.

### Packaging validation

`npx @vscode/vsce package --no-dependencies --out <temp>/ParnilVyawahare.undrift-1.1.0.vsix` was run from `apps/vscode-extension` after `npm run build`, writing to a temporary directory outside the repository. The temporary directory was deleted after inspection.

Verified package results:

- VSIX manifest identity: `undrift`; version: `1.1.0`; publisher: `ParnilVyawahare`.
- Packaged `extension/package.json` version: `1.1.0`.
- 17 files packaged, 1.27 MB.
- Included: `extension.js`, `changelog.md`, `readme.md`, `LICENSE.md`, `SUPPORT.md`, `icon.png`, `dist/wasm` Tree-sitter WASM files (JavaScript, TypeScript, TSX, core), and `resources` images/SVG.
- No `.env`, secret, token, key, `node_modules`, `.ts`, or `.map` entries were present.
- `.vscodeignore` was not changed.
- The generated VSIX was not published and was not kept in the repository.

Both CI publish tools package the extension in `apps/vscode-extension` using the same manifest and current working tree. The Open VSX CLI documentation states that `ovsx publish` packages the current working directory using `vsce`; `--no-dependencies` skips the dependency walk for the bundled extension.

Documentation validation:

- Local relative links in `README.md`, `apps/vscode-extension/README.md`, and `apps/vscode-extension/CHANGELOG.md` were checked; no broken local file links were found.
- Marketplace, Open VSX, repository, issue tracker, and documentation links are present.
- Version references were checked: release documentation shows V1.0.0 as published and V1.1.0 as pending/manual-VSIX version `1.1.0`; no incorrect claim that V1.1.0 is already published was added.

## 11. Known release limitations

Product limitations (existing, documented, not introduced as V1.1.0 regressions):

- Dynamic URL values that cannot be resolved statically remain uncertain.
- Client response-to-request dataflow is not modeled. External presigned-storage destinations returned by a backend response are not classified automatically.
- Static extraction does not establish runtime reachability.
- Incomplete analysis coverage can prevent completeness-dependent findings (`UND100`, `UND110`, `UND130`) from being emitted.
- Supported languages and frameworks remain bounded to documented JavaScript/TypeScript, Fetch/Axios, Express, and Next.js patterns.
- Workspace Vite environment resolution is limited to supported static config forms and active `.env*` files.

Release/workflow limitations:

- Actual Open VSX trusted publisher registration and any pinned GitHub Actions environment could not be inspected without authenticated owner access. See section 7 and the manual steps below.
- The workflow was validated by YAML parsing and command inspection, not by a real GitHub Actions run.
- Publication to the two registries is not atomic. If VS Code Marketplace publishing succeeds and Open VSX publishing fails, the VS Code release remains published and the workflow fails. A retry can fail on the already-published VS Code version; resolve the failed registry or the partial-publication state before retrying.
- `npx` resolves the current CLI packages at run time, consistent with the existing `@vscode/vsce` workflow command. CLI versions were not pinned as part of this task.
- The extension requires VS Code `>=1.100.0`; compatibility with other VS Code-based editors needs separate validation.
- A final manual Extension Development Host acceptance pass remains pending.
- The pre-existing `npm audit` report (15 vulnerabilities) was observed and was not addressed because unrelated dependency changes are out of scope.

## 12. Final Git status

Verified after all edits:

- Branch: `release/v1.1.0-checkpoint`
- HEAD: `682d92af61e8352798aef7c3f6f1d6eb0aeaff48` (unchanged checkpoint commit)
- Tags: `v1.0.0` only

`git status --short`:

```text
 M .github/workflows/publish.yml
 M README.md
 M apps/vscode-extension/CHANGELOG.md
 M apps/vscode-extension/README.md
 M apps/vscode-extension/package.json
 M package-lock.json
?? docs/V1_1_0_CHECKPOINT_AND_UPLOAD_FIX_REPORT.md
?? docs/V1_1_0_RELEASE_PREPARATION_REPORT.md
```

No Shabdsanchay file was touched. No credentials or secrets were added. No commit, push, merge, tag, release, publication, or workflow trigger was performed.

## 13. Exact remaining manual steps before publishing

1. Review the complete working-tree diff and both report files on `release/v1.1.0-checkpoint`.
2. Log in to Open VSX as the `ParnilVyawahare` namespace owner and open `https://open-vsx.org/user-settings/trusted-publishers`.
3. Confirm or create the GitHub trusted publisher entry with these exact values:
   - Namespace: `ParnilVyawahare`
   - GitHub owner: `parnilV06`
   - Repository: `undrift`
   - Workflow filename: `publish.yml`
   - Environment: check whether the saved registration pins one.
4. If the registration pins an environment, add that exact `environment:` name to the `publish` job in `.github/workflows/publish.yml` before publishing. If it does not pin one, leave the workflow without an `environment:`.
5. Confirm the namespace owner has signed the Open VSX Publisher Agreement and that the namespace is verified.
6. Confirm the VS Code Marketplace trusted publishing setup for this repository and workflow still matches the existing OIDC configuration.
7. Run a final manual Extension Development Host check if required by the release process.
8. Authorize and create the release commit from the reviewed working tree.
9. Push the branch and merge it to `main` through the normal review process.
10. Create the `v1.1.0` tag and GitHub release from the merged commit, or trigger the workflow manually with `release_tag: v1.1.0`.
11. Watch both registry publish steps. If one registry fails after the other succeeds, resolve the partial publication before retrying.
12. Verify version `1.1.0` on both marketplace listings after publication.

## Final diff summary

```text
 .github/workflows/publish.yml      |  12 +-
 README.md                          | 100 ++++++++++++-------
 apps/vscode-extension/CHANGELOG.md |  51 ++++++++++
 apps/vscode-extension/README.md    | 200 +++++++++++++++++++------------------
 apps/vscode-extension/package.json |   2 +-
 package-lock.json                  |   2 +-
 6 files changed, 231 insertions(+), 136 deletions(-)
```

Plus two untracked report files:

- `docs/V1_1_0_CHECKPOINT_AND_UPLOAD_FIX_REPORT.md` (pre-existing, preserved)
- `docs/V1_1_0_RELEASE_PREPARATION_REPORT.md` (new)

The diff summary does not include the untracked report files because they are not staged.
