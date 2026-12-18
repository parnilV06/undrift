import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
  Position: class {
    constructor(
      public line: number,
      public character: number
    ) {}
  },
  Range: class {
    constructor(
      public start: unknown,
      public end: unknown
    ) {}
  },
  Uri: {
    parse: (val: string) => ({ toString: () => val, fsPath: val }),
    file: (p: string) => ({ toString: () => `file:///${p.replace(/\\/g, "/")}`, fsPath: p })
  },
  Location: class {
    constructor(
      public uri: unknown,
      public range: unknown
    ) {}
  },
  DiagnosticRelatedInformation: class {
    constructor(
      public location: unknown,
      public message: string
    ) {}
  },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  Diagnostic: class {
    constructor(
      public range: unknown,
      public message: string,
      public severity?: number
    ) {}
  }
}));
import { JsTsAnalyzer } from "../../packages/analyzer-js-ts/src";
import {
  AnalysisEngine,
  StateReconciler,
  type AnalysisSnapshot,
  type DocumentUri,
  type Finding,
  type FindingId,
  type PersistedFindingRecord,
  type SourceDocument,
  type SourceSpan,
  type WorkspaceId
} from "../../packages/core/src";
import { TreeSitterParserAdapter } from "../../packages/parser-tree-sitter/src";
import type {
  AnalysisCoordinator,
  CoordinatorAnalysisResult,
  RestoredSessionState
} from "../../apps/vscode-extension/src/activation/coordinator";
import { registerCommands } from "../../apps/vscode-extension/src/commands";
import {
  DriftDiagnosticProvider,
  InMemoryDiagnosticCollection
} from "../../apps/vscode-extension/src/diagnostics";
import { WorkspaceStatePersistenceAdapter } from "../../apps/vscode-extension/src/storage";
import type { StorageFileSystem } from "../../apps/vscode-extension/src/storage/storage-filesystem";
import {
  FindingsTreeDataProvider,
  LocationTreeItem,
  OverviewViewProvider,
  renderOverviewHtml,
  renderReportHtml,
  ReportPanelManager
} from "../../apps/vscode-extension/src/views";

const WASM_DIR = path.resolve(__dirname, "../../apps/vscode-extension/dist/wasm");

function makeDoc(relPath: string, text: string, isTestFile = false): SourceDocument {
  return {
    uri: `file:///synthetic/${relPath}` as DocumentUri,
    languageId: relPath.endsWith(".tsx")
      ? "typescriptreact"
      : relPath.endsWith(".ts")
        ? "typescript"
        : "javascript",
    text,
    contentHash: `hash:${relPath}:${text.length}`,
    isTestFile
  };
}

function makeSpan(uri: string, line: number, character: number): SourceSpan {
  return {
    uri: uri as DocumentUri,
    range: { start: line * 40 + character, end: line * 40 + character + 10 },
    start: { line, character },
    end: { line, character: character + 10 }
  };
}

function createNodeStorageFs(): StorageFileSystem {
  return {
    createDirectory: async (uri) => {
      const fsPath = uri.fsPath ?? uri.toString().replace(/^file:\/\//, "");
      await fs.promises.mkdir(fsPath, { recursive: true });
    },
    readFile: async (uri) => {
      const fsPath = uri.fsPath ?? uri.toString().replace(/^file:\/\//, "");
      return new Uint8Array(await fs.promises.readFile(fsPath));
    },
    writeFile: async (uri, content) => {
      const fsPath = uri.fsPath ?? uri.toString().replace(/^file:\/\//, "");
      await fs.promises.mkdir(path.dirname(fsPath), { recursive: true });
      await fs.promises.writeFile(fsPath, content);
    },
    rename: async (src, dst) => {
      const srcPath = src.fsPath ?? src.toString().replace(/^file:\/\//, "");
      const dstPath = dst.fsPath ?? dst.toString().replace(/^file:\/\//, "");
      await fs.promises.rename(srcPath, dstPath);
    },
    delete: async (uri) => {
      const fsPath = uri.fsPath ?? uri.toString().replace(/^file:\/\//, "");
      await fs.promises.rm(fsPath, { force: true });
    }
  };
}

describe("Synthetic Coverage Gap & Reliability Update Regression Suite", () => {
  let parser: TreeSitterParserAdapter;
  let analyzer: JsTsAnalyzer;
  let engine: AnalysisEngine;

  beforeEach(() => {
    parser = new TreeSitterParserAdapter({
      parserRuntimeOptions: { wasmDirectory: WASM_DIR },
      grammarRegistryOptions: { wasmDirectory: WASM_DIR }
    });
    analyzer = new JsTsAnalyzer();
    engine = new AnalysisEngine({ parsers: [parser], analyzers: [analyzer] });
  });

  afterEach(async () => {
    await engine.dispose();
  });

  describe("1. Bounded template URL normalization & query uncertainty separation", () => {
    const backendCode = `
      import express from "express";
      const app = express();
      app.get("/certificates/:id", (_req, res) => res.json({ ok: true }));
      app.get("/certificates/:id/download", (_req, res) => res.json({ ok: true }));
      app.get("/issues/:idOrSlug", (_req, res) => res.json({ ok: true }));
      app.get("/issues/:idOrSlug/publications", (_req, res) => res.json({ ok: true }));
      app.get("/submissions/:id/files", (_req, res) => res.json({ ok: true }));
      app.get("/publications/:publicationId/notifications", (_req, res) => res.json({ ok: true }));
      app.get("/users/:userId/posts/:postId", (_req, res) => res.json({ ok: true }));
    `;

    it.each([
      {
        label: "encodeURIComponent single param",
        expr: "`/certificates/${encodeURIComponent(id)}`",
        expectedRawPath: "/certificates/:id",
        expectedQueryHandling: "excluded-from-path"
      },
      {
        label: "encodeURIComponent with static suffix",
        expr: "`/certificates/${encodeURIComponent(id)}/download`",
        expectedRawPath: "/certificates/:id/download",
        expectedQueryHandling: "excluded-from-path"
      },
      {
        label: "encodeURIComponent + trailing qs",
        expr: "`/issues/${encodeURIComponent(idOrSlug)}${qs}`",
        expectedRawPath: "/issues/:idOrSlug",
        expectedQueryHandling: "unknown"
      },
      {
        label: "encodeURIComponent + static suffix + trailing qs",
        expr: "`/issues/${encodeURIComponent(idOrSlug)}/publications${qs}`",
        expectedRawPath: "/issues/:idOrSlug/publications",
        expectedQueryHandling: "unknown"
      },
      {
        label: "submissions/files",
        expr: "`/submissions/${encodeURIComponent(id)}/files`",
        expectedRawPath: "/submissions/:id/files",
        expectedQueryHandling: "excluded-from-path"
      },
      {
        label: "publications/notifications",
        expr: "`/publications/${encodeURIComponent(publicationId)}/notifications`",
        expectedRawPath: "/publications/:publicationId/notifications",
        expectedQueryHandling: "excluded-from-path"
      },
      {
        label: "multiple mixed identifier and encodeURIComponent params",
        expr: "`/users/${userId}/posts/${encodeURIComponent(postId)}`",
        expectedRawPath: "/users/:userId/posts/:postId",
        expectedQueryHandling: "excluded-from-path"
      },
      {
        label: "base URL + encodeURIComponent + suffix + qs",
        expr: "`${API_BASE_URL}/issues/${encodeURIComponent(idOrSlug)}/publications${qs}`",
        expectedRawPath: "/issues/:idOrSlug/publications",
        expectedQueryHandling: "unknown"
      }
    ])(
      "normalizes & matches $label cleanly without DYNAMIC_ROUTE completeness block",
      async ({ expr, expectedRawPath, expectedQueryHandling }) => {
        const clientCode = `
          const API_BASE_URL = "http://localhost:4000";
          export async function run(id: string, idOrSlug: string, publicationId: string, userId: string, postId: string, qs: string) {
            return fetch(${expr});
          }
        `;
        const res = await engine.analyze({
          workspaceId: "file:///synthetic" as WorkspaceId,
          workspaceRootUris: ["file:///synthetic" as DocumentUri],
          generation: 1,
          documents: [makeDoc("server/app.ts", backendCode), makeDoc("client/api.ts", clientCode)],
          config: { version: 1 },
          mode: "workspace"
        });

        expect(res.complete).toBe(true);
        expect(res.warnings.filter((w) => w.code === "DYNAMIC_ROUTE")).toHaveLength(0);

        const consumer = res.observations.find((o) => o.role === "consumer");
        expect(consumer?.endpoint.path.state).toBe("known");
        if (consumer?.endpoint.path.state === "known") {
          expect(consumer.endpoint.path.value.rawPath).toBe(expectedRawPath);
          expect(consumer.endpoint.path.value.queryHandling).toBe(expectedQueryHandling);
        }

        expect(
          res.relationships.some((r) => r.state === "matched" && r.matchKind === "exact")
        ).toBe(true);
        expect(res.findings.filter((f) => f.ruleId !== "UND110")).toHaveLength(0);
      }
    );

    it.each([
      { label: "bare template ${dynamicUrl}", expr: "`${dynamicUrl}`" },
      { label: "arbitrary function call", expr: "`/certificates/${buildPath()}`" },
      { label: "partial segment interpolation", expr: "`/certificates/prefix-${id}`" },
      {
        label: "unrecognized trailing suffix",
        expr: "`/issues/${encodeURIComponent(id)}/publications${extraSegment}`"
      },
      { label: "member expression interpolation", expr: "`/certificates/${params.id}/download`" },
      {
        label: "encodeURIComponent wrapping non-identifier call",
        expr: "`/certificates/${encodeURIComponent(getId())}`"
      }
    ])(
      "keeps $label conservatively dynamic with completeness-affecting DYNAMIC_ROUTE",
      async ({ expr }) => {
        const clientCode = `
        export async function run(id: string, dynamicUrl: string, extraSegment: string, params: { id: string }, buildPath: () => string, getId: () => string) {
          return fetch(${expr});
        }
      `;
        const res = await engine.analyze({
          workspaceId: "file:///synthetic" as WorkspaceId,
          workspaceRootUris: ["file:///synthetic" as DocumentUri],
          generation: 1,
          documents: [makeDoc("server/app.ts", backendCode), makeDoc("client/api.ts", clientCode)],
          config: { version: 1 },
          mode: "workspace"
        });

        const consumer = res.observations.find((o) => o.role === "consumer");
        expect(consumer?.endpoint.path.state).toBe("dynamic");
        const dynWarns = res.warnings.filter((w) => w.code === "DYNAMIC_ROUTE");
        expect(dynWarns.length).toBeGreaterThan(0);
        expect(dynWarns.every((w) => w.affectsCompleteness)).toBe(true);
        expect(res.complete).toBe(false);
      }
    );
  });

  describe("2. Explicit SourceLocationRole propagation & UND100 wrapper label fix", () => {
    it("tags 1-hop Fetch wrapper observations and never labels client wrapper as Provider on UND100 or UND120", async () => {
      const clientWrapper = `
        const API_BASE_URL = "http://localhost:4000";
        export async function apiRequest(path: string, options: RequestInit = {}) {
          return fetch(\`\${API_BASE_URL}\${path}\`, { ...options });
        }
      `;
      const clientCaller = `
        import { apiRequest } from "./client";
        export function mismatchedCall(id: string) {
          return apiRequest(\`/certificates/\${encodeURIComponent(id)}/download\`, { method: "DELETE" });
        }
        export function missingBackendCall() {
          return apiRequest("/does-not-exist", { method: "GET" });
        }
      `;
      const backend = `
        import express from "express";
        const app = express();
        app.get("/certificates/:id/download", (_req, res) => res.json({ ok: true }));
      `;

      const res = await engine.analyze({
        workspaceId: "file:///synthetic" as WorkspaceId,
        workspaceRootUris: ["file:///synthetic" as DocumentUri],
        generation: 1,
        documents: [
          makeDoc("client/client.ts", clientWrapper),
          makeDoc("client/calls.ts", clientCaller),
          makeDoc("server/app.ts", backend)
        ],
        config: { version: 1 },
        mode: "workspace"
      });

      const und100 = res.findings.find((f) => f.ruleId === "UND100");
      const und120 = res.findings.find((f) => f.ruleId === "UND120");
      expect(und100).toBeDefined();
      expect(und120).toBeDefined();

      expect(und100!.sourceLocations.map((s) => s.role)).toEqual(["consumer", "consumer-wrapper"]);
      expect(und120!.sourceLocations.map((s) => s.role)).toEqual([
        "consumer",
        "consumer-wrapper",
        "provider"
      ]);

      const html = renderReportHtml({
        workspaceId: "file:///synthetic" as WorkspaceId,
        workspaceLabel: "synthetic",
        status: "analysis-incomplete",
        timestamp: new Date("2026-11-16T10:00:00Z").toISOString(),
        lastScanAttemptTimestamp: new Date("2026-12-16T00:00:00Z").toISOString(),
        findings: [],
        provisionalFindings: [und100!, und120!],
        history: [],
        warnings: []
      });

      // UND100 section in rendered HTML must label wrapper as Consumer Wrapper, not Provider
      const und100CardStart = html.indexOf(`finding-${und100!.id}`);
      const und100CardEnd = html.indexOf(`finding-${und120!.id}`, und100CardStart);
      const und100Slice =
        und100CardEnd > und100CardStart
          ? html.slice(und100CardStart, und100CardEnd)
          : html.slice(und100CardStart);
      expect(und100Slice).toContain("Consumer Wrapper:");
      expect(und100Slice).not.toContain(">Provider:<");

      // Tree view detail items must use Consumer Wrapper for index 1 and Provider for index 2
      const tree = new FindingsTreeDataProvider();
      tree.handleAnalysisOutcome({
        status: "success",
        workspaceId: "file:///synthetic" as WorkspaceId,
        generation: 1,
        result: res
      });
      const rootGroups = tree.getChildren().filter((item) => item.kind === "group");
      const allFindingNodes = rootGroups.flatMap((g) => tree.getChildren(g));
      const treeUnd100 = allFindingNodes.find(
        (n) => "finding" in n && n.finding.ruleId === "UND100"
      );
      expect(treeUnd100).toBeDefined();
      const und100Locs = tree
        .getChildren(treeUnd100)
        .filter((c): c is LocationTreeItem => c instanceof LocationTreeItem);
      expect(und100Locs.map((l) => l.role)).toEqual(["consumer", "consumer-wrapper"]);
      expect(String(und100Locs[1].label)).toContain("Consumer Wrapper:");

      // Legacy persisted UND100 without role property falls back safely without Provider label
      const legacyUnd100: Finding = {
        ...und100!,
        sourceLocations: und100!.sourceLocations.map(({ role: _r, ...rest }) => rest)
      };
      const legacyHtml = renderReportHtml({
        workspaceId: "file:///synthetic" as WorkspaceId,
        workspaceLabel: "synthetic",
        status: "last-known",
        findings: [legacyUnd100],
        history: [],
        warnings: []
      });
      expect(legacyHtml).not.toContain(">Provider:<");
    });

    it("keeps valid provisional UND100 findings active when backend is complete even during consumer-incomplete scan", async () => {
      const clientCode = `
        export function validUnmatched() {
          return fetch("/missing-endpoint", { method: "GET" });
        }
        export function unresolvedCall(buildPath: () => string) {
          return fetch(\`/dynamic/\${buildPath()}\`);
        }
      `;
      const backendCode = `
        import express from "express";
        const app = express();
        app.get("/health", (_req, res) => res.json({ ok: true }));
      `;

      const res = await engine.analyze({
        workspaceId: "file:///synthetic" as WorkspaceId,
        workspaceRootUris: ["file:///synthetic" as DocumentUri],
        generation: 1,
        documents: [makeDoc("client/api.ts", clientCode), makeDoc("server/app.ts", backendCode)],
        config: { version: 1 },
        mode: "workspace"
      });

      expect(res.complete).toBe(false);
      expect(res.warnings.some((w) => w.scope === "consumer" && w.affectsCompleteness)).toBe(true);
      expect(res.warnings.some((w) => w.scope === "provider" && w.affectsCompleteness)).toBe(false);
      expect(res.findings.some((f) => f.ruleId === "UND100")).toBe(true);
      expect(res.findings.some((f) => f.ruleId === "UND110")).toBe(false);
    });
  });

  describe("3. Persisted snapshot integrity, test-finding presentation filter & baseline reset", () => {
    it("filters test findings from active UI and diagnostics without mutating persisted snapshots, shows distinct timestamps, and supports backup reset", async () => {
      const tmpStorage = await fs.promises.mkdtemp(path.join(os.tmpdir(), "undrift-baseline-"));
      try {
        const wsId = "file:///synthetic/ws" as WorkspaceId;
        const persistence = new WorkspaceStatePersistenceAdapter({
          storageUri: {
            fsPath: tmpStorage,
            toString: () => `file:///${tmpStorage.replace(/\\/g, "/")}`
          },
          fileSystem: createNodeStorageFs(),
          now: () => 1795000000000
        });

        const testFinding: PersistedFindingRecord = {
          id: "find:UND100:test-only" as FindingId,
          ruleId: "UND100",
          category: "existence",
          severity: "warning",
          state: "active",
          title: "No compatible provider found",
          summary: "No compatible provider found for GET /test-only",
          evidenceStrength: "direct",
          sourceLocations: [makeSpan("file:///synthetic/ws/tests/auth.http.test.ts", 4, 2)],
          limitations: [],
          firstObservedAt: new Date("2026-11-16T08:00:00Z").getTime(),
          lastConfirmedAt: new Date("2026-11-16T08:00:00Z").getTime()
        };
        const prodFinding: PersistedFindingRecord = {
          id: "find:UND120:prod" as FindingId,
          ruleId: "UND120",
          category: "route",
          severity: "error",
          state: "active",
          title: "HTTP method conflict",
          summary: "Consumer calls POST on '/api/orders', provider accepts GET",
          evidenceStrength: "direct",
          sourceLocations: [
            { ...makeSpan("file:///synthetic/ws/client/orders.ts", 9, 4), role: "consumer" },
            { ...makeSpan("file:///synthetic/ws/server/orders.ts", 12, 0), role: "provider" }
          ],
          limitations: [],
          firstObservedAt: new Date("2026-11-16T08:00:00Z").getTime(),
          lastConfirmedAt: new Date("2026-11-16T08:00:00Z").getTime()
        };

        const oldSnapshot: AnalysisSnapshot = {
          schemaVersion: 1,
          snapshotId: "snap-nov16",
          workspaceId: wsId,
          generation: 1,
          analyzedAt: new Date("2026-11-16T08:00:00Z").getTime(),
          coverage: {
            complete: true,
            filesScanned: 10,
            filesWithWarnings: 0,
            unresolvedPatterns: 0,
            warnings: []
          },
          findings: [testFinding, prodFinding]
        };

        await persistence.saveSnapshot(wsId, oldSnapshot);

        let includeTests = false;
        const collection = new InMemoryDiagnosticCollection("UNDRIFT");
        const diagProvider = new DriftDiagnosticProvider({
          collection,
          isIncludeTestsEnabled: () => includeTests
        });

        // 1. Session restore with includeTests = false hides test diagnostics without altering snapshot.json
        diagProvider.publishSnapshot(wsId, oldSnapshot);
        expect(
          diagProvider.getDiagnostics("file:///synthetic/ws/tests/auth.http.test.ts")
        ).toHaveLength(0);
        expect(diagProvider.getDiagnostics("file:///synthetic/ws/client/orders.ts")).toHaveLength(
          1
        );

        const loadedAfterRestore = await persistence.loadLatestSnapshot(wsId);
        expect(loadedAfterRestore?.findings).toHaveLength(2);

        // 2. Incomplete subsequent scan preserves Nov 16 snapshot, hides test findings, and shows both timestamps & stale badges
        const reconciler = new StateReconciler();
        const partialResult = {
          workspaceId: wsId,
          generatedAt: new Date("2026-12-16T00:00:00Z").getTime(),
          generation: 2,
          complete: false,
          observations: [],
          relationships: [],
          findings: [],
          warnings: [
            {
              code: "DYNAMIC_ROUTE" as const,
              message: "Unresolved dynamic path",
              affectsCompleteness: true,
              scope: "consumer" as const,
              targetDimension: "route" as const
            }
          ],
          statistics: {
            filesConsidered: 5,
            filesParsed: 5,
            filesWithWarnings: 1,
            consumerObservations: 0,
            providerObservations: 0,
            relationships: 0,
            activeFindings: 0,
            unresolvedPatterns: 1,
            durationMs: 10
          }
        };
        const reconciled = reconciler.reconcile(partialResult, oldSnapshot);
        expect(reconciled.coverageSufficient).toBe(false);
        expect(reconciled.currentSnapshot?.findings).toHaveLength(2);

        const mockCoordinator = {
          onAnalysisCompleted: () => ({ dispose: () => {} }),
          onAnalysisStarted: () => ({ dispose: () => {} }),
          getActiveWorkspaceId: () => wsId,
          getLastKnownSnapshot: () => oldSnapshot,
          getLastKnownHistory: () => [],
          isIncludeTestsEnabled: () => includeTests,
          resetBaselineSnapshot: (targetWs?: WorkspaceId) =>
            persistence.resetBaselineSnapshot(targetWs ?? wsId),
          getScheduler: () => ({
            runImmediateScan: vi.fn(async () => ({ status: "no-workspace" }))
          })
        } as unknown as AnalysisCoordinator;

        const restored: RestoredSessionState = {
          status: "restored",
          workspaceId: wsId,
          snapshot: oldSnapshot,
          history: [],
          seededGeneration: 1
        };

        const reportMgr = new ReportPanelManager({ coordinator: mockCoordinator });
        reportMgr.handleSessionRestored(restored);
        const incompleteOutcome: CoordinatorAnalysisResult = {
          status: "incomplete",
          workspaceId: wsId,
          generation: 2,
          result: partialResult,
          reconciliation: reconciled
        };
        reportMgr.handleAnalysisOutcome(incompleteOutcome);

        const reportState = reportMgr.getState(wsId)!;
        expect(reportState.findings).toHaveLength(1);
        expect(reportState.findings[0].id).toBe(prodFinding.id);
        expect(reportState.hiddenExcludedTestCount).toBe(1);
        expect(reportState.timestamp).toBe(new Date("2026-11-16T08:00:00Z").toISOString());
        expect(reportState.lastScanAttemptTimestamp).toBe(
          new Date("2026-12-16T00:00:00Z").toISOString()
        );

        const reportHtml = renderReportHtml({
          workspaceId: wsId,
          workspaceLabel: "ws",
          status: reportState.status,
          timestamp: reportState.timestamp,
          lastScanAttemptTimestamp: reportState.lastScanAttemptTimestamp,
          findings: reportState.findings,
          provisionalFindings: reportState.provisionalFindings,
          hiddenExcludedTestCount: reportState.hiddenExcludedTestCount,
          history: [],
          warnings: reportState.warnings
        });
        expect(reportHtml).toContain("Last Complete Snapshot:");
        expect(reportHtml).toContain("Latest Attempt:");
        expect(reportHtml).toContain("From Prior Complete Snapshot");
        expect(reportHtml).toContain("1 test-file finding from the retained snapshot");

        const overview = new OverviewViewProvider({ coordinator: mockCoordinator });
        overview.handleSessionRestored(restored);
        overview.handleAnalysisOutcome(incompleteOutcome);
        const overviewHtml = renderOverviewHtml({
          workspaceId: wsId,
          workspaceLabel: "ws",
          status: "analysis-incomplete",
          timestamp: reportState.timestamp,
          lastScanAttemptTimestamp: reportState.lastScanAttemptTimestamp,
          findings: reportState.findings,
          hiddenExcludedTestCount: reportState.hiddenExcludedTestCount,
          warnings: partialResult.warnings
        });
        expect(overviewHtml).toContain("Last Complete Snapshot:");
        expect(overviewHtml).toContain("Latest Attempt:");
        expect(overviewHtml).toContain("Excluded test findings hidden:");

        // 3. Toggling includeTests = true brings back retained persisted test finding cleanly
        includeTests = true;
        reportMgr.refreshForConfigurationChange();
        expect(reportMgr.getState(wsId)?.findings).toHaveLength(2);
        diagProvider.publishSnapshot(wsId, oldSnapshot);
        expect(
          diagProvider.getDiagnostics("file:///synthetic/ws/tests/auth.http.test.ts")
        ).toHaveLength(1);

        // 4. Explicit baseline reset command confirms, backs up snapshot.json, clears view, and triggers scan
        const executedWarnings: string[] = [];
        const registeredHandlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
        const fakeVs = {
          window: {
            showWarningMessage: vi.fn(async (msg: string) => {
              executedWarnings.push(msg);
              return "Reset Baseline & Re-scan";
            }),
            showInformationMessage: vi.fn(async () => undefined),
            showErrorMessage: vi.fn(async () => undefined)
          },
          commands: {
            registerCommand: (cmd: string, cb: (...args: unknown[]) => Promise<unknown>) => {
              registeredHandlers.set(cmd, cb);
              return { dispose: () => {} };
            }
          }
        };

        registerCommands({
          coordinator: mockCoordinator,
          reportPanelManager: reportMgr,
          overviewProvider: overview,
          vscodeModule: fakeVs as unknown as typeof vscode
        });

        await registeredHandlers.get("undrift.resetBaseline")!();
        expect(executedWarnings[0]).toContain("backs up the prior snapshot");
        expect(await persistence.loadLatestSnapshot(wsId)).toBeUndefined();
        expect(reportMgr.getState(wsId)?.findings).toHaveLength(0);

        const wsFiles = await fs.promises.readdir(tmpStorage, { recursive: true });
        expect(wsFiles.some((f) => String(f).includes("snapshot.backup-"))).toBe(true);
      } finally {
        await fs.promises.rm(tmpStorage, { recursive: true, force: true });
      }
    });
  });
});
