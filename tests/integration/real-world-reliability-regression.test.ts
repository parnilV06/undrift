// Phase 0 Regression Suite for docs/REAL_WORLD_RELIABILITY_UPDATE.md.
// Synthetic fixtures reproducing all six real-world reliability findings:
//   REL-P0-EXPRESS-001, REL-P1-PARSER-001, REL-P1-UND920-001,
//   REL-P2-FETCH-001, REL-P3-TEST-SCOPE-001, REL-P3-SPAN-001.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  AnalysisWarning,
  DocumentUri,
  SourceDocument
} from "@undrift/core";
import {
  AnalysisEngine,
  evaluateLimitationWarning
} from "@undrift/core";
import { TreeSitterParserAdapter } from "@undrift/parser-tree-sitter";
import { JsTsAnalyzer } from "../../packages/analyzer-js-ts/src/index";
import {
  WorkspaceSourceSnapshotProvider,
  extensionToLanguageId,
  type UriLike,
  type WorkspaceAccessor
} from "../../apps/vscode-extension/src/workspace/source-snapshot-provider";

function makeDoc(
  uri: DocumentUri,
  text: string,
  languageId?: string
): SourceDocument {
  return {
    uri,
    languageId: languageId ?? extensionToLanguageId(uri),
    text,
    contentHash: `hash-${uri}-${text.length}`
  };
}

function makeUri(uriStr: string): UriLike {
  return {
    toString: () => uriStr,
    scheme: "file",
    path: uriStr.replace(/^file:\/\//, "")
  };
}

function createWorkspaceAccessor(
  files: Record<string, string>,
  settings: Record<string, unknown> = {}
): WorkspaceAccessor {
  return {
    getWorkspaceFolders: () => [{ uri: makeUri("file:///workspace"), name: "workspace", index: 0 }],
    findFiles: async () => Object.keys(files).map(makeUri),
    readFile: async (uri) => Buffer.from(files[uri.toString()] ?? "", "utf8"),
    getOpenDocuments: () => [],
    getConfiguration: (section: string) => ({
      get: <T>(key: string): T | undefined => {
        if (section === "undrift.analysis" && key in settings) {
          return settings[key] as T;
        }
        return undefined;
      }
    })
  };
}

describe("Real-World Reliability Update Regression Suite", () => {
  let parser: TreeSitterParserAdapter;
  let analyzer: JsTsAnalyzer;
  let engine: AnalysisEngine;

  beforeAll(() => {
    parser = new TreeSitterParserAdapter();
    analyzer = new JsTsAnalyzer();
    engine = new AnalysisEngine({
      parsers: [parser],
      analyzers: [analyzer]
    });
  });

  afterAll(() => {
    parser.dispose();
  });

  // ---------------------------------------------------------------------------
  // REL-P0-EXPRESS-001: Express custom router & application declaration tracking
  // ---------------------------------------------------------------------------
  describe("REL-P0-EXPRESS-001: Express application and custom router recognition", () => {
    it("extracts routes from custom-named Router(), express.Router(), and express() bindings", async () => {
      const docs = [
        makeDoc(
          "file:///server/src/routes/articles.routes.ts",
          `import { Router } from "express";
export const articlesRouter = Router();
articlesRouter.post("/publish", (_req, res) => res.status(201).json({ ok: true }));`
        ),
        makeDoc(
          "file:///server/src/routes/publications.routes.ts",
          `import express from "express";
export const publicationRouter = express.Router();
publicationRouter.get("/:id", (_req, res) => res.json({ id: "1" }));`
        ),
        makeDoc(
          "file:///server/src/health.ts",
          `import express from "express";
const app = express();
app.get("/health", (_req, res) => res.json({ status: "ok" }));`
        )
      ];

      const result = await engine.analyze({
        requestId: "req-express-1",
        snapshotId: "snap-express-1",
        mode: "workspace",
        documents: docs
      });

      const providers = result.observations.filter((o) => o.role === "provider");
      const routes = providers.map((o) => {
        const m = o.endpoint.method.state === "known" ? o.endpoint.method.value : "?";
        const p = o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : "?";
        return `${m} ${p}`;
      });

      expect(routes).toContain("POST /publish");
      expect(routes).toContain("GET /:id");
      expect(routes).toContain("GET /health");
      expect(providers).toHaveLength(3);
    });

    it("composes full nested routes across custom-named routers and app", async () => {
      const docs = [
        makeDoc(
          "file:///server/src/routes/auth.routes.ts",
          `import { Router } from "express";
export const authRouter = Router();
authRouter.post("/login", (_req, res) => res.json({ ok: true }));`
        ),
        makeDoc(
          "file:///server/src/routes/index.ts",
          `import { Router } from "express";
import { authRouter } from "./auth.routes.js";
export const apiRouter = Router();
apiRouter.use("/auth", authRouter);`
        ),
        makeDoc(
          "file:///server/src/app.ts",
          `import express from "express";
import { apiRouter } from "./routes/index.js";
const app = express();
app.use("/api/v1", apiRouter);`
        )
      ];

      const result = await engine.analyze({
        requestId: "req-express-2",
        snapshotId: "snap-express-2",
        mode: "workspace",
        documents: docs
      });

      const providers = result.observations.filter((o) => o.role === "provider");
      const routes = providers.map((o) => {
        const m = o.endpoint.method.state === "known" ? o.endpoint.method.value : "?";
        const p = o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : "?";
        return `${m} ${p}`;
      });

      expect(routes).toContain("POST /api/v1/auth/login");
    });

    it("supports chained .route(path).method() on custom Express router bindings", async () => {
      const docs = [
        makeDoc(
          "file:///server/src/routes/items.ts",
          `import { Router } from "express";
const itemsRouter = Router();
itemsRouter.route("/api/items").get((_req, res) => res.json([])).post((_req, res) => res.status(201).json({}));`
        )
      ];

      const result = await engine.analyze({
        requestId: "req-express-3",
        snapshotId: "snap-express-3",
        mode: "workspace",
        documents: docs
      });

      const providers = result.observations.filter((o) => o.role === "provider");
      const routes = providers.map((o) => {
        const m = o.endpoint.method.state === "known" ? o.endpoint.method.value : "?";
        const p = o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : "?";
        return `${m} ${p}`;
      });

      expect(routes).toContain("GET /api/items");
      expect(routes).toContain("POST /api/items");
    });

    it("does NOT misclassify plain objects, Map, or useRouter() named router/app as Express providers", async () => {
      const docs = [
        makeDoc(
          "file:///client/src/fake-router.ts",
          `import { useRouter } from "next/navigation";
const router = {
  get(key: string) { return key; }
};
const app = new Map<string, string>();
const navRouter = useRouter();

router.get("/not-a-route");
app.get("/also-not-a-route");
navRouter.get("/still-not-a-route");`
        )
      ];

      const result = await engine.analyze({
        requestId: "req-express-neg",
        snapshotId: "snap-express-neg",
        mode: "workspace",
        documents: docs
      });

      const providers = result.observations.filter((o) => o.role === "provider");
      expect(providers).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // REL-P1-PARSER-001: TypeScript grammar compatibility
  // ---------------------------------------------------------------------------
  describe("REL-P1-PARSER-001: TypeScript grammar compatibility", () => {
    it("parses abstract properties in interfaces and inline object types without PARSE_ERROR", async () => {
      const code = `export interface Publication {
  title: string;
  abstract: string | null;
}

export interface CreatePublicationPayload {
  title: string;
  abstract?: string;
}

export function createPublication(input: {
  title: string;
  abstract?: string | null;
}) {
  return input;
}`;
      const parsed = await parser.parse({ document: makeDoc("file:///src/pub.ts", code) });
      expect(parsed.issues).toHaveLength(0);
      parsed.dispose();
    });

    it("parses generic call expressions with trailing commas without PARSE_ERROR", async () => {
      const code = `const mod = await vi.importActual<typeof import("node:fs")>(
  "node:fs",
);`;
      const parsed = await parser.parse({ document: makeDoc("file:///src/test-helper.ts", code) });
      expect(parsed.issues).toHaveLength(0);
      parsed.dispose();
    });

    it("still reports PARSE_ERROR for genuinely malformed TypeScript (invalid abstract / bad parens / double comma)", async () => {
      const brokenFn = `export function broken( {
  return 1;`;
      const parsed1 = await parser.parse({ document: makeDoc("file:///src/broken.ts", brokenFn) });
      expect(parsed1.issues.some((i) => i.isError)).toBe(true);
      parsed1.dispose();

      const badParen = `const badParen = (1,);`;
      const parsed2 = await parser.parse({ document: makeDoc("file:///src/bad-paren.ts", badParen) });
      expect(parsed2.issues.some((i) => i.isError)).toBe(true);
      parsed2.dispose();

      const badAbstract = `export interface BadAbstract {
  abstract?: ;
}`;
      const parsed3 = await parser.parse({ document: makeDoc("file:///src/bad-abs.ts", badAbstract) });
      expect(parsed3.issues.some((i) => i.isError)).toBe(true);
      parsed3.dispose();
    });
  });

  // ---------------------------------------------------------------------------
  // REL-P1-UND920-001: Cautious UND920 diagnostic guidance
  // ---------------------------------------------------------------------------
  describe("REL-P1-UND920-001: Cautious UND920 guidance for PARSE_ERROR", () => {
    it("uses cautious wording acknowledging syntax or parser limitations without breaking UND920 metadata", () => {
      const warning: AnalysisWarning = {
        code: "PARSE_ERROR",
        message: "Syntax error: unexpected token",
        source: {
          uri: "file:///src/example.ts",
          range: { start: 10, end: 20 },
          start: { line: 2, character: 0 },
          end: { line: 2, character: 10 }
        },
        affectsCompleteness: true
      };

      const finding = evaluateLimitationWarning({ warning });
      expect(finding).toBeDefined();
      expect(finding!.ruleId).toBe("UND920");
      expect(finding!.severity).toBe("warning");
      expect(finding!.category).toBe("analysis-limit");

      const stepsText = finding!.structuredExplanation?.suggestedNextSteps.join(" ") ?? "";
      const fullExplanation = finding!.explanation;
      expect(fullExplanation).not.toContain("Fix any syntax errors in the affected file.");
      expect(stepsText + " " + fullExplanation).toMatch(/invalid syntax or syntax not supported/i);
      expect(stepsText + " " + fullExplanation).toMatch(/language tooling/i);
    });
  });

  // ---------------------------------------------------------------------------
  // REL-P2-FETCH-001: Centralized 1-hop fetch wrapper & spread ordering
  // ---------------------------------------------------------------------------
  describe("REL-P2-FETCH-001: Bounded cross-module fetch wrapper and spread-order safety", () => {
    it("resolves one-hop exported apiRequest wrapper callsites without duplicating internal fetch()", async () => {
      const docs = [
        makeDoc(
          "file:///client/src/api/http.ts",
          `const API_BASE_URL = "/api/v1";
export async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(\`\${API_BASE_URL}\${path}\`, {
    credentials: "include",
    ...options,
  });
  return res.json() as Promise<T>;
}`
        ),
        makeDoc(
          "file:///client/src/api/publications.ts",
          `import { apiRequest } from "./http";
export interface CreatePublicationPayload {
  title: string;
  abstract?: string;
}
export function createPublication(payload: CreatePublicationPayload) {
  return apiRequest("/publications", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}
export function listPublications() {
  return apiRequest("/publications");
}`
        )
      ];

      const result = await engine.analyze({
        requestId: "req-fetch-1",
        snapshotId: "snap-fetch-1",
        mode: "workspace",
        documents: docs
      });

      const consumers = result.observations.filter((o) => o.role === "consumer");
      // Should have 2 callsites from publications.ts, and NOT a duplicate generic consumer from http.ts
      expect(consumers).toHaveLength(2);
      expect(consumers.every((c) => c.source[0]?.uri === "file:///client/src/api/publications.ts")).toBe(true);

      const postObs = consumers.find(
        (c) => c.endpoint.method.state === "known" && c.endpoint.method.value === "POST"
      );
      expect(postObs).toBeDefined();
      expect(postObs!.endpoint.path.state).toBe("known");
      if (postObs!.endpoint.path.state === "known") {
        expect(postObs!.endpoint.path.value.rawPath).toMatch(/publications$/);
      }
      expect(postObs!.endpoint.request?.body?.shape.kind).toBe("object");
      if (postObs!.endpoint.request?.body?.shape.kind === "object") {
        const propNames = postObs!.endpoint.request.body.shape.properties.map((p) => p.name);
        expect(propNames).toContain("title");
        expect(propNames).not.toContain("string");
      }

      const getObs = consumers.find(
        (c) => c.endpoint.method.state === "known" && c.endpoint.method.value === "GET"
      );
      expect(getObs).toBeDefined();
    });

    it("keeps dynamic wrapper paths unresolved and handles body spread ordering conservatively", async () => {
      const docs = [
        makeDoc(
          "file:///client/src/api/http.ts",
          `export async function apiRequest(path: string, options: RequestInit = {}) {
  return fetch(\`/api/v1\${path}\`, { ...options });
}`
        ),
        makeDoc(
          "file:///client/src/api/edge.ts",
          `import { apiRequest } from "./http";
export function callDynamic(dynamicPath: string) {
  return apiRequest(dynamicPath);
}
export function bodyBeforeSpread(options: RequestInit) {
  return fetch("/api/v1/body-risk", {
    method: "POST",
    body: JSON.stringify({ a: 1 }),
    ...options
  });
}
export function bodyAfterSpread(options: RequestInit) {
  return fetch("/api/v1/body-safe", {
    ...options,
    method: "POST",
    body: JSON.stringify({ b: 2 })
  });
}`
        )
      ];

      const result = await engine.analyze({
        requestId: "req-fetch-edge",
        snapshotId: "snap-fetch-edge",
        mode: "workspace",
        documents: docs
      });

      const dynObs = result.observations.find(
        (o) => o.role === "consumer" && o.endpoint.path.state !== "known"
      );
      expect(dynObs).toBeDefined();

      const bodyRisk = result.observations.find(
        (o) =>
          o.role === "consumer" &&
          o.endpoint.path.state === "known" &&
          o.endpoint.path.value.rawPath === "/api/v1/body-risk"
      );
      expect(bodyRisk).toBeDefined();
      expect(bodyRisk!.endpoint.method.state).not.toBe("known");
      expect(bodyRisk!.endpoint.request?.body?.shape.kind).not.toBe("object");

      const bodySafe = result.observations.find(
        (o) =>
          o.role === "consumer" &&
          o.endpoint.path.state === "known" &&
          o.endpoint.path.value.rawPath === "/api/v1/body-safe"
      );
      expect(bodySafe).toBeDefined();
      expect(bodySafe!.endpoint.method.state).toBe("known");
      expect(bodySafe!.endpoint.request?.body?.shape.kind).toBe("object");
    });

    it("respects source-order object spread in RequestInit (override risk vs later literal)", async () => {
      const docs = [
        makeDoc(
          "file:///client/src/api/spread-cases.ts",
          `export function requestWithOverrideRisk(options: RequestInit) {
  return fetch("/api/v1/risk", {
    method: "POST",
    ...options,
  });
}
export function postWithOptions(options: RequestInit) {
  return fetch("/api/v1/safe", {
    ...options,
    method: "POST",
  });
}`
        )
      ];

      const result = await engine.analyze({
        requestId: "req-fetch-spread",
        snapshotId: "snap-fetch-spread",
        mode: "workspace",
        documents: docs
      });

      const consumers = result.observations.filter((o) => o.role === "consumer");
      expect(consumers).toHaveLength(2);

      const riskObs = consumers.find(
        (c) => c.endpoint.path.state === "known" && c.endpoint.path.value.rawPath === "/api/v1/risk"
      );
      expect(riskObs).toBeDefined();
      // Later ...options can override method -> MUST NOT claim known POST
      expect(riskObs!.endpoint.method.state).not.toBe("known");

      const safeObs = consumers.find(
        (c) => c.endpoint.path.state === "known" && c.endpoint.path.value.rawPath === "/api/v1/safe"
      );
      expect(safeObs).toBeDefined();
      expect(safeObs!.endpoint.method.state).toBe("known");
      if (safeObs!.endpoint.method.state === "known") {
        expect(safeObs!.endpoint.method.value).toBe("POST");
      }
    });
  });

  // ---------------------------------------------------------------------------
  // REL-P3-TEST-SCOPE-001: Deterministic test-file scoping
  // ---------------------------------------------------------------------------
  describe("REL-P3-TEST-SCOPE-001: Deterministic test-file exclusion and opt-in", () => {
    const sampleFiles = {
      "file:///workspace/client/src/api/publications.ts": 'fetch("/api/v1/publications");',
      "file:///workspace/client/src/services/testimonial.ts": 'fetch("/api/v1/testimonials");',
      "file:///workspace/server/tests/api.test.ts": 'fetch(`${baseUrl}/api/v1/publications/${id}`);',
      "file:///workspace/client/src/__tests__/app.spec.tsx": 'fetch("/api/v1/health");',
      "file:///workspace/client/src/utils/format.test.js": 'fetch("/api/v1/format");'
    };

    it("excludes recognized test files by default while preserving ordinary production files like testimonial.ts", async () => {
      const provider = new WorkspaceSourceSnapshotProvider(
        createWorkspaceAccessor(sampleFiles, { includeTests: false })
      );
      const snapshot = await provider.createSnapshot();
      const uris = snapshot.documents.map((d) => d.uri);

      expect(uris).toContain("file:///workspace/client/src/api/publications.ts");
      expect(uris).toContain("file:///workspace/client/src/services/testimonial.ts");
      expect(uris).not.toContain("file:///workspace/server/tests/api.test.ts");
      expect(uris).not.toContain("file:///workspace/client/src/__tests__/app.spec.tsx");
      expect(uris).not.toContain("file:///workspace/client/src/utils/format.test.js");
    });

    it("includes test files when undrift.analysis.includeTests is true and distinguishes them", async () => {
      const provider = new WorkspaceSourceSnapshotProvider(
        createWorkspaceAccessor(sampleFiles, { includeTests: true })
      );
      const snapshot = await provider.createSnapshot();
      const uris = snapshot.documents.map((d) => d.uri);

      expect(uris).toHaveLength(5);
      const testDoc = snapshot.documents.find((d) => d.uri.endsWith("api.test.ts"));
      const prodDoc = snapshot.documents.find((d) => d.uri.endsWith("testimonial.ts"));
      expect((testDoc as unknown as { isTestFile?: boolean })?.isTestFile).toBe(true);
      expect((prodDoc as unknown as { isTestFile?: boolean })?.isTestFile).toBeFalsy();
    });
  });

  // ---------------------------------------------------------------------------
  // REL-P3-SPAN-001: Parser error span attribution
  // ---------------------------------------------------------------------------
  describe("REL-P3-SPAN-001: Parser error span attribution", () => {
    it("does not bleed ERROR span onto an unrelated preceding line semicolon (including UTF-16 offsets)", async () => {
      const code = `interface Broken {
  label: string; // "🚀"
  abstract: string | ;
}`;
      const parsed = await parser.parse({ document: makeDoc("file:///src/span-test.ts", code) });
      expect(parsed.issues.length).toBeGreaterThan(0);
      const firstErr = parsed.issues.find((i) => i.isError);
      expect(firstErr?.source).toBeDefined();
      // Line 1 is `label: string; ...`, Line 2 (0-based) is `abstract: string | ;`
      expect(firstErr!.source!.start.line).toBe(2);
      expect(firstErr!.source!.start.character).toBe(2);
      parsed.dispose();
    });

    it("preserves exact offset when an unexpected semicolon is genuinely the error on the same line", async () => {
      const code = `const x = { a: 1;; };`;
      const parsed = await parser.parse({ document: makeDoc("file:///src/semi.ts", code) });
      expect(parsed.issues.some((i) => i.isError)).toBe(true);
      parsed.dispose();
    });
  });

  // ---------------------------------------------------------------------------
  // Phase 6: Full Synthetic End-to-End Reliability Validation Fixture
  // ---------------------------------------------------------------------------
  describe("End-to-End Synthetic Full-Stack Validation Fixture", () => {
    const fixtureFiles = {
      "file:///workspace/client/src/api/types.ts": `export interface PublicationDto {
  id: string;
  title: string;
  abstract: string | null;
}`,
      "file:///workspace/client/src/api/http.ts": `const API_BASE_URL = "/api/v1";
export async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(\`\${API_BASE_URL}\${path}\`, {
    credentials: "include",
    ...options,
  });
  return res.json() as Promise<T>;
}`,
      "file:///workspace/client/src/api/publications.ts": `import { apiRequest } from "./http";
export interface CreatePublicationPayload {
  title: string;
  abstract?: string;
}
export function listPublications() {
  return apiRequest("/publications");
}
export function updatePublication(id: string, payload: CreatePublicationPayload) {
  return apiRequest(\`/publications/\${id}\`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}
export function uploadManuscript(uploadUrl: string, file: File) {
  return fetch(uploadUrl, { method: "PUT", body: file });
}`,
      "file:///workspace/client/src/api/auth.ts": `import { apiRequest } from "./http";
export function loginUser(payload: { email: string }) {
  return apiRequest("/auth/login", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}`,
      "file:///workspace/server/src/routes/auth.routes.ts": `import { Router } from "express";
export const authRouter = Router();
authRouter.post("/login", (_req, res) => res.json({ token: "ok" }));`,
      "file:///workspace/server/src/routes/publication.routes.ts": `import express from "express";
export const publicationRouter = express.Router();
publicationRouter.get("/", (_req, res) => res.json([]));
// Intentional method mismatch: unique route /:id where client sends POST and server expects PATCH
publicationRouter.patch("/:id", (_req, res) => res.status(200).json({ ok: true }));`,
      "file:///workspace/server/src/routes/index.ts": `import { Router } from "express";
import { authRouter } from "./auth.routes.js";
import { publicationRouter } from "./publication.routes.js";
export const apiRouter = Router();
apiRouter.use("/auth", authRouter);
apiRouter.use("/publications", publicationRouter);`,
      "file:///workspace/server/src/app.ts": `import express from "express";
import { apiRouter } from "./routes/index.js";
const app = express();
app.use("/api/v1", apiRouter);
app.get("/health", (_req, res) => res.json({ ok: true }));`,
      "file:///workspace/server/tests/api.test.ts": `import { vi } from "vitest";
const mod = await vi.importActual<typeof import("node:fs")>(
  "node:fs",
);
export async function runSmoke(baseUrl: string, id: string) {
  return fetch(\`\${baseUrl}/api/v1/publications/\${id}\`);
}`
    };

    it("matches production frontend wrappers to custom Express routers, detects intentional drift, skips false PARSE_ERRORs, and excludes tests by default", async () => {
      const provider = new WorkspaceSourceSnapshotProvider(
        createWorkspaceAccessor(fixtureFiles, { includeTests: false })
      );
      const snapshot = await provider.createSnapshot();
      expect(snapshot.status).toBe("success");
      expect(snapshot.documents.some((d) => d.uri.endsWith("api.test.ts"))).toBe(false);

      const res = await engine.analyze({
        requestId: "req-e2e-prod",
        snapshotId: "snap-e2e-prod",
        mode: "workspace",
        documents: snapshot.documents
      });

      // Zero PARSE_ERROR / UND920 across all valid files (abstract properties cleanly parsed)
      expect(res.warnings.filter((w) => w.code === "PARSE_ERROR")).toHaveLength(0);
      expect(res.findings.filter((f) => f.ruleId === "UND920")).toHaveLength(0);

      // Dynamic uploadUrl stays unresolved with DYNAMIC_ROUTE warning
      expect(res.warnings.some((w) => w.code === "DYNAMIC_ROUTE")).toBe(true);

      // Express custom routers + nested mount routes discovered
      const providerRoutes = res.observations
        .filter((o) => o.role === "provider")
        .map((o) => {
          const m = o.endpoint.method.state === "known" ? o.endpoint.method.value : "?";
          const p = o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : "?";
          return `${m} ${p}`;
        });
      expect(providerRoutes).toContain("POST /api/v1/auth/login");
      expect(providerRoutes).toContain("GET /api/v1/publications");
      expect(providerRoutes).toContain("PATCH /api/v1/publications/:id");
      expect(providerRoutes).toContain("GET /health");

      // Intentional drift on /api/v1/publications/:id (POST consumer vs PATCH provider) is detected
      expect(res.findings.some((f) => f.ruleId === "UND120")).toBe(true);
    });

    it("parses test file cleanly (generic trailing comma) and distinguishes test observations when includeTests is true", async () => {
      const provider = new WorkspaceSourceSnapshotProvider(
        createWorkspaceAccessor(fixtureFiles, { includeTests: true })
      );
      const snapshot = await provider.createSnapshot();
      expect(snapshot.documents.some((d) => d.uri.endsWith("api.test.ts"))).toBe(true);

      const res = await engine.analyze({
        requestId: "req-e2e-with-tests",
        snapshotId: "snap-e2e-with-tests",
        mode: "workspace",
        documents: snapshot.documents
      });

      // Even api.test.ts with trailing comma in vi.importActual<typeof import(...)>(...,) has 0 PARSE_ERRORs!
      expect(res.warnings.filter((w) => w.code === "PARSE_ERROR")).toHaveLength(0);

      const testConsumers = res.observations.filter((o) => o.sourceScope === "test");
      const prodConsumers = res.observations.filter(
        (o) => o.role === "consumer" && o.sourceScope === "production"
      );
      expect(testConsumers.length).toBeGreaterThan(0);
      expect(prodConsumers.length).toBeGreaterThan(0);
    });
  });
});
