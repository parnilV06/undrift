// Adversarial regression suite for Axios configuration alias analysis, lexical binding identity,
// destructuring, computed/parenthesized mutators, function-call mutations, and rule-level soundness.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as path from "node:path";
import { TreeSitterParserAdapter } from "../../packages/parser-tree-sitter/src/index";
import { JsTsAnalyzer } from "../../packages/analyzer-js-ts/src/index";
import {
  AnalysisEngine,
  type AnalysisRequest,
  type AnalysisResult,
  type ApiObservation,
  type DocumentUri,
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

function findObsBySuffix(observations: readonly ApiObservation[], suffix: string): ApiObservation | undefined {
  return observations.find(
    (o) =>
      (o.endpoint.relativePath?.state === "known" && o.endpoint.relativePath.value.rawPath === suffix) ||
      (o.endpoint.path.state === "known" && o.endpoint.path.value.rawPath.endsWith(suffix))
  );
}

describe("Axios Configuration Alias Analysis Adversarial Audit", () => {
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

  describe("A. Destructuring & Container Aliases", () => {
    it("marks spread config dynamic when mutated via object, array, elided, nested destructuring, or container member aliases while keeping shallow copies clean", async () => {
      const res = await runWorkspace([
        makeDoc(
          "client/destructuring-aliases.ts",
          `
          import axios from "axios";

          // A1. Object destructuring alias
          const objCfg = { baseURL: "/api/v1" };
          const { objCfg: objAlias } = { objCfg };
          objAlias.baseURL = "/api/v2";
          const objClient = axios.create({ ...objCfg });

          // A2. Array destructuring alias
          const arrCfg = { baseURL: "/api/v1" };
          const [arrAlias] = [arrCfg];
          arrAlias.baseURL = "/api/v2";
          const arrClient = axios.create({ ...arrCfg });

          // A3. Elided array destructuring alias
          const other = { baseURL: "/api/other" };
          const elidedCfg = { baseURL: "/api/v1" };
          const [, elidedAlias] = [other, elidedCfg];
          elidedAlias.baseURL = "/api/v2";
          const elidedClient = axios.create({ ...elidedCfg });

          // A4. Nested container + destructuring alias
          const nestedCfg = { baseURL: "/api/v1" };
          const holder = { nested: { cfg: nestedCfg } };
          const { nested: { cfg: nestedAlias } } = holder;
          nestedAlias.baseURL = "/api/v2";
          const nestedClient = axios.create({ ...nestedCfg });

          // A5. Direct container member mutation
          const bagCfg = { baseURL: "/api/v1" };
          const bag = { cfg: bagCfg };
          bag.cfg.baseURL = "/api/v2";
          const bagClient = axios.create({ ...bagCfg });

          // Negative control: shallow copy & primitive extraction do not mutate original
          const cleanCfg = { baseURL: "/api/v1" };
          const { baseURL: _readBase } = cleanCfg;
          const shallowCopy = { ...cleanCfg };
          shallowCopy.baseURL = "/api/v2";
          const cleanClient = axios.create({ ...cleanCfg });

          export const r1 = () => objClient.get("/obj");
          export const r2 = () => arrClient.get("/arr");
          export const r3 = () => elidedClient.get("/elided");
          export const r4 = () => nestedClient.get("/nested");
          export const r5 = () => bagClient.get("/bag");
          export const r6 = () => cleanClient.get("/clean");
          `
        )
      ]);

      for (const dynSuffix of ["/obj", "/arr", "/elided", "/nested", "/bag"]) {
        const obs = findObsBySuffix(res.observations, dynSuffix);
        expect(obs?.endpoint.path.state, `Expected ${dynSuffix} to stay dynamic`).toBe("dynamic");
        expect(obs?.endpoint.baseUrlState).toBe("dynamic");
        expect(obs?.endpoint.relativePath?.value?.rawPath).toBe(dynSuffix);
      }

      const cleanObs = findObsBySuffix(res.observations, "/clean");
      expect(cleanObs?.endpoint.path.state).toBe("known");
      expect(cleanObs?.endpoint.path.value?.rawPath).toBe("/api/v1/clean");
    });
  });

  describe("B. Computed, Parenthesized & Indirect Mutation Methods", () => {
    it("detects Object['assign'], (Object.assign), Reflect['set'], dynamic Object[op], and aliased assign while preserving read-only Object helpers", async () => {
      const res = await runWorkspace([
        makeDoc(
          "client/computed-mutators.ts",
          `
          import axios from "axios";

          // B1. Computed property mutation: Object["assign"]
          const cfg1 = { baseURL: "/api/v1" };
          Object["assign"](cfg1, { baseURL: "/api/v2" });
          const c1 = axios.create({ ...cfg1 });

          // B2. Parenthesized mutation method: (Object.assign)
          const cfg2 = { baseURL: "/api/v1" };
          (Object.assign)(cfg2, { baseURL: "/api/v2" });
          const c2 = axios.create({ ...cfg2 });

          // B3. Parenthesized + computed Reflect["set"] & Object["defineProperty"]
          const cfg3 = { baseURL: "/api/v1" };
          (Reflect)["set"](cfg3, "baseURL", "/api/v2");
          const c3 = axios.create({ ...cfg3 });

          const cfg4 = { baseURL: "/api/v1" };
          const { defineProperty } = Object;
          defineProperty(cfg4, "baseURL", { value: "/api/v2" });
          const c4 = axios.create({ ...cfg4 });

          // B4. Dynamic unknown Object method call (cannot rule out mutation)
          const cfg5 = { baseURL: "/api/v1" };
          const opName = (globalThis as any).__OP__ ?? "keys";
          (Object as any)[opName](cfg5, { baseURL: "/api/v2" });
          const c5 = axios.create({ ...cfg5 });

          // Negative control: genuinely read-only / freeze Object methods + source-order override
          const safeCfg = { baseURL: "/api/v1" };
          Object.freeze(safeCfg);
          Object.keys(safeCfg);
          const safeCopy = Object.assign({}, safeCfg);
          const cSafe = axios.create({ ...safeCfg });
          const cOverridden = axios.create({ ...cfg1, baseURL: "/api/v3" });

          export const f1 = () => c1.get("/computed-assign");
          export const f2 = () => c2.get("/paren-assign");
          export const f3 = () => c3.get("/computed-reflect");
          export const f4 = () => c4.get("/destructured-defprop");
          export const f5 = () => c5.get("/dynamic-object-op");
          export const fSafe = () => cSafe.get("/frozen-safe");
          export const fOverride = () => cOverridden.get("/later-override");
          export { safeCopy };
          `
        )
      ]);

      for (const dynSuffix of [
        "/computed-assign",
        "/paren-assign",
        "/computed-reflect",
        "/destructured-defprop",
        "/dynamic-object-op"
      ]) {
        const obs = findObsBySuffix(res.observations, dynSuffix);
        expect(obs?.endpoint.path.state, `Expected ${dynSuffix} to stay dynamic`).toBe("dynamic");
        expect(obs?.endpoint.baseUrlState).toBe("dynamic");
        expect(obs?.endpoint.relativePath?.value?.rawPath).toBe(dynSuffix);
      }

      const safeObs = findObsBySuffix(res.observations, "/frozen-safe");
      expect(safeObs?.endpoint.path.state).toBe("known");
      expect(safeObs?.endpoint.path.value?.rawPath).toBe("/api/v1/frozen-safe");

      const overrideObs = findObsBySuffix(res.observations, "/later-override");
      expect(overrideObs?.endpoint.path.state).toBe("known");
      expect(overrideObs?.endpoint.path.value?.rawPath).toBe("/api/v3/later-override");
    });
  });

  describe("C. Mutation Through Function Calls", () => {
    it("detects locally resolvable mutations and conservatively flags unresolved/ambiguous calls without invalidating non-mutated parameters", async () => {
      const res = await runWorkspace([
        makeDoc(
          "client/function-call-mutations.ts",
          `
          import axios from "axios";

          declare function externalConfigure(value: any): void;

          // C1. Locally resolvable mutation via aliased argument
          const cfgMutated = { baseURL: "/api/v1" };
          const aliasMut = cfgMutated;
          mutate(aliasMut);
          const clientMut = axios.create({ ...cfgMutated });

          function mutate(value: any) {
            value.baseURL = "/api/v2";
          }

          // C2. Destructured container passed to arrow mutator
          const cfgContainerMut = { baseURL: "/api/v1" };
          const mutateContainer = ({ cfg }: { cfg: any }) => {
            cfg.baseURL = "/api/v2";
          };
          mutateContainer({ cfg: cfgContainerMut });
          const clientContainerMut = axios.create({ ...cfgContainerMut });

          // C3. Unresolved external call
          const cfgExternal = { baseURL: "/api/v1" };
          externalConfigure(cfgExternal);
          const clientExt = axios.create({ ...cfgExternal });

          // C4. Ambiguous / mutable callee binding
          const cfgAmbig = { baseURL: "/api/v1" };
          let maybeMutate = (v: any) => v.baseURL;
          maybeMutate = (v: any) => {
            v.baseURL = "/api/v2";
            return v.baseURL;
          };
          maybeMutate(cfgAmbig);
          const clientAmbig = axios.create({ ...cfgAmbig });

          // C5. Evidence-based safe call: mutates arg 0 (otherTarget), only reads arg 1 (safeCfg)
          const otherTarget: any = { baseURL: "/api/other" };
          const safeCfg = { baseURL: "/api/v1" };
          mutateFirstReadSecond(otherTarget, safeCfg);
          const clientSafe = axios.create({ ...safeCfg });

          function mutateFirstReadSecond(first: any, second: any) {
            first.baseURL = "/api/changed";
            return second.baseURL;
          }

          // C6. Two-hop local helper mutation
          const cfgHop = { baseURL: "/api/v1" };
          outerHop(cfgHop);
          const clientHop = axios.create({ ...cfgHop });
          function outerHop(v: any) {
            innerHop(v);
          }
          function innerHop(x: any) {
            x.baseURL = "/api/v2";
          }

          // C7. Arguments-object mutation without explicit formal parameter
          const cfgArgsObj = { baseURL: "/api/v1" };
          mutateViaArguments(cfgArgsObj);
          const clientArgsObj = axios.create({ ...cfgArgsObj });
          function mutateViaArguments(..._unused: any[]) {
            // eslint-disable-next-line prefer-rest-params
            arguments[0].baseURL = "/api/v2";
          }

          // C8. Unresolved object method call on passed config vs safe method on another unrelated object
          const cfgMethodEscape = { baseURL: "/api/v1" };
          const externalHelper: any = {};
          externalHelper.configure(cfgMethodEscape);
          const clientMethodEscape = axios.create({ ...cfgMethodEscape });

          export const r1 = () => clientMut.get("/local-fn-mut");
          export const r2 = () => clientContainerMut.get("/container-fn-mut");
          export const r3 = () => clientExt.get("/external-fn-mut");
          export const r4 = () => clientAmbig.get("/ambig-fn-mut");
          export const r5 = () => clientSafe.get("/safe-second-arg");
          export const r6 = () => clientHop.get("/two-hop-mut");
          export const r7 = () => clientArgsObj.get("/args-obj-mut");
          export const r8 = () => clientMethodEscape.get("/method-escape-mut");
          `
        )
      ]);

      for (const dynSuffix of [
        "/local-fn-mut",
        "/container-fn-mut",
        "/external-fn-mut",
        "/ambig-fn-mut",
        "/two-hop-mut",
        "/args-obj-mut",
        "/method-escape-mut"
      ]) {
        const obs = findObsBySuffix(res.observations, dynSuffix);
        expect(obs?.endpoint.path.state, `Expected ${dynSuffix} to stay dynamic`).toBe("dynamic");
        expect(obs?.endpoint.baseUrlState).toBe("dynamic");
        expect(obs?.endpoint.relativePath?.value?.rawPath).toBe(dynSuffix);
      }

      const safeObs = findObsBySuffix(res.observations, "/safe-second-arg");
      expect(safeObs?.endpoint.path.state).toBe("known");
      expect(safeObs?.endpoint.path.value?.rawPath).toBe("/api/v1/safe-second-arg");
    });
  });

  describe("D. Scope and Binding Identity", () => {
    it("ignores mutations to shadowed variables of the same name while catching nested-scope aliases that genuinely capture the outer binding", async () => {
      const res = await runWorkspace([
        makeDoc(
          "client/scope-shadowing.ts",
          `
          import axios from "axios";

          // Outer config shadowed by unrelated inner variable, parameter, and inner destructuring
          const config = { baseURL: "/api/v1" };

          function unrelated() {
            const config: Record<string, string> = {};
            config.baseURL = "/api/v2";
          }

          function unrelatedParam(config: Record<string, string>) {
            const { config: alias } = { config };
            alias.baseURL = "/api/v2";
          }

          const client = axios.create({ ...config });
          export const callOuter = () => client.get("/users");

          // Distinct outer config genuinely captured and mutated inside nested function
          const capturedCfg = { baseURL: "/api/v1" };
          function nestedCapture() {
            const alias = capturedCfg;
            alias.baseURL = "/api/v2";
          }
          const capturedClient = axios.create({ ...capturedCfg });
          export const callCaptured = () => capturedClient.get("/captured");

          export { unrelated, unrelatedParam, nestedCapture };
          `
        )
      ]);

      const outerObs = findObsBySuffix(res.observations, "/users");
      expect(outerObs?.endpoint.path.state).toBe("known");
      expect(outerObs?.endpoint.path.value?.rawPath).toBe("/api/v1/users");

      const capturedObs = findObsBySuffix(res.observations, "/captured");
      expect(capturedObs?.endpoint.path.state).toBe("dynamic");
      expect(capturedObs?.endpoint.baseUrlState).toBe("dynamic");
      expect(capturedObs?.endpoint.relativePath?.value?.rawPath).toBe("/captured");
    });
  });

  describe("E. Imported Configuration & Cross-Module Isolation", () => {
    it("detects destructuring/namespace mutations on imported configs without confusing same-named symbols from unrelated modules", async () => {
      const res = await runWorkspace([
        makeDoc("client/clean-cfg.ts", `export const config = { baseURL: "/api/clean" };`),
        makeDoc(
          "client/unrelated-cfg.ts",
          `
          export const config = { baseURL: "/api/other" };
          const { config: alias } = { config };
          alias.baseURL = "/api/evil";
          `
        ),
        makeDoc(
          "client/clean-consumer.ts",
          `
          import axios from "axios";
          import { config } from "./clean-cfg";

          function innerShadow() {
            const config: any = {};
            const [alias] = [config];
            alias.baseURL = "/api/shadow";
          }

          const cleanClient = axios.create({ ...config });
          export const getClean = () => cleanClient.get("/items");
          export { innerShadow };
          `
        ),
        makeDoc(
          "client/mutated-shared-cfg.ts",
          `export const config = { baseURL: "/api/v1" };`
        ),
        makeDoc(
          "client/mutated-namespace-side.ts",
          `
          import * as mod from "./mutated-shared-cfg";
          const { config: nsAlias } = mod;
          nsAlias.baseURL = "/api/v2";
          `
        ),
        makeDoc(
          "client/mutated-consumer.ts",
          `
          import axios from "axios";
          import { config } from "./mutated-shared-cfg";
          const { config: localAlias } = { config };
          localAlias.baseURL = "/api/v2";
          const mutatedClient = axios.create({ ...config });
          export const getMutated = () => mutatedClient.get("/mutated-import");
          `
        )
      ]);

      const cleanObs = findObsBySuffix(res.observations, "/items");
      expect(cleanObs?.endpoint.path.state).toBe("known");
      expect(cleanObs?.endpoint.path.value?.rawPath).toBe("/api/clean/items");

      const mutatedObs = findObsBySuffix(res.observations, "/mutated-import");
      expect(mutatedObs?.endpoint.path.state).toBe("dynamic");
      expect(mutatedObs?.endpoint.baseUrlState).toBe("dynamic");
      expect(mutatedObs?.endpoint.relativePath?.value?.rawPath).toBe("/mutated-import");
    });

    it("catches destructured mutations originating inside the exporting module before consumer import", async () => {
      const res = await runWorkspace([
        makeDoc(
          "client/def-mutated.ts",
          `
          export const config = { baseURL: "/api/v1" };
          const [alias] = [config];
          alias.baseURL = "/api/v2";
          `
        ),
        makeDoc(
          "client/def-consumer.ts",
          `
          import axios from "axios";
          import { config } from "./def-mutated";
          const c = axios.create({ ...config });
          export const run = () => c.get("/from-def-mutated");
          `
        )
      ]);

      const obs = findObsBySuffix(res.observations, "/from-def-mutated");
      expect(obs?.endpoint.path.state).toBe("dynamic");
      expect(obs?.endpoint.baseUrlState).toBe("dynamic");
      expect(obs?.endpoint.relativePath?.value?.rawPath).toBe("/from-def-mutated");
    });
  });

  describe("Rule-level Verification (UND100 / UND110 / UND120)", () => {
    it("suppresses drift findings only on uncertain aliased endpoints while preserving verified UND100", async () => {
      const res = await runWorkspace([
        makeDoc(
          "client/mixed.ts",
          `
          import axios from "axios";

          const mutCfg = { baseURL: "/api/v1" };
          const { mutCfg: alias } = { mutCfg };
          alias.baseURL = "/api/v2";
          const uncertainClient = axios.create({ ...mutCfg });

          const verifiedClient = axios.create({ baseURL: "/api/v1" });

          export const getUncertain = () => uncertainClient.get("/users");
          export const getVerifiedMissing = () => verifiedClient.get("/verified-missing");
          `
        ),
        makeDoc(
          "server/routes.ts",
          `
          import express from "express";
          const app = express();
          app.post("/api/v1/users", (_req, res) => res.json({ ok: true }));
          `
        )
      ]);

      const uncertainObs = findObsBySuffix(res.observations, "/users");
      expect(uncertainObs?.endpoint.path.state).toBe("dynamic");
      expect(uncertainObs?.endpoint.baseUrlState).toBe("dynamic");

      // Completeness-affecting warning must remain active
      expect(
        res.warnings.some((w) => w.code === "DYNAMIC_ROUTE" && w.affectsCompleteness)
      ).toBe(true);

      // Must NOT emit false UND100 or UND120 for uncertain /users
      expect(
        res.findings.some(
          (f) => f.expected?.includes("/users") || f.observed?.includes("/users")
        )
      ).toBe(false);

      // Must STILL emit genuine UND100 for statically verified /api/v1/verified-missing
      expect(
        res.findings.some(
          (f) => f.ruleId === "UND100" && f.expected?.includes("/api/v1/verified-missing")
        )
      ).toBe(true);

      // Incomplete consumer scope suppresses UND110 for unused server POST /api/v1/users
      expect(res.findings.some((f) => f.ruleId === "UND110")).toBe(false);
    });

    it("preserves full completeness, UND100, and UND110 when only a shadowed unrelated variable is mutated", async () => {
      const res = await runWorkspace([
        makeDoc(
          "client/clean-shadow.ts",
          `
          import axios from "axios";

          const config = { baseURL: "/api/v1" };
          function unrelated() {
            const config: any = {};
            config.baseURL = "/api/v2";
          }

          const client = axios.create({ ...config });
          export const getMatched = () => client.get("/users");
          export const getMissing = () => client.get("/verified-missing");
          export { unrelated };
          `
        ),
        makeDoc(
          "server/routes.ts",
          `
          import express from "express";
          const app = express();
          app.get("/api/v1/users", (_req, res) => res.json({ ok: true }));
          app.get("/api/v1/unused-provider", (_req, res) => res.json({ ok: true }));
          `
        )
      ]);

      // Zero false DYNAMIC_ROUTE completeness blockers
      expect(res.warnings.filter((w) => w.affectsCompleteness)).toHaveLength(0);

      // Consumer + provider scopes complete -> UND100 and UND110 both operate normally
      expect(
        res.findings.some(
          (f) => f.ruleId === "UND100" && f.expected?.includes("/api/v1/verified-missing")
        )
      ).toBe(true);
      expect(
        res.findings.some(
          (f) => f.ruleId === "UND110" && f.observed?.includes("/api/v1/unused-provider")
        )
      ).toBe(true);
      // Cleanly matched /api/v1/users produces zero drift findings
      expect(
        res.findings.some((f) => f.expected?.includes("/api/v1/users"))
      ).toBe(false);
    });
  });
});
