// Comprehensive regression suite for the Analysis Reliability & False Drift Elimination milestone.
// Covers Section 8 test matrix across Workstreams A through E using strictly synthetic fixtures.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as path from "node:path";
import { TreeSitterParserAdapter } from "../../packages/parser-tree-sitter/src/index";
import { JsTsAnalyzer } from "../../packages/analyzer-js-ts/src/index";
import {
  AnalysisEngine,
  evaluateShapeRules,
  matchCandidates,
  reconcileState,
  type AnalysisRequest,
  type AnalysisResult,
  type ApiObservation,
  type DocumentUri,
  type ObservationId,
  type SourceDocument,
  type WorkspaceId
} from "../../packages/core/src/index";

const WASM_DIR = path.resolve(__dirname, "../../apps/vscode-extension/dist/wasm");

function makeDoc(relPath: string, text: string): SourceDocument {
  const languageId = relPath.endsWith(".tsx")
    ? "typescriptreact"
    : relPath.endsWith(".jsx")
      ? "javascriptreact"
      : relPath.endsWith(".ts")
        ? "typescript"
        : "javascript";

  return {
    uri: `file:///synthetic/${relPath}` as DocumentUri,
    languageId,
    text,
    contentHash: `hash:${relPath}:${text.length}`
  };
}

describe("Analysis Reliability & False Drift Elimination Matrix", () => {
  let parser: TreeSitterParserAdapter;
  let analyzer: JsTsAnalyzer;
  let engine: AnalysisEngine;

  beforeAll(() => {
    parser = new TreeSitterParserAdapter({
      parserRuntimeOptions: { wasmDirectory: WASM_DIR },
      grammarRegistryOptions: { wasmDirectory: WASM_DIR }
    });
    analyzer = new JsTsAnalyzer();
    engine = new AnalysisEngine({ parsers: [parser], analyzers: [analyzer] });
  });

  afterAll(() => {
    parser.dispose();
  });

  async function runWorkspace(docs: SourceDocument[], generation = 1): Promise<AnalysisResult> {
    const request: AnalysisRequest = {
      workspaceId: "file:///synthetic" as WorkspaceId,
      workspaceRootUris: ["file:///synthetic" as DocumentUri],
      generation,
      documents: docs,
      config: { version: 1 },
      mode: "workspace"
    };
    return engine.analyze(request);
  }

  // =========================================================================
  // Section A: Base URL and Route Resolution (Items 1–15)
  // =========================================================================
  describe("A. Base URL & Route Resolution", () => {
    it("1-4, 6-10: resolves Axios static, local const, imported client, env fallback, request override, spread order, multiple clients, absolute URLs, and slashes", async () => {
      const docs: SourceDocument[] = [
        makeDoc("client/config.ts", `export const SHARED_BASE = "/api/v1";`),
        makeDoc(
          "client/api-clients.ts",
          `
          import axios from "axios";
          import { SHARED_BASE } from "./config";

          const LOCAL_BASE = "/api/v1/";
          const ENV_BASE = (import.meta.env.VITE_API_URL ?? "/api/v1").replace(/\\/+$/, "");
          const defaults1 = { baseURL: "/api/v1" };
          const defaults2 = { baseURL: "/api/v2" };

          export const staticApi = axios.create({ baseURL: "/api/v1" });
          export const constApi = axios.create({ baseURL: LOCAL_BASE });
          export const importedConstApi = axios.create({ baseURL: SHARED_BASE });
          export const envVarApi = axios.create({ baseURL: ENV_BASE });
          export const inlineEnvApi = axios.create({ baseURL: import.meta.env.VITE_API_URL ?? "/api/v1" });
          export const spreadBeforeApi = axios.create({ ...defaults1, baseURL: "/api/v2" });
          export const spreadAfterApi = axios.create({ baseURL: "/api/v1", ...defaults2 });
          export const slashApi = axios.create({ baseURL: "/api/v1/" });
          `
        ),
        makeDoc(
          "client/consumer.ts",
          `
          import {
            staticApi,
            constApi,
            importedConstApi,
            envVarApi,
            inlineEnvApi,
            spreadBeforeApi,
            spreadAfterApi,
            slashApi
          } from "./api-clients";

          export const c1 = () => staticApi.get("/static");
          export const c2 = () => constApi.get("local-const");
          export const c3 = () => importedConstApi.get("/imported-const");
          export const c4 = () => envVarApi.get("/env-var");
          export const c5 = () => inlineEnvApi.get("/inline-env");
          export const c6 = () => spreadBeforeApi.get("/spread-before");
          export const c7 = () => spreadAfterApi.get("/spread-after");
          export const c8 = () => staticApi.get("/override", { baseURL: "/api/internal" });
          export const c9 = () => staticApi.get("https://other.example.test/external/health");
          export const c10 = () => slashApi.get("trailing/");
          export const c11 = () => staticApi.request({ method: "POST", url: "/via-request", baseURL: "/api/internal" });
          `
        )
      ];

      const res = await runWorkspace(docs);
      const consumerObs = res.observations.filter((o) => o.role === "consumer");
      const consumerPaths = consumerObs.map(
        (o) =>
          `${o.endpoint.method.state === "known" ? o.endpoint.method.value : "?"} ${o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : o.endpoint.path.state}`
      );

      expect(consumerPaths).toContain("GET /api/v1/static");
      expect(consumerPaths).toContain("GET /api/v1/local-const");
      expect(consumerPaths).toContain("GET /api/v1/imported-const");
      // Runtime env fallbacks (whether transformed via .replace() or inline) MUST remain uncertain!
      expect(consumerPaths).not.toContain("GET /api/v1/env-var");
      expect(consumerPaths).not.toContain("GET /api/v1/inline-env");
      expect(consumerPaths).toContain("GET /api/v2/spread-before");
      expect(consumerPaths).toContain("GET /api/v2/spread-after");
      expect(consumerPaths).toContain("GET /api/internal/override");
      expect(consumerPaths).toContain("GET /external/health");
      expect(consumerPaths).toContain("GET /api/v1/trailing/");
      expect(consumerPaths).toContain("POST /api/internal/via-request");

      for (const [rel, cand] of [
        ["/env-var", "/api/v1/env-var"],
        ["/inline-env", "/api/v1/inline-env"]
      ] as const) {
        const obs = consumerObs.find(
          (o) => o.endpoint.relativePath?.state === "known" && o.endpoint.relativePath.value.rawPath === rel
        );
        expect(obs).toBeDefined();
        expect(obs?.endpoint.method.state).toBe("known");
        expect(obs?.endpoint.path.state).toBe("dynamic");
        expect(obs?.endpoint.baseUrlState).toBe("inferred");
        expect(obs?.endpoint.fallbackCandidate?.state).toBe("known");
        if (obs?.endpoint.fallbackCandidate?.state === "known") {
          expect(obs.endpoint.fallbackCandidate.value.rawPath).toBe(cand);
          expect(obs.endpoint.fallbackCandidate.strength).toBe("inferred");
        }
        expect(
          obs?.limitations.some(
            (w) =>
              w.code === "DYNAMIC_ROUTE" &&
              w.affectsCompleteness === true &&
              w.scope === "consumer" &&
              w.reasonCode === "env-fallback"
          )
        ).toBe(true);
      }

      // Should not fabricate `/api/v1/https://...`
      expect(consumerPaths.some((p) => p.includes("https://"))).toBe(false);
      // Should not corrupt inline env fallback by stripping /api/v1
      expect(consumerPaths).not.toContain("GET /inline-env");
    });

    it("5: dynamic or unresolved base URL never falls back to empty prefix and preserves method + relativePath separately", async () => {
      const docs: SourceDocument[] = [
        makeDoc(
          "client/client.ts",
          `
          declare function getRuntimeBaseUrl(): string;
          const BASE = getRuntimeBaseUrl();
          export async function apiFetch(path: string, options: RequestInit = {}) {
            return fetch(\`\${BASE}\${path}\`, options);
          }
          `
        ),
        makeDoc(
          "client/payments.ts",
          `
          import { apiFetch } from "./client";
          export const getConfig = () => apiFetch("/payments/config");
          `
        ),
        makeDoc(
          "server/app.ts",
          `
          import express from "express";
          const app = express();
          app.get("/api/v1/payments/config", (_req, res) => res.json({ ok: true }));
          `
        )
      ];

      const res = await runWorkspace(docs);
      const consumer = res.observations.find(
        (o) => o.role === "consumer" && o.source.some((s) => s.uri.includes("payments.ts"))
      );

      expect(consumer).toBeDefined();
      expect(consumer?.endpoint.method.state).toBe("known");
      if (consumer?.endpoint.method.state === "known") {
        expect(consumer.endpoint.method.value).toBe("GET");
      }
      expect(consumer?.endpoint.baseUrlState).toBe("dynamic");
      expect(consumer?.endpoint.relativePath?.state).toBe("known");
      if (consumer?.endpoint.relativePath?.state === "known") {
        expect(consumer.endpoint.relativePath.value.rawPath).toBe("/payments/config");
      }
      expect(consumer?.endpoint.path.state).toBe("dynamic");
      expect(res.complete).toBe(false);
      expect(res.findings.filter((f) => f.ruleId === "UND100")).toHaveLength(0);
      expect(res.findings.filter((f) => f.ruleId === "UND110")).toHaveLength(0);
    });

    it("7 (negative spread): opaque spread after baseURL marks Axios base dynamic instead of overclaiming", async () => {
      const docs: SourceDocument[] = [
        makeDoc(
          "client/spread.ts",
          `
          import axios from "axios";
          declare const externalDefaults: Record<string, string>;
          const api = axios.create({ baseURL: "/api/v2", ...externalDefaults });
          export const getItems = () => api.get("/items");
          `
        )
      ];

      const res = await runWorkspace(docs);
      const consumer = res.observations.find((o) => o.role === "consumer");
      expect(consumer?.endpoint.path.state).toBe("dynamic");
      expect(consumer?.endpoint.relativePath?.state).toBe("known");
      if (consumer?.endpoint.relativePath?.state === "known") {
        expect(consumer.endpoint.relativePath.value.rawPath).toBe("/items");
      }
      expect(res.complete).toBe(false);
      expect(res.findings.some((f) => f.ruleId === "UND100")).toBe(false);
    });

    it("11: duplicate prefix segments are preserved rather than silently stripped across Axios, Fetch wrapper, and Express", async () => {
      const docs: SourceDocument[] = [
        makeDoc(
          "client/axios-dup.ts",
          `
          import axios from "axios";
          const api = axios.create({ baseURL: "/api/v1" });
          export const callDup = () => api.get("/api/v1/items");
          `
        ),
        makeDoc(
          "client/fetch-client.ts",
          `
          const API_BASE = "/api/v1";
          export const req = (p: string) => fetch(\`\${API_BASE}\${p}\`);
          `
        ),
        makeDoc(
          "client/fetch-dup.ts",
          `
          import { req } from "./fetch-client";
          export const callDupFetch = () => req("/api/v1/items");
          `
        ),
        makeDoc(
          "server/app.ts",
          `
          import express, { Router } from "express";
          const app = express();
          const r = Router();
          r.get("/api/v1/items", (_req, res) => res.json([]));
          app.use("/api/v1", r);
          `
        )
      ];

      const res = await runWorkspace(docs);
      const paths = res.observations.map((o) =>
        o.endpoint.path.state === "known" ? `${o.role}:${o.framework}:${o.endpoint.path.value.rawPath}` : "dynamic"
      );

      expect(paths).toContain("consumer:axios:/api/v1/api/v1/items");
      expect(paths).toContain("consumer:fetch:/api/v1/api/v1/items");
      expect(paths).toContain("provider:express:/api/v1/api/v1/items");
    });

    it("12-15: Express constant mount, nested mounts, multi-mounts, and dynamic env mounts behave accurately", async () => {
      const docs: SourceDocument[] = [
        makeDoc("server/constants.ts", `export const SHARED_PREFIX = "/api";`),
        makeDoc(
          "server/payments.routes.ts",
          `
          import { Router } from "express";
          export const payRouter = Router();
          payRouter.get("/config", (_req, res) => res.json({}));
          `
        ),
        makeDoc(
          "server/v1.ts",
          `
          import { Router } from "express";
          import { payRouter } from "./payments.routes";
          export const v1Router = Router();
          v1Router.use("/v1", payRouter);
          `
        ),
        makeDoc(
          "server/multi.routes.ts",
          `
          import { Router } from "express";
          export const sharedRouter = Router();
          sharedRouter.get("/ping", (_req, res) => res.json({ ok: true }));
          `
        ),
        makeDoc(
          "server/app.ts",
          `
          import express, { Router } from "express";
          import { SHARED_PREFIX } from "./constants";
          import { v1Router } from "./v1";
          import { sharedRouter } from "./multi.routes";

          const LOCAL_PREFIX = "/local";
          const app = express();
          const localRouter = Router();
          localRouter.get("/info", (_req, res) => res.json({}));

          app.use(LOCAL_PREFIX, localRouter);
          app.use(SHARED_PREFIX, v1Router);
          app.use("/public", sharedRouter);
          app.use("/internal", sharedRouter);
          `
        ),
        makeDoc(
          "server/dyn-mounted.routes.ts",
          `
          import { Router } from "express";
          export const dynRouter = Router();
          dynRouter.get("/secret", (_req, res) => res.json({}));
          `
        ),
        makeDoc(
          "server/dyn-app.ts",
          `
          import express from "express";
          import { dynRouter } from "./dyn-mounted.routes";
          const app = express();
          app.use(process.env.MOUNT_PREFIX as string, dynRouter);
          `
        )
      ];

      const res = await runWorkspace(docs);
      const providerPaths = res.observations
        .filter((o) => o.role === "provider")
        .map((o) => (o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : "dynamic"));

      expect(providerPaths).toContain("/local/info");
      expect(providerPaths).toContain("/api/v1/config");
      expect(providerPaths).toContain("/public/ping");
      expect(providerPaths).toContain("/internal/ping");
      expect(providerPaths).toContain("dynamic");
      expect(res.warnings.some((w) => w.code === "DYNAMIC_ROUTE" && w.affectsCompleteness)).toBe(true);
    });
  });

  // =========================================================================
  // Section B: Parser Correctness & Recovery (Items 16–26)
  // =========================================================================
  describe("B. Parser Correctness, Grammar Classification & Recovery", () => {
    it.each([
      {
        name: "abstract class & interface abstract property",
        relPath: "client/types.ts",
        code: `abstract class Base { abstract run(): void; } interface Pub { readonly abstract?: string | null; }`
      },
      {
        name: "generic call trailing comma",
        relPath: "client/imports.ts",
        code: `declare function helper<T>(id: string): T; const x = helper<typeof import("node:fs")>("fs",);`
      },
      {
        name: "modern generics, optional chaining, nullish coalescing, spread, satisfies",
        relPath: "client/modern.ts",
        code: `
        const cfg = { baseURL: "/api/v1" } as const satisfies { baseURL: string };
        export const load = async ({ id, ...rest }: { id: string; q?: string }) => {
          const base = cfg?.baseURL ?? "/api/v1";
          return fetch(\`\${base}/items/\${id}\`, { headers: { ...rest } });
        };
        `
      },
      {
        name: "TSX JSX fragments and plain ampersands",
        relPath: "client/View.tsx",
        code: `export function View() { return <><h1>Docs & Guides</h1><img src="https://x.test?a=1&b=2" /></>; }`
      },
      {
        name: "decorators, private fields, static blocks, type-only exports",
        relPath: "client/service.ts",
        code: `
        import type { ApiObservation } from "@undrift/core";
        function sealed(c: unknown) { return c; }
        @sealed class Svc { #x = 1; static { console.log("ok"); } }
        export type { ApiObservation };
        `
      }
    ])("16-18: parses valid modern construct ($name) with zero issues", async ({ relPath, code }) => {
      const parsed = await parser.parse({ document: makeDoc(relPath, code) });
      try {
        expect(parsed.issues).toEqual([]);
      } finally {
        parsed.dispose();
      }
    });

    it("19-23, 25: recovers valid endpoints before, around, inside unrelated broken functions while rejecting corrupted calls", async () => {
      const recoverableDoc = makeDoc(
        "server/routes.ts",
        `
        import express from "express";
        const app = express();

        app.get("/api/v1/before", (_req, res) => res.json({ ok: true }));

        const unrelated = ;

        function brokenHelper() {
          const oops = ;
        }

        app.post("/api/v1/after", (_req, res) => res.json({ created: true }));
        `
      );

      const resRecoverable = await runWorkspace([recoverableDoc]);

      expect(resRecoverable.complete).toBe(false);
      expect(resRecoverable.warnings.some((w) => w.code === "PARSE_ERROR" && w.affectsCompleteness)).toBe(true);
      expect(resRecoverable.findings.some((f) => f.ruleId === "UND920")).toBe(true);

      const providerRoutes = resRecoverable.observations
        .filter((o) => o.role === "provider")
        .map((o) => `${o.endpoint.method.state === "known" ? o.endpoint.method.value : "?"} ${o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : "?"}`);

      expect(providerRoutes).toContain("GET /api/v1/before");
      expect(providerRoutes).toContain("POST /api/v1/after");

      const corruptedCallDoc = makeDoc(
        "server/corrupted.ts",
        `
        import express from "express";
        const app = express();
        app.get("/api/v1/intact", (_req, res) => res.json({ ok: true }));
        app.get("/api/v1/corrupted-call", (req, res) => {
          res.json({
        `
      );
      const resCorrupted = await runWorkspace([corruptedCallDoc]);
      const corruptedPaths = resCorrupted.observations
        .filter((o) => o.role === "provider" && o.endpoint.path.state === "known")
        .map((o) => o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : "");
      expect(corruptedPaths).toContain("/api/v1/intact");
      expect(corruptedPaths).not.toContain("/api/v1/corrupted-call");
    });

    it("24: distinguishes valid unsupported grammar constructs (TS accessor field) from malformed syntax without claiming Syntax error", async () => {
      const storeDoc = makeDoc("client/store.ts", `class Store { accessor count = 0; }\nexport const ok = fetch("/api/v1/ok");`);
      const parsedAccessor = await parser.parse({ document: storeDoc });
      const parsedTsx = await parser.parse({
        document: makeDoc("client/Comp.tsx", `const el = <Select<Option<string>> value={v} />;`)
      });

      try {
        expect(parsedAccessor.issues.length).toBeGreaterThan(0);
        expect(parsedAccessor.issues.every((i) => i.issueKind === "unsupported-syntax")).toBe(true);
        expect(parsedAccessor.issues.every((i) => i.isError === false)).toBe(true);
        expect(parsedAccessor.issues.some((i) => /Syntax error:/i.test(i.message))).toBe(false);

        // Bundled TSX grammar supports nested generic JSX arguments cleanly
        expect(parsedTsx.issues).toEqual([]);
      } finally {
        parsedAccessor.dispose();
        parsedTsx.dispose();
      }

      // End-to-end AnalysisEngine maps unsupported syntax to UND900/UNSUPPORTED_PATTERN, not UND920/PARSE_ERROR
      const res = await runWorkspace([storeDoc]);
      expect(res.warnings.some((w) => w.code === "UNSUPPORTED_PATTERN")).toBe(true);
      expect(res.warnings.filter((w) => w.code === "PARSE_ERROR")).toHaveLength(0);
      expect(res.findings.filter((f) => f.ruleId === "UND920")).toHaveLength(0);
    });

    it("26: parse error in an unrelated TSX component isolates failure to consumer scope without suppressing backend-complete UND100", async () => {
      const docs: SourceDocument[] = [
        makeDoc(
          "client/BrokenWidget.tsx",
          `
          export function BrokenWidget() {
            const broken = ;
            return <div />;
          }
          `
        ),
        makeDoc(
          "client/ValidApi.ts",
          `
          export function fetchUnknown() {
            return fetch("/api/v1/completely/different/missing-endpoint");
          }
          `
        ),
        makeDoc(
          "server/app.ts",
          `
          import express from "express";
          const app = express();
          app.get("/api/v1/health", (_req, res) => res.json({ ok: true }));
          `
        )
      ];

      const res = await runWorkspace(docs);
      expect(res.complete).toBe(false);
      // Backend scope is complete, so genuine missing-provider UND100 remains detectable while incomplete consumer suppresses UND110
      expect(res.findings.some((f) => f.ruleId === "UND100")).toBe(true);
      expect(res.findings.some((f) => f.ruleId === "UND110")).toBe(false);
    });
  });

  // =========================================================================
  // Section C & D: Resilient Frontend & Backend Extraction (Items 27–37)
  // =========================================================================
  describe("C & D. Resilient Frontend & Backend Extraction", () => {
    it("27-32: extracts fetch, axios, and independent shared wrapper configs from recoverable files", async () => {
      const docs: SourceDocument[] = [
        makeDoc(
          "client/clients.ts",
          `
          const V1 = import.meta.env.VITE_V1 ?? "/api/v1";
          const V2 = "/api/v2";
          export function reqV1(p: string) { return fetch(\`\${V1}\${p}\`); }
          export function reqV2(p: string) { return fetch(\`\${V2}\${p}\`); }
          `
        ),
        makeDoc(
          "client/mixed.ts",
          `
          import axios from "axios";
          import { reqV1, reqV2 } from "./clients";

          const bad = { broken: ; };

          export const a = () => fetch("/api/v1/direct");
          export const b = () => axios.get("/api/v1/axios-direct");
          export const c = () => reqV1("/wrapped");
          export const d = () => reqV2("/wrapped");
          export const e = (dynUrl: string) => fetch(dynUrl);
          `
        )
      ];

      const res = await runWorkspace(docs);
      const consumers = res.observations.filter((o) => o.role === "consumer");
      const knownPaths = consumers
        .filter((o) => o.endpoint.path.state === "known")
        .map((o) => o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : "");

      expect(knownPaths).toContain("/api/v1/direct");
      expect(knownPaths).toContain("/api/v1/axios-direct");
      // Runtime env-fallback wrapper reqV1 must NOT become a verified known route!
      expect(knownPaths).not.toContain("/api/v1/wrapped");
      expect(knownPaths).toContain("/api/v2/wrapped");
      expect(consumers.some((o) => o.endpoint.path.state === "dynamic")).toBe(true);

      const wrappedV1 = consumers.find(
        (o) =>
          o.endpoint.relativePath?.state === "known" &&
          o.endpoint.relativePath.value.rawPath === "/wrapped" &&
          o.endpoint.fallbackCandidate?.state === "known" &&
          o.endpoint.fallbackCandidate.value.rawPath === "/api/v1/wrapped"
      );
      expect(wrappedV1).toBeDefined();
      expect(wrappedV1?.endpoint.path.state).toBe("dynamic");
      expect(wrappedV1?.endpoint.method.state).toBe("known");
      expect(wrappedV1?.endpoint.baseUrlState).toBe("inferred");
      expect(
        wrappedV1?.source.some((s) => s.role === "consumer-wrapper" && s.uri.includes("clients.ts"))
      ).toBe(true);
      expect(
        wrappedV1?.limitations.some(
          (w) =>
            w.code === "DYNAMIC_ROUTE" &&
            w.affectsCompleteness === true &&
            w.reasonCode === "env-fallback"
        )
      ).toBe(true);
    });

    it("33-37: extracts Express nested routes, multi-mounts, independent backend files, and Next.js App Router despite localized parse errors", async () => {
      const docs: SourceDocument[] = [
        makeDoc(
          "server/broken-express.ts",
          `
          import express from "express";
          const app = express();
          const malformed = ;
          app.get("/api/v1/surviving-express", (_req, res) => res.json({ ok: true }));
          `
        ),
        makeDoc(
          "server/sub.routes.ts",
          `
          import { Router } from "express";
          export const subRouter = Router();
          subRouter.get("/sub", (_req, res) => res.json({ ok: true }));
          `
        ),
        makeDoc(
          "server/mount-app.ts",
          `
          import express from "express";
          import { subRouter } from "./sub.routes";
          const app = express();
          app.use("/api/v1", subRouter);
          `
        ),
        makeDoc(
          "server/app/api/orders/route.ts",
          `
          function unrelatedBroken() {
            const x = ;
          }
          export async function GET() {
            return Response.json([]);
          }
          export async function POST() {
            return Response.json({ id: 1 });
          }
          `
        )
      ];

      const res = await runWorkspace(docs);
      const providerPaths = res.observations
        .filter((o) => o.role === "provider" && o.endpoint.path.state === "known")
        .map((o) => `${o.framework}:${o.endpoint.method.state === "known" ? o.endpoint.method.value : "?"} ${o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : "?"}`);

      expect(providerPaths).toContain("express:GET /api/v1/surviving-express");
      expect(providerPaths).toContain("express:GET /api/v1/sub");
      expect(providerPaths).toContain("nextjs:GET /api/orders");
      expect(providerPaths).toContain("nextjs:POST /api/orders");
    });
  });

  // =========================================================================
  // Section E: Matching Correctness & Drift Preservation (Items 38–46)
  // =========================================================================
  describe("E. Conservative Matching & Drift Detection", () => {
    it("38, 40-41, 44-46: matches proven prefixed contracts while preserving genuine UND100, UND110, UND120, UND130, and UND200", async () => {
      const docs: SourceDocument[] = [
        makeDoc(
          "client/http.ts",
          `
          const API_BASE = "/api/v1";
          export async function request(path: string, init: RequestInit = {}) {
            return fetch(\`\${API_BASE}\${path}\`, init);
          }
          `
        ),
        makeDoc(
          "client/calls.ts",
          `
          import axios from "axios";
          import { request } from "./http";
          const api = axios.create({ baseURL: "/api/v1" });
          export const getConfig = () => request("/payments/config");
          export const methodConflict = () => request("/feedback", { method: "POST" });
          export const routeTypo = () => request("/typos/usres");
          export const missingProvider = () => request("/does-not-exist");
          export const badResp = () => api.post<{ id: number; summary: string }>("/orders", { note: "only-note" });
          `
        ),
        makeDoc(
          "server/app.ts",
          `
          import express from "express";
          const app = express();
          app.get("/api/v1/payments/config", (_req, res) => res.json({}));
          app.get("/api/v1/feedback", (_req, res) => res.json([]));
          app.get("/api/v1/typos/users", (_req, res) => res.json([]));
          app.get("/api/v1/unused-provider", (_req, res) => res.json({}));
          app.post("/api/v1/orders", (_req, res) => res.json({ id: 1 }));
          `
        )
      ];

      const res = await runWorkspace(docs);
      const byRule = (ruleId: string) => res.findings.filter((f) => f.ruleId === ruleId);

      // Exact match on /api/v1/payments/config produces zero findings for that route
      const configRel = res.relationships.find(
        (r) => r.matchKind === "exact" && r.evidence.some((e) => e.description?.includes("/api/v1/payments/config") || e.description?.includes("/payments/config"))
      );
      expect(configRel).toBeDefined();

      expect(byRule("UND100").some((f) => f.expected === "GET /api/v1/does-not-exist")).toBe(true);
      expect(byRule("UND110").some((f) => f.observed === "GET /api/v1/unused-provider")).toBe(true);
      expect(byRule("UND110").every((f) => f.severity === "info")).toBe(true);
      expect(byRule("UND120").length).toBeGreaterThanOrEqual(1);
      expect(byRule("UND130").length).toBeGreaterThanOrEqual(1);
      expect(byRule("UND300").some((f) => f.summary.includes("summary"))).toBe(true);

      // Verify request body required-field drift (UND200) via shape rule evaluation on matched observations
      const consumerObs: ApiObservation = {
        id: "obs:synthetic:req-c" as ObservationId,
        role: "consumer",
        languageId: "typescript",
        framework: "axios",
        extractorId: "axios-extractor",
        source: [],
        snapshot: { uri: "file:///synthetic/c.ts" as DocumentUri, contentHash: "h1" },
        endpoint: {
          method: { state: "known", value: "POST", strength: "direct", evidence: [] },
          path: {
            state: "known",
            value: {
              rawPath: "/api/v1/items",
              segments: [
                { kind: "static", value: "api" },
                { kind: "static", value: "v1" },
                { kind: "static", value: "items" }
              ],
              trailingSlash: "absent",
              queryHandling: "excluded-from-path"
            },
            strength: "direct",
            evidence: []
          },
          request: {
            body: {
              completeness: "complete",
              evidence: [],
              shape: {
                kind: "object",
                additionalProperties: "forbidden",
                properties: []
              }
            }
          }
        },
        limitations: []
      };
      const providerObs: ApiObservation = {
        ...consumerObs,
        id: "obs:synthetic:req-p" as ObservationId,
        role: "provider",
        framework: "express",
        extractorId: "express-extractor",
        endpoint: {
          ...consumerObs.endpoint,
          request: {
            body: {
              completeness: "complete",
              evidence: [],
              shape: {
                kind: "object",
                additionalProperties: "forbidden",
                properties: [
                  {
                    name: "total",
                    presence: "required",
                    nullable: "no",
                    type: { kind: "primitive", name: "number" },
                    evidence: []
                  }
                ]
              }
            }
          }
        }
      };
      const shapeRels = matchCandidates([consumerObs, providerObs]);
      const shapeFindings = evaluateShapeRules({
        relationships: shapeRels,
        observations: [consumerObs, providerObs]
      });
      expect(shapeFindings.some((f) => f.ruleId === "UND200" && f.summary.includes("total"))).toBe(true);
    });

    it("42-43: incomplete consumer suppresses UND110, incomplete provider suppresses UND100", async () => {
      const incompleteBackendRes = await runWorkspace([
        makeDoc("client/api.ts", `export const call = () => fetch("/api/v1/missing");`),
        makeDoc("server/routes.ts", `import express from "express"; const broken = ;`)
      ]);
      expect(incompleteBackendRes.findings.some((f) => f.ruleId === "UND100")).toBe(false);

      const incompleteFrontendRes = await runWorkspace([
        makeDoc("client/api.ts", `const broken = ;`),
        makeDoc("server/routes.ts", `import express from "express"; const app = express(); app.get("/api/v1/ok", (_q, s) => s.json({}));`)
      ]);
      expect(incompleteFrontendRes.findings.some((f) => f.ruleId === "UND110")).toBe(false);
    });
  });

  // =========================================================================
  // Section F: Lifecycle, Recovery & Snapshot Protection (Items 47–52)
  // =========================================================================
  describe("F. Lifecycle, Position Accuracy & Snapshot Integrity", () => {
    it("47-52: preserves exact UTF-16 coordinates, prevents duplicate findings, clears PARSE_ERROR on fix, and protects accepted snapshots", async () => {
      const brokenServer = makeDoc(
        "server/app.ts",
        [
          `// 🚀 Header`,
          `import express from "express";`,
          `const app = express();`,
          `const bad = ;`,
          `app.get("/api/v1/tasks", (_req, res) => res.json([]));`
        ].join("\r\n")
      );
      const client = makeDoc(
        "client/app.ts",
        `export const listTasks = () => fetch("/api/v1/tasks");`
      );

      // Clean baseline first (gen 1) -> accepted snapshot
      const cleanServer = makeDoc(
        "server/app.ts",
        [
          `// 🚀 Header`,
          `import express from "express";`,
          `const app = express();`,
          `app.get("/api/v1/tasks", (_req, res) => res.json([]));`
        ].join("\r\n")
      );

      const gen1 = await runWorkspace([cleanServer, client], 1);
      expect(gen1.complete).toBe(true);
      expect(gen1.findings).toHaveLength(0);

      // Generation 2: syntax error introduced -> incomplete recovery, exact match still preserved, no duplicate observations, parse diagnostic visible
      const gen2 = await runWorkspace([brokenServer, client], 2);
      expect(gen2.complete).toBe(false);
      expect(gen2.observations.filter((o) => o.role === "provider")).toHaveLength(1);
      expect(gen2.relationships.some((r) => r.matchKind === "exact")).toBe(true);

      const und920 = gen2.findings.find((f) => f.ruleId === "UND920");
      expect(und920).toBeDefined();
      expect(und920?.sourceLocations[0]?.start.line).toBe(3);

      // Snapshot reconciliation must NOT replace generation 1 accepted snapshot with incomplete generation 2
      const recon1 = reconcileState(gen1, undefined);
      const recon2 = reconcileState(gen2, recon1.currentSnapshot);
      expect(recon2.coverageSufficient).toBe(false);
      expect(recon2.currentSnapshot?.generation).toBe(1);

      // Generation 3: syntax error fixed -> PARSE_ERROR & UND920 clear cleanly and generation 3 advances
      const gen3 = await runWorkspace([cleanServer, client], 3);
      expect(gen3.complete).toBe(true);
      expect(gen3.warnings.filter((w) => w.code === "PARSE_ERROR")).toHaveLength(0);
      expect(gen3.findings.filter((f) => f.ruleId === "UND920")).toHaveLength(0);

      const recon3 = reconcileState(gen3, recon2.currentSnapshot);
      expect(recon3.coverageSufficient).toBe(true);
      expect(recon3.currentSnapshot?.generation).toBe(3);
    });
  });

  // =========================================================================
  // Section G: Post-Audit Corrective Reliability Invariants (BUG-01 to BUG-05)
  // =========================================================================
  describe("G. Post-Audit Corrective Reliability Matrix (BUG-01 to BUG-05)", () => {
    it("BUG-01: suppressed Tree-sitter artifacts inside valid fetch, axios, and express calls do not discard endpoints", async () => {
      const docs: SourceDocument[] = [
        makeDoc(
          "client/suppressed.tsx",
          `
          import axios from "axios";
          declare const vi: any;
          const api = axios.create({ baseURL: "/api/v1" });

          export const View = () => <div>Terms & Conditions</div>;
          export const callFetch = () =>
            fetch("/api/v1/trailing", {
              method: "POST",
              body: JSON.stringify(vi.importActual<typeof import("fs")>("fs",))
            });
          export const callAxios = (payload: { abstract: string }) =>
            api.post("/api-abstract", payload);
          `
        ),
        makeDoc(
          "server/suppressed.ts",
          `
          import express from "express";
          const app = express();
          app.post("/api/v1/trailing", (_req: { body: { abstract: string } }, res: any) => res.json({ ok: true }));
          app.post("/api/v1/api-abstract", (_req, res) => res.json({ ok: true }));
          `
        )
      ];

      const res = await runWorkspace(docs);
      const consumerPaths = res.observations
        .filter((o) => o.role === "consumer")
        .map((o) => (o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : o.endpoint.path.state));
      const providerPaths = res.observations
        .filter((o) => o.role === "provider")
        .map((o) => (o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : o.endpoint.path.state));

      expect(consumerPaths).toContain("/api/v1/trailing");
      expect(consumerPaths).toContain("/api/v1/api-abstract");
      expect(providerPaths).toContain("/api/v1/trailing");
      expect(providerPaths).toContain("/api/v1/api-abstract");
      expect(res.findings.filter((f) => f.ruleId === "UND920")).toHaveLength(0);
      expect(res.complete).toBe(true);

      // Genuine broken syntax still discards invalid call and affects completeness
      const malformedRes = await runWorkspace([
        makeDoc("client/broken.ts", `export const bad = () => fetch("/api/v1/bad", { method: "POST", ;`)
      ]);
      expect(malformedRes.complete).toBe(false);
      expect(malformedRes.findings.some((f) => f.ruleId === "UND920")).toBe(true);
    });

    it("BUG-02: respects JS ??/|| semantics for static constants and marks runtime env fallbacks incomplete without suppressing unrelated UND100", async () => {
      const semanticsRes = await runWorkspace([
        makeDoc(
          "client/static-semantics.ts",
          `
          import axios from "axios";
          const FIXED = "/api/v2";
          const EMPTY = "";
          const nonEmptyNullish = axios.create({ baseURL: FIXED ?? "/api/v1" });
          const nonEmptyOr = axios.create({ baseURL: FIXED || "/api/v1" });
          const emptyNullish = axios.create({ baseURL: EMPTY ?? "/api/v1" });
          const emptyOr = axios.create({ baseURL: EMPTY || "/api/v1" });

          export const a = () => nonEmptyNullish.get("/a");
          export const b = () => nonEmptyOr.get("/b");
          export const c = () => emptyNullish.get("/c");
          export const d = () => emptyOr.get("/d");
          `
        )
      ]);
      const semPaths = semanticsRes.observations.map((o) =>
        o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : "dyn"
      );
      expect(semPaths).toContain("/api/v2/a");
      expect(semPaths).toContain("/api/v2/b");
      expect(semPaths).toContain("/c"); // EMPTY ?? "/api/v1" preserves ""
      expect(semPaths).toContain("/api/v1/d"); // EMPTY || "/api/v1" uses "/api/v1"

      const envFallbackRes = await runWorkspace([
        makeDoc(
          "client/env-wrapper.ts",
          `
          const ENV_BASE = import.meta.env.VITE_API_BASE ?? "/api/v1";
          export const req = (p: string, init?: RequestInit) => fetch(\`\${ENV_BASE}\${p}\`, init);
          `
        ),
        makeDoc(
          "client/env-calls.ts",
          `
          import axios from "axios";
          import { req } from "./env-wrapper";
          const envAxios = axios.create({ baseURL: process.env.API_URL || "/api/v1" });
          const staticAxios = axios.create({ baseURL: "/api/v1" });

          export const envFetchMissing = () => req("/missing-under-env");
          export const envFetchConflict = () => req("/conflict", { method: "POST" });
          export const envFetchTypo = () => req("/typos/usre");
          export const envAxiosShape = () => envAxios.post<{ expectedOnly: string }>("/shape", { a: 1 });
          export const verifiedStaticMissing = () => staticAxios.get("/definitely-missing");
          `
        ),
        makeDoc(
          "server/app.ts",
          `
          import express from "express";
          const app = express();
          app.get("/api/v1/conflict", (_req, res) => res.json({}));
          app.get("/api/v1/typos/user", (_req, res) => res.json([]));
          app.post("/api/v1/shape", (_req, res) => res.json({ other: 1 }));
          app.get("/api/v1/orphaned", (_req, res) => res.json({}));
          `
        )
      ]);

      expect(envFallbackRes.complete).toBe(false);
      expect(
        envFallbackRes.warnings.some(
          (w) =>
            w.code === "DYNAMIC_ROUTE" &&
            w.affectsCompleteness === true &&
            w.scope === "consumer" &&
            w.reasonCode === "env-fallback"
        )
      ).toBe(true);
      expect(envFallbackRes.findings.some((f) => f.ruleId === "UND100" && f.expected?.includes("missing-under-env"))).toBe(false);
      expect(envFallbackRes.findings.some((f) => f.ruleId === "UND120")).toBe(false);
      expect(envFallbackRes.findings.some((f) => f.ruleId === "UND130")).toBe(false);
      expect(envFallbackRes.findings.some((f) => f.ruleId === "UND300")).toBe(false);
      expect(envFallbackRes.findings.some((f) => f.ruleId === "UND110")).toBe(false);
      // Unrelated statically verified consumer still emits genuine UND100!
      expect(
        envFallbackRes.findings.some((f) => f.ruleId === "UND100" && f.expected === "GET /api/v1/definitely-missing")
      ).toBe(true);
      // Confirm env-fallback consumers neither became known routes nor formed confident matcher pairs
      const envObsIds = new Set(
        envFallbackRes.observations
          .filter((o) => o.endpoint.baseUrlState === "inferred")
          .map((o) => o.id)
      );
      expect(envObsIds.size).toBe(4);
      for (const obs of envFallbackRes.observations.filter((o) => envObsIds.has(o.id))) {
        expect(obs.endpoint.path.state).toBe("dynamic");
        expect(obs.endpoint.method.state).toBe("known");
        expect(obs.endpoint.relativePath?.state).toBe("known");
        expect(obs.endpoint.fallbackCandidate?.state).toBe("known");
      }
      expect(
        envFallbackRes.relationships.some(
          (r) => r.consumerId && envObsIds.has(r.consumerId) && r.matchKind !== "unmatched"
        )
      ).toBe(false);
    });

    it("Env Fallback Consistency: inline, constant, and transformed cross-module wrappers all preserve identical uncertainty semantics", async () => {
      const res = await runWorkspace([
        makeDoc(
          "client/config.ts",
          `
          export const CONST_ENV = import.meta.env.VITE_API_URL ?? "/api/v1";
          export const TRANSFORMED_ENV = (process.env.API_URL || "/api/v1/").replace(/\\/+$/, "");
          `
        ),
        makeDoc(
          "client/wrapper.ts",
          `
          import { TRANSFORMED_ENV } from "./config";
          export const wrappedReq = (path: string, init?: RequestInit) =>
            fetch(\`\${TRANSFORMED_ENV}\${path}\`, init);
          `
        ),
        makeDoc(
          "client/all-forms.ts",
          `
          import axios from "axios";
          import { CONST_ENV } from "./config";
          import { wrappedReq } from "./wrapper";

          const inlineAxios = axios.create({ baseURL: import.meta.env.VITE_API_URL ?? "/api/v1" });
          const constAxios = axios.create({ baseURL: CONST_ENV });

          export const form1InlineAxios = () => inlineAxios.get("/inline-axios");
          export const form1InlineFetch = () => fetch(\`\${process.env.API_URL || "/api/v1"}/inline-fetch\`);
          export const form2ConstAxios = () => constAxios.post("/const-axios", { ok: true });
          export const form2ConstFetch = () => fetch(\`\${CONST_ENV}/const-fetch\`);
          export const form3TransformedWrapper = () => wrappedReq("/transformed-wrapped");
          `
        )
      ]);

      expect(res.complete).toBe(false);
      const envConsumers = res.observations.filter((o) => o.role === "consumer");
      expect(envConsumers).toHaveLength(5);

      for (const obs of envConsumers) {
        expect(obs.endpoint.method.state).toBe("known");
        expect(obs.endpoint.path.state).toBe("dynamic");
        expect(obs.endpoint.baseUrlState).toBe("inferred");
        expect(obs.endpoint.relativePath?.state).toBe("known");
        expect(obs.endpoint.fallbackCandidate?.state).toBe("known");
        expect(
          obs.limitations.some(
            (w) =>
              w.code === "DYNAMIC_ROUTE" &&
              w.affectsCompleteness === true &&
              w.scope === "consumer" &&
              w.targetDimension === "route" &&
              w.reasonCode === "env-fallback"
          )
        ).toBe(true);
      }

      const candidateRoutes = envConsumers.map((o) =>
        o.endpoint.fallbackCandidate?.state === "known" ? o.endpoint.fallbackCandidate.value.rawPath : ""
      );
      expect(candidateRoutes).toContain("/api/v1/inline-axios");
      expect(candidateRoutes).toContain("/api/v1/inline-fetch");
      expect(candidateRoutes).toContain("/api/v1/const-axios");
      expect(candidateRoutes).toContain("/api/v1/const-fetch");
      expect(candidateRoutes).toContain("/api/v1/transformed-wrapped");
    });

    it("BUG-03: classifies file failure scope from source evidence instead of misleading directory names", async () => {
      // Express file placed in src/api/ with syntax error breaks backendCompleteness, NOT only consumerCompleteness
      const apiDirExpressRes = await runWorkspace([
        makeDoc(
          "src/api/users.ts",
          `import { Router } from "express"; export const r = Router(); const bad = ;`
        ),
        makeDoc("client/app.ts", `export const getUsers = () => fetch("/api/v1/users");`)
      ]);
      expect(
        apiDirExpressRes.warnings.find((w) => w.source?.uri.includes("src/api/users.ts"))?.scope
      ).toBe("provider");
      expect(apiDirExpressRes.findings.some((f) => f.ruleId === "UND100")).toBe(false);

      // Ambiguous broken file in services/ stays workspace-scoped (both incomplete)
      const sharedServicesRes = await runWorkspace([
        makeDoc("services/shared.ts", `export const broken = ;`),
        makeDoc(
          "server/app.ts",
          `import express from "express"; const app = express(); app.get("/api/v1/ping", (_req, res) => res.json({}));`
        )
      ]);
      expect(
        sharedServicesRes.warnings.find((w) => w.source?.uri.includes("services/shared.ts"))?.scope
      ).toBe("workspace");
      expect(sharedServicesRes.findings.some((f) => f.ruleId === "UND110")).toBe(false);

      // Client file placed in server/ containing fetch() breaks consumerCompleteness (source beats dir)
      const fetchInServerDirRes = await runWorkspace([
        makeDoc("server/client-helper.ts", `export const badFetch = () => fetch("/api/v1/a", ;`),
        makeDoc(
          "server/app.ts",
          `import express from "express"; const app = express(); app.get("/api/v1/ok", (_req, res) => res.json({}));`
        )
      ]);
      expect(
        fetchInServerDirRes.warnings.find((w) => w.source?.uri.includes("server/client-helper.ts"))?.scope
      ).toBe("consumer");
      expect(fetchInServerDirRes.findings.some((f) => f.ruleId === "UND110")).toBe(false);
    });

    it("BUG-04: rejects mutable let/var and mutated const spread objects in axios.create while honoring overriding explicit keys", async () => {
      const res = await runWorkspace([
        makeDoc(
          "client/spread-mutability.ts",
          `
          import axios from "axios";

          let letDefaults = { baseURL: "/api/v1" };
          var varDefaults = { baseURL: "/api/v1" };
          const mutatedConst = { baseURL: "/api/v1" };
          mutatedConst.baseURL = "/api/v2";

          const letApi = axios.create({ ...letDefaults });
          const varApi = axios.create({ ...varDefaults });
          const mutatedApi = axios.create({ ...mutatedConst });
          const overriddenLetApi = axios.create({ ...letDefaults, baseURL: "/api/v3" });

          export const cLet = () => letApi.get("/from-let");
          export const cVar = () => varApi.get("/from-var");
          export const cMut = () => mutatedApi.get("/from-mut");
          export const cOverride = () => overriddenLetApi.get("/from-override");
          `
        )
      ]);

      const byRelPath = (suffix: string) =>
        res.observations.find(
          (o) =>
            (o.endpoint.relativePath?.state === "known" && o.endpoint.relativePath.value.rawPath === suffix) ||
            (o.endpoint.path.state === "known" && o.endpoint.path.value.rawPath.endsWith(suffix))
        );

      expect(byRelPath("/from-let")?.endpoint.path.state).toBe("dynamic");
      expect(byRelPath("/from-var")?.endpoint.path.state).toBe("dynamic");
      expect(byRelPath("/from-mut")?.endpoint.path.state).toBe("dynamic");
      expect(byRelPath("/from-override")?.endpoint.path.state).toBe("known");
      if (byRelPath("/from-override")?.endpoint.path.state === "known") {
        expect(byRelPath("/from-override")!.endpoint.path.value.rawPath).toBe("/api/v3/from-override");
      }
    });

    it("BUG-05: supports CommonJS Axios client exports/re-exports and blocks false matches on local/imported/unresolved api identifiers", async () => {
      const res = await runWorkspace([
        makeDoc(
          "client/cjs-base.js",
          `
          const axios = require("axios");
          const v1 = axios.create({ baseURL: "/api/v1" });
          const v2 = axios.create({ baseURL: "/api/v2" });
          module.exports = v1;
          `
        ),
        makeDoc(
          "client/cjs-reexport.js",
          `
          const axios = require("axios");
          const base = require("./cjs-base");
          exports.v2 = axios.create({ baseURL: "/api/v2" });
          exports.primary = base;
          `
        ),
        makeDoc(
          "client/cjs-obj.js",
          `
          const axios = require("axios");
          const objApi = axios.create({ baseURL: "/api/v3" });
          module.exports = { objApi };
          `
        ),
        makeDoc(
          "client/non-axios-helper.ts",
          `
          export const api = { get: (x: string) => x };
          `
        ),
        makeDoc(
          "client/cjs-consumer.js",
          `
          const baseApi = require("./cjs-base");
          const { v2, primary } = require("./cjs-reexport");
          const { objApi } = require("./cjs-obj");
          const directMember = require("./cjs-reexport").v2;

          exports.run = () => {
            baseApi.get("/items");
            v2.get("/items2");
            primary.get("/items-reexport");
            objApi.get("/items-obj");
            directMember.get("/items-member");
          };
          `
        ),
        makeDoc(
          "client/api-guards.ts",
          `
          import { api as fakeImported } from "./non-axios-helper";
          const localNonAxios = () => {
            const api = { get: (x: string) => x };
            return api.get("/should-not-emit");
          };
          export { fakeImported, localNonAxios };
          `
        ),
        makeDoc(
          "client/imported-non-axios.ts",
          `
          import { api } from "./non-axios-helper";
          export const nope = () => api.get("/imported-non-axios");
          `
        ),
        makeDoc(
          "client/unresolved-api.ts",
          `
          import { api } from "./does-not-exist";
          export const unknownBase = () => api.get("/unknown-items");
          `
        )
      ]);

      const knownPaths = res.observations
        .filter((o) => o.role === "consumer" && o.endpoint.path.state === "known")
        .map((o) => o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : "");

      expect(knownPaths).toContain("/api/v1/items");
      expect(knownPaths).toContain("/api/v2/items2");
      expect(knownPaths).toContain("/api/v1/items-reexport");
      expect(knownPaths).toContain("/api/v3/items-obj");
      expect(knownPaths).toContain("/api/v2/items-member");
      expect(knownPaths).not.toContain("/should-not-emit");
      expect(knownPaths).not.toContain("/imported-non-axios");
      expect(knownPaths).not.toContain("/unknown-items");

      const unknownObs = res.observations.find((o) =>
        o.source.some((s) => s.uri.includes("unresolved-api.ts"))
      );
      expect(unknownObs?.endpoint.path.state).toBe("dynamic");
      expect(unknownObs?.endpoint.baseUrlState).toBe("unknown");
      expect(unknownObs?.endpoint.relativePath?.state).toBe("known");
    });
  });

  // =========================================================================
  // Section H: Final Correctness Follow-up (Empty Env Fallbacks & Aliased Axios Mutations)
  // =========================================================================
  describe("H. Final Correctness Follow-up: Empty Fallbacks & Aliased Axios Mutations", () => {
    it("Empty env fallbacks (|| \"\", ?? \"\") and unresolved runtime env values remain dynamic while static bases and explicit routes stay resolvable", async () => {
      const res = await runWorkspace([
        makeDoc(
          "client/empty-fallbacks.ts",
          `
          const API_OR_EMPTY = process.env.API_URL || "";
          const API_NULLISH_EMPTY = import.meta.env.VITE_API_URL ?? "";
          const API_ENV_PATH = process.env.API_URL || "/api/v2";
          const API_ABS_ENV = import.meta.env.VITE_API_URL ?? "https://api.example.com/api/v2";
          const STATIC_BASE = "https://static.example.com/api/v1";

          export const c1 = () => fetch(\`\${API_OR_EMPTY}/api/transactions\`);
          export const c2 = () => fetch(\`\${API_NULLISH_EMPTY}/api/transactions\`);
          export const c3 = () => fetch(\`\${API_ENV_PATH}/items\`);
          export const c4 = () => fetch(\`\${API_ABS_ENV}/items\`);
          export const c5 = () => fetch(\`\${STATIC_BASE}/verified\`);
          export const c6 = () => fetch("/api/v1/explicit-missing");
          `
        ),
        makeDoc(
          "server/app.ts",
          `
          import express from "express";
          const app = express();
          app.get("/api/v1/verified", (_req, res) => res.json({ ok: true }));
          app.get("/api/transactions", (_req, res) => res.json([]));
          app.get("/api/v2/items", (_req, res) => res.json([]));
          `
        )
      ]);

      expect(res.complete).toBe(false);

      const obsFor = (fnName: string) =>
        res.observations.find((o) => {
          const lineUri = o.source[0]?.uri;
          return lineUri?.includes("empty-fallbacks.ts") && o.id.includes(fnName);
        });

      const byExportOrder = res.observations.filter((o) => o.role === "consumer");
      expect(byExportOrder).toHaveLength(6);

      // c1..c4 all depend on runtime environment fallbacks -> must remain dynamic with preserved relativePath & fallbackCandidate
      for (const idx of [0, 1, 2, 3]) {
        const obs = byExportOrder[idx];
        expect(obs.endpoint.path.state).toBe("dynamic");
        expect(obs.endpoint.method.state).toBe("known");
        expect(obs.endpoint.relativePath?.state).toBe("known");
        expect(obs.endpoint.fallbackCandidate?.state).toBe("known");
        expect(obs.endpoint.baseUrlState).toBe("inferred");
        expect(
          obs.limitations.some(
            (w) =>
              w.code === "DYNAMIC_ROUTE" &&
              w.affectsCompleteness === true &&
              w.scope === "consumer" &&
              w.reasonCode === "env-fallback"
          )
        ).toBe(true);
      }
      expect(byExportOrder[0].endpoint.relativePath?.value?.rawPath).toBe("/api/transactions");
      expect(byExportOrder[1].endpoint.relativePath?.value?.rawPath).toBe("/api/transactions");
      expect(byExportOrder[2].endpoint.relativePath?.value?.rawPath).toBe("/items");
      expect(byExportOrder[2].endpoint.fallbackCandidate?.value?.rawPath).toBe("/api/v2/items");
      expect(byExportOrder[3].endpoint.relativePath?.value?.rawPath).toBe("/items");
      expect(byExportOrder[3].endpoint.fallbackCandidate?.value?.rawPath).toBe("/api/v2/items");

      // c5 (static literal base URL) and c6 (explicit route without runtime base) stay known & match/detect cleanly
      expect(byExportOrder[4].endpoint.path.state).toBe("known");
      expect(byExportOrder[4].endpoint.path.value?.rawPath).toBe("/api/v1/verified");
      expect(byExportOrder[5].endpoint.path.state).toBe("known");
      expect(byExportOrder[5].endpoint.path.value?.rawPath).toBe("/api/v1/explicit-missing");

      expect(
        res.findings.some(
          (f) => f.ruleId === "UND100" && f.expected === "GET /api/v1/explicit-missing"
        )
      ).toBe(true);
      // Incomplete consumer scope suppresses UND110 without suppressing verified UND100
      expect(res.findings.some((f) => f.ruleId === "UND110")).toBe(false);
      // c5 exact match emits zero findings on /api/v1/verified
      expect(
        res.findings.some((f) => f.expected?.includes("/api/v1/verified"))
      ).toBe(false);
      void obsFor;
    });

    it("Axios spread mutation via aliases, compound assignment, Object.assign, Reflect.set, Object.defineProperty, immutable objects, and overrides", async () => {
      const res = await runWorkspace([
        makeDoc(
          "client/alias-mutations.ts",
          `
          import axios from "axios";

          // 1. Direct alias mutation
          const config = { baseURL: "/api/v1" };
          const alias = config;
          alias.baseURL = "/api/v2";
          const aliasedClient = axios.create({ ...config });

          // 2. Multiple chained aliases
          const rootCfg = { baseURL: "/api/v1" };
          const a1 = rootCfg;
          const a2 = a1;
          a2["baseURL"] = "/api/v2";
          const multiAliasClient = axios.create({ ...rootCfg });

          // 3. Compound assignment via alias
          const compCfg = { baseURL: "/api/v1" };
          const compAlias = compCfg;
          compAlias.baseURL += "/extra";
          const compClient = axios.create({ ...compCfg });

          // 4. Object.assign via alias
          const assignCfg = { baseURL: "/api/v1" };
          const assignAlias = assignCfg;
          Object.assign(assignAlias, { baseURL: "/api/v2" });
          const assignClient = axios.create({ ...assignCfg });

          // 5. Reflect.set via alias
          const reflectCfg = { baseURL: "/api/v1" };
          const reflectAlias = reflectCfg;
          Reflect.set(reflectAlias, "baseURL", "/api/v2");
          const reflectClient = axios.create({ ...reflectCfg });

          // 6. Object.defineProperty via alias
          const defCfg = { baseURL: "/api/v1" };
          const defAlias = defCfg;
          Object.defineProperty(defAlias, "baseURL", { value: "/api/v2" });
          const defClient = axios.create({ ...defCfg });

          // 7. Unmodified immutable object (copied with Object.assign({}, immutCfg) does not mutate immutCfg)
          const immutCfg = { baseURL: "/api/v1" };
          const safeCopy = Object.assign({}, immutCfg);
          const immutClient = axios.create({ ...immutCfg });

          // 8. Explicit later baseURL override after mutated spread still resolves cleanly
          const overriddenClient = axios.create({ ...config, baseURL: "/api/v3" });

          export const r1 = () => aliasedClient.get("/users");
          export const r2 = () => multiAliasClient.get("/multi");
          export const r3 = () => compClient.get("/comp");
          export const r4 = () => assignClient.get("/assign");
          export const r5 = () => reflectClient.get("/reflect");
          export const r6 = () => defClient.get("/def");
          export const r7 = () => immutClient.get("/immut");
          export const r8 = () => overriddenClient.get("/overridden");
          export { safeCopy };
          `
        )
      ]);

      const bySuffix = (suffix: string) =>
        res.observations.find(
          (o) =>
            (o.endpoint.relativePath?.state === "known" && o.endpoint.relativePath.value.rawPath === suffix) ||
            (o.endpoint.path.state === "known" && o.endpoint.path.value.rawPath.endsWith(suffix))
        );

      for (const dynSuffix of ["/users", "/multi", "/comp", "/assign", "/reflect", "/def"]) {
        const obs = bySuffix(dynSuffix);
        expect(obs?.endpoint.path.state).toBe("dynamic");
        expect(obs?.endpoint.baseUrlState).toBe("dynamic");
        expect(obs?.endpoint.relativePath?.value?.rawPath).toBe(dynSuffix);
        expect(
          res.observations.some(
            (o) =>
              o.endpoint.path.state === "known" &&
              o.endpoint.path.value?.rawPath === `/api/v1${dynSuffix}`
          )
        ).toBe(false);
      }

      const immutObs = bySuffix("/immut");
      expect(immutObs?.endpoint.path.state).toBe("known");
      expect(immutObs?.endpoint.path.value?.rawPath).toBe("/api/v1/immut");

      const overriddenObs = bySuffix("/overridden");
      expect(overriddenObs?.endpoint.path.state).toBe("known");
      expect(overriddenObs?.endpoint.path.value?.rawPath).toBe("/api/v3/overridden");
    });
  });
});
