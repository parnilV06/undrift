// V1.1.0 workspace-aware Vite environment variable resolution regression suite.
// Covers env file parsing/precedence/modes/envDir, present/absent/unknown outcomes,
// cross-module Fetch/Axios wrappers, rule-level UND100/110/120/130 matching,
// incremental env changes through workspace discovery, and secret non-exposure.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AnalysisRequest, AnalysisResult, SourceDocument } from "@undrift/core";
import { AnalysisEngine } from "@undrift/core";
import { TreeSitterParserAdapter } from "@undrift/parser-tree-sitter";
import {
  JsTsAnalyzer,
  createWorkspaceEnvironmentResolver,
  expandEnvValues,
  parseDotenvContent
} from "../../packages/analyzer-js-ts/src/index";
import {
  WorkspaceSourceSnapshotProvider,
  type UriLike,
  type WorkspaceAccessor
} from "../../apps/vscode-extension/src/workspace/source-snapshot-provider";

const ROOT = "file:///workspace";

function makeDoc(uri: string, text: string, languageId = "typescript"): SourceDocument {
  return {
    uri,
    languageId,
    text,
    contentHash: `hash-${uri}-${text.length}`,
    isTestFile: false
  };
}

function configDoc(uri: string, text: string): SourceDocument {
  return makeDoc(uri, text, "plaintext");
}

function makeUri(uriStr: string): UriLike {
  return {
    toString: () => uriStr,
    scheme: "file",
    path: uriStr.replace(/^file:\/\//, "")
  };
}

function createAccessor(
  files: Record<string, string>,
  mutate?: (uri: UriLike) => void
): WorkspaceAccessor {
  const workspaceUri = makeUri(ROOT);
  return {
    getWorkspaceFolders: () => [{ uri: workspaceUri, name: "workspace", index: 0 }],
    findFiles: async (pattern) => {
      // Simple mock: source pattern gets source files, config patterns get all matching keys.
      const keys = Object.keys(files);
      const result = pattern.includes("env")
        ? keys.filter((k) => /(^|\/)\.env/.test(k))
        : pattern.includes("vite.config")
          ? keys.filter((k) => /(^|\/)vite\.config\./.test(k))
          : pattern.includes("package.json")
            ? keys.filter((k) => k.endsWith("package.json"))
            : keys.filter((k) => /\.(?:[cm]?[jt]sx?)$/.test(k) && !k.includes(".config."));
      return result.map((key) => ({
        ...makeUri(key),
        toString: () => key
      }));
    },
    readFile: async (uri) => {
      mutate?.(uri);
      const key = uri.toString();
      if (!(key in files)) throw new Error("missing");
      return Buffer.from(files[key], "utf8");
    },
    getOpenDocuments: () => []
  };
}

let parser: TreeSitterParserAdapter;
let engine: AnalysisEngine;

beforeAll(() => {
  parser = new TreeSitterParserAdapter();
  engine = new AnalysisEngine({
    parsers: [parser],
    analyzers: [new JsTsAnalyzer()]
  });
});

afterAll(() => {
  parser.dispose();
});

interface AnalyzeOptions {
  documents: SourceDocument[];
  configurationFiles?: SourceDocument[];
  environmentMode?: string;
  environmentOverrides?: { processEnv?: Record<string, string> };
  configurationFilesIncomplete?: boolean;
  roots?: string[];
  generation?: number;
}

async function analyze(options: AnalyzeOptions): Promise<AnalysisResult> {
  const request = {
    workspaceId: "workspace-env-test",
    workspaceRootUris: options.roots ?? [ROOT],
    generation: options.generation ?? 1,
    documents: options.documents,
    configurationFiles: options.configurationFiles ?? [],
    ...(options.environmentMode ? { environmentMode: options.environmentMode } : {}),
    ...(options.environmentOverrides ? { environmentOverrides: options.environmentOverrides } : {}),
    ...(options.configurationFilesIncomplete ? { configurationFilesIncomplete: true } : {}),
    config: { version: 1 },
    mode: "workspace"
  } as AnalysisRequest;
  return engine.analyze(request);
}

function consumerPaths(result: AnalysisResult): string[] {
  return result.observations
    .filter((o) => o.role === "consumer")
    .map((o) =>
      o.endpoint.path.state === "known" ? o.endpoint.path.value.rawPath : "dynamic"
    );
}

function consumerObservations(result: AnalysisResult) {
  return result.observations.filter((o) => o.role === "consumer");
}

describe("Vite workspace environment parser", () => {
  it("parses dotenv syntax safely without executing content", () => {
    const parsed = parseDotenvContent(
      [
        "# comment line",
        "export VITE_ONE=one",
        'VITE_TWO = "two # not a comment"',
        "VITE_THREE='three'",
        "VITE_FOUR=unquoted value # trailing comment",
        'VITE_FIVE="line1\\nline2"',
        "VITE_SIX=`multi",
        "line`",
        "VITE_HASH=escaped\\#hash",
        "MALFORMED LINE SHOULD NOT PARSE"
      ].join("\n")
    );
    expect(parsed.get("VITE_ONE")).toBe("one");
    expect(parsed.get("VITE_TWO")).toBe("two # not a comment");
    expect(parsed.get("VITE_THREE")).toBe("three");
    expect(parsed.get("VITE_FOUR")).toBe("unquoted value");
    expect(parsed.get("VITE_FIVE")).toBe("line1\nline2");
    expect(parsed.get("VITE_SIX")).toBe("multi\nline");
    expect(parsed.get("VITE_HASH")).toBe("escaped#hash");
  });

  it("expands variable references with dotenv-compatible defaults and explicit process precedence", () => {
    const raw = new Map<string, string>([
      ["API_VERSION", "v1"],
      ["VITE_URL", "/api/${API_VERSION}"],
      ["VITE_REF", "${VITE_URL}/users"],
      ["VITE_DEFAULTED", "${MISSING:-fallback}"],
      ["VITE_EMPTY_DEFAULT", "${EMPTY:-defaulted}"]
    ]);
    const expanded = expandEnvValues(raw, { EMPTY: "" });
    expect(expanded.get("VITE_URL")).toBe("/api/v1");
    expect(expanded.get("VITE_REF")).toBe("/api/v1/users");
    expect(expanded.get("VITE_DEFAULTED")).toBe("fallback");
    expect(expanded.get("VITE_EMPTY_DEFAULT")).toBe("defaulted");
  });

  it("respects envPrefix and ignores .env.example/.env.sample/.env.template files", () => {
    const resolver = createWorkspaceEnvironmentResolver({
      workspaceRootUris: [ROOT],
      configurationFiles: [
        configDoc(
          "file:///workspace/client/vite.config.ts",
          `import { defineConfig } from "vite";\nexport default defineConfig({ envPrefix: ["APP_"] });`
        ),
        configDoc("file:///workspace/client/.env.example", "VITE_API_BASE_URL=/api/example"),
        configDoc("file:///workspace/client/.env.sample", "VITE_API_BASE_URL=/api/sample"),
        configDoc("file:///workspace/client/.env.template", "VITE_API_BASE_URL=/api/template"),
        configDoc("file:///workspace/client/.env", "APP_API_BASE_URL=/api/app\nVITE_API_BASE_URL=/api/vite")
      ]
    });
    const summary = resolver.getSummary();
    expect(summary.projects[0].loadedFiles).toEqual([".env"]);
    expect(summary.projects[0].envPrefix).toEqual(["APP_"]);

    const exposed = resolver.resolveImportMetaEnv(
      "APP_API_BASE_URL",
      "file:///workspace/client/src/main.ts"
    );
    expect(exposed.status).toBe("present");
    if (exposed.status === "present") {
      expect(exposed.value).toBe("/api/app");
      expect(exposed.source).toBe(".env");
    }

    // Unprefixed variable is not exposed through import.meta.env and example files are ignored.
    const unprefixed = resolver.resolveImportMetaEnv(
      "VITE_API_BASE_URL",
      "file:///workspace/client/src/main.ts"
    );
    expect(unprefixed.status).toBe("absent");

    // Values are never present in the serialized summary.
    const summaryJson = JSON.stringify(summary);
    expect(summaryJson).not.toContain("/api/app");
    expect(summaryJson).not.toContain("/api/example");
  });
});

describe("Workspace-aware Vite environment resolution end-to-end", () => {
  it("resolves cross-module Fetch wrapper routes from .env and produces correct UND100/110/120/130 matching", async () => {
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/client.ts",
          `export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "/api/v1";
           export async function apiRequest(path: string, init?: RequestInit) {
             return fetch(\`\${API_BASE_URL}\${path}\`, init);
           }`
        ),
        makeDoc(
          "file:///workspace/client/src/payments.ts",
          `import { apiRequest } from "./client";
           export const getPayments = () => apiRequest("/payments");
           export const methodConflict = () => apiRequest("/method-conflict", { method: "POST" });
           export const typo = () => apiRequest("/typos/usre");
           export const missing = () => apiRequest("/missing-provider");`
        ),
        makeDoc(
          "file:///workspace/server/src/app.ts",
          `import express from "express";
           const app = express();
           app.get("/api/v1/payments", (_req, res) => res.json({}));
           app.get("/api/v1/method-conflict", (_req, res) => res.json({}));
           app.get("/api/v1/typos/user", (_req, res) => res.json({}));
           app.get("/api/v1/orphan", (_req, res) => res.json({}));`
        )
      ],
      configurationFiles: [
        configDoc(
          "file:///workspace/client/vite.config.ts",
          `import { defineConfig } from "vite";\nexport default defineConfig({});`
        ),
        configDoc("file:///workspace/client/.env", "VITE_API_BASE_URL=/api/v1\nVITE_UNRELATED=ignored")
      ]
    });

    const obs = consumerObservations(result);
    expect(obs).toHaveLength(4);
    for (const o of obs) {
      expect(o.endpoint.path.state).toBe("known");
      expect(o.endpoint.baseUrlState).toBe("resolved");
    }
    expect(consumerPaths(result)).toEqual(
      expect.arrayContaining([
        "/api/v1/payments",
        "/api/v1/method-conflict",
        "/api/v1/typos/usre",
        "/api/v1/missing-provider"
      ])
    );
    expect(consumerPaths(result)).not.toContain("/api/v1/api/v1/payments");

    const payments = obs.find((o) => o.endpoint.path.value?.rawPath === "/api/v1/payments");
    expect(payments).toBeDefined();
    expect(
      payments?.endpoint.path.evidence?.some(
        (e) =>
          e.kind === "project-configuration" &&
          /resolved from .*\.env|workspace Vite configuration|Resolved environment variable/i.test(
            e.description
          )
      )
    ).toBe(true);

    expect(
      result.warnings.some((w) => w.code === "DYNAMIC_ROUTE" && w.reasonCode === "env-fallback")
    ).toBe(false);
    expect(result.environmentStatus?.projects[0]).toMatchObject({
      mode: "development",
      modeState: "resolved",
      state: "loaded",
      loadedFiles: [".env"]
    });

    expect(result.findings.some((f) => f.ruleId === "UND100" && /missing-provider/.test(f.expected ?? ""))).toBe(true);
    expect(result.findings.some((f) => f.ruleId === "UND110" && /orphan/.test(f.observed ?? ""))).toBe(true);
    expect(result.findings.some((f) => f.ruleId === "UND120" && JSON.stringify(f).includes("/api/v1/method-conflict"))).toBe(true);
    expect(result.findings.some((f) => f.ruleId === "UND130" && /typos/.test(f.expected ?? ""))).toBe(true);
    expect(result.relationships.some((r) => r.matchKind === "exact")).toBe(true);
    expect(result.complete).toBe(true);
  });

  it("applies .env precedence (.env < .env.local < .env.[mode] < .env.[mode].local)", async () => {
    const clientDoc = makeDoc(
      "file:///workspace/client/src/main.ts",
      `const BASE = import.meta.env.VITE_API_BASE_URL ?? "/fallback";
       export const load = () => fetch(\`\${BASE}/precedence\`);`
    );
    const vite = configDoc(
      "file:///workspace/client/vite.config.ts",
      `export default defineConfig({});`
    );

    const all = await analyze({
      documents: [clientDoc],
      configurationFiles: [
        vite,
        configDoc("file:///workspace/client/.env", "VITE_API_BASE_URL=/api/v1"),
        configDoc("file:///workspace/client/.env.local", "VITE_API_BASE_URL=/api/v2"),
        configDoc("file:///workspace/client/.env.development", "VITE_API_BASE_URL=/api/v3"),
        configDoc("file:///workspace/client/.env.development.local", "VITE_API_BASE_URL=/api/v4")
      ]
    });
    expect(consumerPaths(all)).toEqual(["/api/v4/precedence"]);
    expect(all.environmentStatus?.projects[0].loadedFiles).toEqual([
      ".env",
      ".env.local",
      ".env.development",
      ".env.development.local"
    ]);

    const withoutModeLocal = await analyze({
      documents: [clientDoc],
      configurationFiles: [
        vite,
        configDoc("file:///workspace/client/.env", "VITE_API_BASE_URL=/api/v1"),
        configDoc("file:///workspace/client/.env.local", "VITE_API_BASE_URL=/api/v2"),
        configDoc("file:///workspace/client/.env.development", "VITE_API_BASE_URL=/api/v3")
      ]
    });
    expect(consumerPaths(withoutModeLocal)).toEqual(["/api/v3/precedence"]);

    const production = await analyze({
      documents: [clientDoc],
      configurationFiles: [
        vite,
        configDoc("file:///workspace/client/.env", "VITE_API_BASE_URL=/api/v1"),
        configDoc("file:///workspace/client/.env.production", "VITE_API_BASE_URL=/api/prod")
      ],
      environmentMode: "production"
    });
    expect(consumerPaths(production)).toEqual(["/api/prod/precedence"]);
    expect(production.environmentStatus?.projects[0]).toMatchObject({
      mode: "production",
      modeState: "resolved",
      loadedFiles: [".env", ".env.production"]
    });
  });

  it("respects package script --mode staging and explicit analysis mode overrides", async () => {
    const clientDoc = makeDoc(
      "file:///workspace/client/src/main.ts",
      `const BASE = import.meta.env.VITE_API_BASE_URL ?? "/fallback";
       export const load = () => fetch(\`\${BASE}/mode\`);`
    );

    const staging = await analyze({
      documents: [clientDoc],
      configurationFiles: [
        configDoc("file:///workspace/client/vite.config.ts", "export default defineConfig({});"),
        configDoc(
          "file:///workspace/client/package.json",
          JSON.stringify({ scripts: { dev: "vite --mode staging" } })
        ),
        configDoc("file:///workspace/client/.env.development", "VITE_API_BASE_URL=/api/dev"),
        configDoc("file:///workspace/client/.env.staging", "VITE_API_BASE_URL=/api/staging")
      ]
    });
    expect(consumerPaths(staging)).toEqual(["/api/staging/mode"]);
    expect(staging.environmentStatus?.projects[0]).toMatchObject({
      mode: "staging",
      modeState: "resolved",
      loadedFiles: [".env.staging"]
    });

    const explicit = await analyze({
      documents: [clientDoc],
      environmentMode: "production",
      configurationFiles: [
        configDoc("file:///workspace/client/vite.config.ts", "export default defineConfig({});"),
        configDoc(
          "file:///workspace/client/package.json",
          JSON.stringify({ scripts: { dev: "vite --mode staging" } })
        ),
        configDoc("file:///workspace/client/.env.staging", "VITE_API_BASE_URL=/api/staging"),
        configDoc("file:///workspace/client/.env.production", "VITE_API_BASE_URL=/api/prod")
      ]
    });
    expect(consumerPaths(explicit)).toEqual(["/api/prod/mode"]);
    expect(explicit.environmentStatus?.projects[0].mode).toBe("production");
  });

  it("supports envDir pointing to a parent directory and ignores .env.example when no active .env exists", async () => {
    const clientDoc = makeDoc(
      "file:///workspace/client/src/main.ts",
      `const BASE = import.meta.env.VITE_API_BASE_URL ?? "/api/fallback";
       export const load = () => fetch(\`\${BASE}/parent\`);`
    );

    const parent = await analyze({
      documents: [clientDoc],
      configurationFiles: [
        configDoc(
          "file:///workspace/client/vite.config.ts",
          `import path from "path";\nimport { defineConfig } from "vite";\nexport default defineConfig({ envDir: path.resolve(__dirname, "..") });`
        ),
        configDoc("file:///workspace/.env", "VITE_API_BASE_URL=/api/parent")
      ]
    });
    expect(consumerPaths(parent)).toEqual(["/api/parent/parent"]);
    expect(parent.environmentStatus?.projects[0]).toMatchObject({
      envDirState: "resolved",
      loadedFiles: [".env"]
    });

    const exampleOnly = await analyze({
      documents: [clientDoc],
      configurationFiles: [
        configDoc(
          "file:///workspace/client/vite.config.ts",
          `export default defineConfig({ envDir: "../" });`
        ),
        configDoc("file:///workspace/.env.example", "VITE_API_BASE_URL=/api/example")
      ]
    });
    // No active env file: variable is established absent, so the fallback is applied and verified.
    expect(consumerPaths(exampleOnly)).toEqual(["/api/fallback/parent"]);
    expect(exampleOnly.environmentStatus?.projects[0].loadedFiles).toEqual([]);
    expect(
      exampleOnly.warnings.some((w) => w.reasonCode === "env-fallback" && w.code === "DYNAMIC_ROUTE")
    ).toBe(false);
  });

  it("applies ?? and || fallback semantics for absent and empty-string env values", async () => {
    const docs = [
      makeDoc(
        "file:///workspace/client/src/main.ts",
        `const A = import.meta.env.VITE_API_BASE_URL ?? "/api/absent";
         const B = import.meta.env.VITE_API_BASE_URL || "/api/or-fallback";
         export const one = () => fetch(\`\${A}/nullish\`);
         export const two = () => fetch(\`\${B}/or\`);`
      )
    ];
    const vite = configDoc("file:///workspace/client/vite.config.ts", "export default defineConfig({});");

    const absent = await analyze({
      documents: docs,
      configurationFiles: [vite, configDoc("file:///workspace/client/.env", "UNRELATED=value")]
    });
    expect(consumerPaths(absent)).toEqual(
      expect.arrayContaining(["/api/absent/nullish", "/api/or-fallback/or"])
    );
    expect(absent.warnings.some((w) => w.reasonCode === "env-fallback")).toBe(false);

    const empty = await analyze({
      documents: docs,
      configurationFiles: [vite, configDoc("file:///workspace/client/.env", "VITE_API_BASE_URL=")]
    });
    // `"" ?? fallback` preserves the empty string; `"" || fallback` uses the fallback.
    expect(consumerPaths(empty)).toEqual(expect.arrayContaining(["/nullish", "/api/or-fallback/or"]));
    expect(consumerPaths(empty)).not.toContain("/api/absent/nullish");
    expect(empty.warnings.some((w) => w.reasonCode === "env-fallback")).toBe(false);
  });

  it("overrides fallback candidates with resolved values for Fetch/Axios and template base URLs", async () => {
    const configs = [
      configDoc("file:///workspace/client/vite.config.ts", "export default defineConfig({});"),
      configDoc(
        "file:///workspace/client/.env",
        "VITE_API_BASE_URL=/api/v2\nVITE_API_HOST=https://api.example.com"
      )
    ];
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/client.ts",
          `import axios from "axios";
           const BASE = import.meta.env.VITE_API_BASE_URL ?? "/api/v1";
           export const api = axios.create({ baseURL: BASE });
           export const directBase = import.meta.env.VITE_API_BASE_URL ?? "/api/v1";
           export const hostBase = \`\${import.meta.env.VITE_API_HOST}/api/v1\`;`
        ),
        makeDoc(
          "file:///workspace/client/src/endpoints.ts",
          `import { api, directBase, hostBase } from "./client";
           export const override = () => fetch(\`\${directBase}/override\`);
           export const template = () => fetch(\`\${hostBase}/template\`);
           export const axiosGet = () => api.get("/axios");`
        )
      ],
      configurationFiles: configs
    });

    expect(consumerPaths(result)).toEqual(
      expect.arrayContaining(["/api/v2/override", "/api/v1/template", "/api/v2/axios"])
    );
    expect(consumerPaths(result)).not.toContain("/api/v1/override");
    expect(result.warnings.some((w) => w.code === "DYNAMIC_ROUTE")).toBe(false);
    for (const o of consumerObservations(result)) {
      expect(o.endpoint.path.state).toBe("known");
    }
  });

  it("preserves uncertainty for external process env, unresolvable envDir, and dynamic env access without false drift", async () => {
    const clientDoc = makeDoc(
      "file:///workspace/client/src/main.ts",
      `const BASE = process.env.API_URL ?? "/api/v1";
       export const uncertain = () => fetch(\`\${BASE}/users\`);
       export const verified = () => fetch("/api/verified/missing");`
    );
    const serverDoc = makeDoc(
      "file:///workspace/server/src/app.ts",
      `import express from "express";
       const app = express();
       app.get("/api/v1/users", (_req, res) => res.json({}));`
    );
    const baseConfigs = [
      configDoc("file:///workspace/client/vite.config.ts", "export default defineConfig({});"),
      configDoc("file:///workspace/client/.env", "VITE_API_BASE_URL=/api/v1")
    ];

    const external = await analyze({
      documents: [clientDoc, serverDoc],
      configurationFiles: baseConfigs
    });
    const uncertainObs = consumerObservations(external).find(
      (o) => o.endpoint.relativePath?.value?.rawPath === "/users"
    );
    expect(uncertainObs).toBeDefined();
    expect(uncertainObs?.endpoint.path.state).toBe("dynamic");
    expect(uncertainObs?.endpoint.baseUrlState).toBe("inferred");
    expect(uncertainObs?.endpoint.fallbackCandidate?.value?.rawPath).toBe("/api/v1/users");
    expect(
      external.warnings.some(
        (w) =>
          w.code === "DYNAMIC_ROUTE" &&
          w.affectsCompleteness === true &&
          w.scope === "consumer" &&
          w.reasonCode === "env-fallback"
      )
    ).toBe(true);
    expect(external.complete).toBe(false);
    expect(external.findings.some((f) => f.ruleId === "UND120" || f.ruleId === "UND130")).toBe(false);
    expect(
      external.findings.some(
        (f) => f.ruleId === "UND100" && /\/api\/verified\/missing/.test(f.expected ?? "")
      )
    ).toBe(true);
    expect(external.findings.some((f) => f.ruleId === "UND100" && /\/api\/v1\/users/.test(f.expected ?? ""))).toBe(false);

    const overridden = await analyze({
      documents: [clientDoc, serverDoc],
      configurationFiles: baseConfigs,
      environmentOverrides: { processEnv: { API_URL: "/api/override" } }
    });
    expect(consumerPaths(overridden)).toEqual(expect.arrayContaining(["/api/override/users"]));
    expect(overridden.warnings.some((w) => w.reasonCode === "env-fallback")).toBe(false);

    const unresolvable = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/main.ts",
          `const BASE = import.meta.env.VITE_API_BASE_URL ?? "/api/v1";
           export const load = () => fetch(\`\${BASE}/unresolved\`);`
        )
      ],
      configurationFiles: [
        configDoc(
          "file:///workspace/client/vite.config.ts",
          `const dynamicDir = computeDir();\nexport default defineConfig({ envDir: dynamicDir });`
        ),
        configDoc("file:///workspace/client/.env", "VITE_API_BASE_URL=/api/v1")
      ]
    });
    expect(unresolvable.environmentStatus?.projects[0]).toMatchObject({
      envDirState: "unresolvable",
      state: "unknown"
    });
    const unresolvedObs = consumerObservations(unresolvable)[0];
    expect(unresolvedObs.endpoint.path.state).toBe("dynamic");
    expect(unresolvedObs.endpoint.baseUrlState).toBe("inferred");
    expect(unresolvable.warnings.some((w) => w.reasonCode === "env-fallback")).toBe(true);
    expect(unresolvable.complete).toBe(false);

    const dynamicAccess = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/main.ts",
          `const key = "VITE_API_BASE_URL";
           const BASE = import.meta.env[key] ?? "/api/v1";
           export const load = () => fetch(\`\${BASE}/dynamic\`);`
        )
      ],
      configurationFiles: baseConfigs
    });
    expect(consumerObservations(dynamicAccess)[0].endpoint.path.state).toBe("dynamic");
    expect(dynamicAccess.warnings.some((w) => w.reasonCode === "env-fallback")).toBe(true);
    expect(dynamicAccess.warnings.some((w) => /dynamic construction/i.test(w.message))).toBe(true);
  });

  it("keeps ambiguous package script modes uncertain instead of mixing mode env files", async () => {
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/main.ts",
          `const BASE = import.meta.env.VITE_API_BASE_URL ?? "/api/fallback";
           export const load = () => fetch(\`\${BASE}/ambiguous\`);`
        )
      ],
      configurationFiles: [
        configDoc("file:///workspace/client/vite.config.ts", "export default defineConfig({});"),
        configDoc(
          "file:///workspace/client/package.json",
          JSON.stringify({
            scripts: {
              dev: "vite --mode development",
              serve: "vite --mode staging"
            }
          })
        ),
        configDoc("file:///workspace/client/.env.development", "VITE_API_BASE_URL=/api/dev"),
        configDoc("file:///workspace/client/.env.staging", "VITE_API_BASE_URL=/api/staging")
      ]
    });
    expect(result.environmentStatus?.projects[0]).toMatchObject({
      modeState: "ambiguous",
      state: "unknown",
      loadedFiles: []
    });
    const obs = consumerObservations(result)[0];
    expect(obs.endpoint.path.state).toBe("dynamic");
    expect(obs.endpoint.baseUrlState).toBe("inferred");
    expect(obs.endpoint.fallbackCandidate?.value?.rawPath).toBe("/api/fallback/ambiguous");
    expect(result.warnings.some((w) => w.reasonCode === "env-fallback")).toBe(true);
    expect(result.complete).toBe(false);
  });

  it("handles multiple Vite projects in nested packages with independent modes and envDirs", async () => {
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/apps/admin/src/api.ts",
          `export const admin = () => fetch(\`\${import.meta.env.VITE_API_BASE_URL}/admin\`);`
        ),
        makeDoc(
          "file:///workspace/packages/web/client/src/api.ts",
          `export const web = () => fetch(\`\${import.meta.env.VITE_API_BASE_URL}/web\`);`
        )
      ],
      configurationFiles: [
        configDoc("file:///workspace/apps/admin/vite.config.ts", "export default defineConfig({});"),
        configDoc(
          "file:///workspace/apps/admin/package.json",
          JSON.stringify({ scripts: { dev: "vite --mode staging" } })
        ),
        configDoc("file:///workspace/apps/admin/.env.staging", "VITE_API_BASE_URL=/api/admin"),
        configDoc("file:///workspace/apps/admin/.env.development", "VITE_API_BASE_URL=/api/wrong"),
        configDoc(
          "file:///workspace/packages/web/client/vite.config.ts",
          `export default defineConfig({ envDir: "../../" });`
        ),
        configDoc(
          "file:///workspace/packages/web/client/package.json",
          JSON.stringify({ scripts: { dev: "vite" } })
        ),
        configDoc("file:///workspace/packages/.env", "VITE_API_BASE_URL=/api/web")
      ]
    });

    expect(consumerPaths(result)).toEqual(expect.arrayContaining(["/api/admin/admin", "/api/web/web"]));
    expect(consumerPaths(result)).not.toContain("/api/wrong/admin");
    const projects = result.environmentStatus?.projects ?? [];
    expect(projects).toHaveLength(2);
    expect(projects.find((p) => p.configUri.includes("apps/admin"))?.mode).toBe("staging");
    expect(projects.find((p) => p.configUri.includes("packages/web"))?.mode).toBe("development");
    expect(projects.find((p) => p.configUri.includes("packages/web"))?.envDirState).toBe("resolved");
    expect(result.warnings.some((w) => w.reasonCode === "env-fallback")).toBe(false);
  });

  it("treats incomplete configuration acquisition as unknown rather than absent", async () => {
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/main.ts",
          `const BASE = import.meta.env.VITE_API_BASE_URL ?? "/api/fallback";
           export const load = () => fetch(\`\${BASE}/incomplete\`);`
        )
      ],
      configurationFiles: [
        configDoc("file:///workspace/client/vite.config.ts", "export default defineConfig({});")
      ],
      configurationFilesIncomplete: true
    });
    expect(result.environmentStatus?.projects[0].state).toBe("unknown");
    expect(consumerObservations(result)[0].endpoint.path.state).toBe("dynamic");
    expect(result.warnings.some((w) => w.reasonCode === "env-fallback")).toBe(true);
  });

  it("re-analyzes after .env creation, modification, rename, and deletion through workspace discovery", async () => {
    const files: Record<string, string> = {
      "file:///workspace/client/vite.config.ts": "export default defineConfig({});",
      "file:///workspace/client/.env": "VITE_API_BASE_URL=/api/v1",
      "file:///workspace/client/.env.example": "VITE_API_BASE_URL=/api/example",
      "file:///workspace/client/src/main.ts": `const BASE = import.meta.env.VITE_API_BASE_URL ?? "/api/fallback";
        export const load = () => fetch(\`\${BASE}/payments\`);`
    };
    const accessor = createAccessor(files);
    const provider = new WorkspaceSourceSnapshotProvider(accessor);

    const run = async (generation: number): Promise<AnalysisResult> => {
      const snapshot = await provider.createSnapshot();
      return analyze({
        generation,
        documents: snapshot.documents,
        configurationFiles: snapshot.configurationFiles ?? [],
        configurationFilesIncomplete: snapshot.configurationFilesIncomplete === true
      });
    };

    const initial = await run(1);
    expect(consumerPaths(initial)).toEqual(["/api/v1/payments"]);
    // .env.example must not be acquired as an active configuration file.
    expect(initial.environmentStatus?.projects[0].loadedFiles).toEqual([".env"]);

    const firstSnapshot = await provider.createSnapshot();
    expect(firstSnapshot.configurationFiles?.some((c) => c.uri.endsWith(".env.example"))).toBe(false);

    files["file:///workspace/client/.env"] = "VITE_API_BASE_URL=/api/v2";
    const modified = await run(2);
    expect(consumerPaths(modified)).toEqual(["/api/v2/payments"]);
    expect(consumerPaths(modified)).not.toContain("/api/v1/payments");

    files["file:///workspace/client/.env.production"] = files["file:///workspace/client/.env"];
    delete files["file:///workspace/client/.env"];
    const renamed = await run(3);
    // Renamed to .env.production: not active in development, so verified fallback applies.
    expect(consumerPaths(renamed)).toEqual(["/api/fallback/payments"]);
    expect(renamed.environmentStatus?.projects[0].loadedFiles).toEqual([]);
    expect(renamed.warnings.some((w) => w.reasonCode === "env-fallback")).toBe(false);

    delete files["file:///workspace/client/.env.production"];
    files["file:///workspace/client/.env"] = "VITE_API_BASE_URL=/api/v3";
    const recreated = await run(4);
    expect(consumerPaths(recreated)).toEqual(["/api/v3/payments"]);
  });

  it("never exposes secret environment values or unrelated env variables in results, warnings, or status", async () => {
    const secret = "super-secret-token-value-91234";
    const dbSecret = "db-password-value-55667";
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/main.ts",
          `const BASE = import.meta.env.VITE_API_BASE_URL ?? "/api/v1";
           export const load = () => fetch(\`\${BASE}/safe\`);`
        )
      ],
      configurationFiles: [
        configDoc("file:///workspace/client/vite.config.ts", "export default defineConfig({});"),
        configDoc(
          "file:///workspace/client/.env",
          `VITE_API_BASE_URL=/api/v1\nVITE_SECRET_TOKEN=${secret}\nDB_PASSWORD=${dbSecret}`
        )
      ]
    });

    expect(consumerPaths(result)).toEqual(["/api/v1/safe"]);
    const serialized = JSON.stringify({
      observations: result.observations,
      relationships: result.relationships,
      findings: result.findings,
      warnings: result.warnings,
      statistics: result.statistics,
      environmentStatus: result.environmentStatus
    });
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(dbSecret);
    expect(JSON.stringify(result.environmentStatus)).not.toContain("/api/v1");
  });
});

describe("Same-module fetch-wrapper callsite resolution", () => {
  it("extracts a same-module wrapper callsite once with path, method, and wrapper provenance", async () => {
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/client.ts",
          `export const API_BASE_URL = "/api/v1";
           export async function apiRequest(path: string, options: RequestInit = {}) {
             return fetch(\`\${API_BASE_URL}\${path}\`, options);
           }
           export async function apiLogin(credentials: { email: string }) {
             return apiRequest("/auth/login", { method: "POST", body: JSON.stringify(credentials) });
           }`
        )
      ]
    });
    const obs = consumerObservations(result);
    expect(obs).toHaveLength(1);
    expect(obs[0].endpoint.path.state).toBe("known");
    if (obs[0].endpoint.path.state === "known") {
      expect(obs[0].endpoint.path.value.rawPath).toBe("/api/v1/auth/login");
    }
    expect(obs[0].endpoint.method.state).toBe("known");
    if (obs[0].endpoint.method.state === "known") {
      expect(obs[0].endpoint.method.value).toBe("POST");
    }
    expect(obs[0].source[0]?.role).toBe("consumer");
    expect(obs[0].source[0]?.uri).toBe("file:///workspace/client/src/client.ts");
    expect(obs[0].source[1]?.role).toBe("consumer-wrapper");
    expect(obs[0].source[1]?.uri).toBe("file:///workspace/client/src/client.ts");
    expect(result.warnings.some((w) => w.code === "DYNAMIC_ROUTE")).toBe(false);
  });

  it("extracts both same-module and cross-module callsites without duplicating the wrapper fetch", async () => {
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/client.ts",
          `export const API_BASE_URL = "/api/v1";
           export async function apiRequest(path: string, options: RequestInit = {}) {
             return fetch(\`\${API_BASE_URL}\${path}\`, options);
           }
           export function localRefresh() {
             return apiRequest("/auth/refresh", { method: "POST" });
           }`
        ),
        makeDoc(
          "file:///workspace/client/src/publications.ts",
          `import { apiRequest } from "./client";
           export function loadPublications() {
             return apiRequest("/publications");
           }`
        )
      ]
    });
    const obs = consumerObservations(result);
    expect(obs).toHaveLength(2);
    const local = obs.find((o) => o.source[0]?.uri === "file:///workspace/client/src/client.ts");
    const cross = obs.find((o) => o.source[0]?.uri === "file:///workspace/client/src/publications.ts");
    expect(local).toBeDefined();
    expect(cross).toBeDefined();
    if (local?.endpoint.path.state === "known") {
      expect(local.endpoint.path.value.rawPath).toBe("/api/v1/auth/refresh");
    } else {
      expect.fail("expected known local wrapper path");
    }
    expect(local?.endpoint.method.state).toBe("known");
    if (local?.endpoint.method.state === "known") {
      expect(local.endpoint.method.value).toBe("POST");
    }
    if (cross?.endpoint.path.state === "known") {
      expect(cross.endpoint.path.value.rawPath).toBe("/api/v1/publications");
    } else {
      expect.fail("expected known cross-module wrapper path");
    }
    expect(cross?.endpoint.method.state).toBe("known");
    if (cross?.endpoint.method.state === "known") {
      expect(cross.endpoint.method.value).toBe("GET");
    }
    // No extra generic observation from the wrapper's internal fetch().
    expect(obs.filter((o) => o.source[0]?.uri === "file:///workspace/client/src/client.ts")).toHaveLength(1);
  });

  it("keeps cross-module-only wrapper behavior unchanged", async () => {
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/client.ts",
          `const API_BASE_URL = "/api/v1";
           export async function apiRequest(path: string, options: RequestInit = {}) {
             return fetch(\`\${API_BASE_URL}\${path}\`, options);
           }`
        ),
        makeDoc(
          "file:///workspace/client/src/payments.ts",
          `import { apiRequest } from "./client";
           export const getPayments = () => apiRequest("/payments");`
        )
      ]
    });
    const obs = consumerObservations(result);
    expect(obs).toHaveLength(1);
    expect(obs[0].source[0]?.uri).toBe("file:///workspace/client/src/payments.ts");
    expect(obs[0].endpoint.path.state).toBe("known");
    if (obs[0].endpoint.path.state === "known") {
      expect(obs[0].endpoint.path.value.rawPath).toBe("/api/v1/payments");
    }
    expect(obs[0].endpoint.method.state).toBe("known");
    if (obs[0].endpoint.method.state === "known") {
      expect(obs[0].endpoint.method.value).toBe("GET");
    }
  });

  it("resolves two local wrappers independently in the same module", async () => {
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/client.ts",
          `export const API_BASE_URL = "/api/v1";
           export function getJson(path: string, init?: RequestInit) {
             return fetch(\`\${API_BASE_URL}\${path}\`, init);
           }
           export function postJson(path: string, body: string) {
             return fetch(\`\${API_BASE_URL}\${path}\`, { method: "POST", body });
           }
           export function useWrappers() {
             return [getJson("/items"), postJson("/items", "{}")];
           }`
        )
      ]
    });
    const obs = consumerObservations(result);
    expect(obs).toHaveLength(2);
    const getObs = obs.find(
      (o) => o.endpoint.method.state === "known" && o.endpoint.method.value === "GET"
    );
    const postObs = obs.find(
      (o) => o.endpoint.method.state === "known" && o.endpoint.method.value === "POST"
    );
    expect(getObs).toBeDefined();
    expect(postObs).toBeDefined();
    for (const o of [getObs, postObs]) {
      expect(o?.endpoint.path.state).toBe("known");
      if (o?.endpoint.path.state === "known") {
        expect(o.endpoint.path.value.rawPath).toBe("/api/v1/items");
      }
      expect(o?.source[1]?.role).toBe("consumer-wrapper");
    }
    // Each callsite points to its own wrapper definition.
    expect(new Set(obs.map((o) => o.source[1]?.start.line)).size).toBe(2);
  });

  it("keeps unresolved wrapper arguments dynamic without fabricating an endpoint", async () => {
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/client.ts",
          `export const API_BASE_URL = "/api/v1";
           export function apiRequest(path: string, init?: RequestInit) {
             return fetch(\`\${API_BASE_URL}\${path}\`, init);
           }
           export function callDynamic(dynamicPath: string) {
             return apiRequest(dynamicPath);
           }`
        )
      ]
    });
    const obs = consumerObservations(result);
    expect(obs).toHaveLength(1);
    expect(obs[0].endpoint.path.state).toBe("dynamic");
    expect(
      result.warnings.some((w) => w.code === "DYNAMIC_ROUTE" && w.scope === "consumer")
    ).toBe(true);
    expect(
      result.findings.some(
        (f) => f.ruleId === "UND100" && /api\/v1/.test(f.expected ?? "")
      )
    ).toBe(false);
  });

  it("preserves environment-aware base URL resolution for same-module wrapper callsites", async () => {
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/client.ts",
          `export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "/api/v1";
           export async function apiRequest(path: string, options: RequestInit = {}) {
             return fetch(\`\${API_BASE_URL}\${path}\`, options);
           }
           export function loadProfile() {
             return apiRequest("/auth/me", { method: "GET" });
           }`
        )
      ],
      configurationFiles: [
        configDoc(
          "file:///workspace/client/vite.config.ts",
          `import { defineConfig } from "vite";\nexport default defineConfig({});`
        ),
        configDoc("file:///workspace/client/.env", "VITE_API_BASE_URL=/api/v2\nVITE_UNRELATED=ignored")
      ]
    });
    const obs = consumerObservations(result);
    expect(obs).toHaveLength(1);
    expect(obs[0].endpoint.path.state).toBe("known");
    if (obs[0].endpoint.path.state === "known") {
      expect(obs[0].endpoint.path.value.rawPath).toBe("/api/v2/auth/me");
    }
    expect(obs[0].endpoint.baseUrlState).toBe("resolved");
    expect(obs[0].endpoint.method.state).toBe("known");
    if (obs[0].endpoint.method.state === "known") {
      expect(obs[0].endpoint.method.value).toBe("GET");
    }
    expect(
      obs[0].endpoint.path.evidence?.some(
        (e) =>
          e.kind === "project-configuration" &&
          /resolved from .*\.env|workspace Vite configuration|Resolved environment variable/i.test(
            e.description
          )
      )
    ).toBe(true);
    expect(result.warnings.some((w) => w.reasonCode === "env-fallback")).toBe(false);
    expect(result.complete).toBe(true);
  });

  it("ignores wrapper-internal recursive calls so the wrapper fetch is not duplicated or downgraded", async () => {
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/client.ts",
          `export const API_BASE_URL = "/api/v1";
           export async function apiRequest(path: string, options: RequestInit = {}) {
             const res = await fetch(\`\${API_BASE_URL}\${path}\`, { ...options });
             if (!res.ok) {
               return apiRequest(path, { ...options, method: "POST" });
             }
             return res;
           }
           export function apiLogin() {
             return apiRequest("/auth/login", { method: "POST" });
           }`
        )
      ]
    });
    const obs = consumerObservations(result);
    expect(obs).toHaveLength(1);
    expect(obs[0].endpoint.path.state).toBe("known");
    if (obs[0].endpoint.path.state === "known") {
      expect(obs[0].endpoint.path.value.rawPath).toBe("/api/v1/auth/login");
    }
    expect(obs[0].endpoint.method.state).toBe("known");
    if (obs[0].endpoint.method.state === "known") {
      expect(obs[0].endpoint.method.value).toBe("POST");
    }
    expect(
      result.warnings.some((w) => w.code === "UNSUPPORTED_PATTERN" || w.code === "DYNAMIC_ROUTE")
    ).toBe(false);
    expect(result.complete).toBe(true);
  });

  it("does not treat ordinary local helper functions as API wrappers", async () => {
    const result = await analyze({
      documents: [
        makeDoc(
          "file:///workspace/client/src/format.ts",
          `function formatEndpoint(segment: string) {
             return \`/\${segment}\`;
           }
           export function loadLabel() {
             return formatEndpoint("users");
           }`
        )
      ]
    });
    expect(consumerObservations(result)).toHaveLength(0);
  });
});
