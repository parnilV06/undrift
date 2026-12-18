// Bounded base-URL expression evaluator and cross-module constant/config resolver
// for Fetch wrappers, Axios clients, and Express mount prefixes.
// Preserves provenance (direct, resolved, inferred, dynamic, unknown) without guessing.

import type { DocumentUri, EvidenceRef, SyntaxNode } from "@undrift/core";
import { PositionMapper } from "@undrift/parser-tree-sitter";
import { matchesModuleSpecifier } from "../shapes/cross-module-flow-resolver";
import type {
  LocalDeclarationIndex,
  LocalExportDeclaration,
  LocalImportDeclaration,
  LocalVariableDeclaration
} from "./local-declaration-index";
import type { LocalReferenceResolver } from "./local-reference-resolver";

export type BaseUrlResolution =
  | {
      readonly state: "resolved";
      /** Normalized URL pathname prefix without trailing slash (e.g., "/api/v1" or ""). */
      readonly prefix: string;
      /** Raw unnormalized string or fallback value discovered in source. */
      readonly rawValue: string;
      readonly strength: "direct" | "resolved" | "inferred";
      readonly evidence: readonly EvidenceRef[];
      readonly fallbackUsed?: boolean;
      readonly envExpression?: string;
      readonly envVariable?: string;
      readonly provenance?: "workspace-env" | "statically-evaluated-fallback";
      readonly uncertaintyReason?: string;
      readonly reasonCode?: string;
    }
  | {
      readonly state: "dynamic" | "unknown";
      readonly expression: string;
      readonly reason: string;
      readonly evidence: readonly EvidenceRef[];
      readonly reasonCode?: string;
    };

export interface ResolvedImportTarget {
  readonly documentUri: DocumentUri;
  readonly variableDecl?: LocalVariableDeclaration;
  readonly inlineExprNode?: SyntaxNode;
  readonly importEvidence: EvidenceRef;
}

const MAX_RESOLUTION_DEPTH = 4;

/**
 * Unwraps transparent parenthetical and TypeScript type-assertion wrappers around an expression.
 */
export function unwrapTransparentExpression(node: SyntaxNode): SyntaxNode {
  let curr = node;
  let guard = 0;
  while (guard < 8) {
    guard++;
    if (curr.kind === "parenthesized_expression") {
      const inner = curr.namedChildren()[0];
      if (!inner) break;
      curr = inner;
      continue;
    }
    if (
      curr.kind === "as_expression" ||
      curr.kind === "satisfies_expression" ||
      curr.kind === "non_null_expression" ||
      curr.kind === "type_assertion"
    ) {
      const expr = curr.childForField("expression") ?? curr.namedChildren()[0];
      if (!expr) break;
      curr = expr;
      continue;
    }
    break;
  }
  return curr;
}

/**
 * Normalizes a literal URL or path string into a base prefix pathname (trailing slash trimmed).
 */
export function extractPathnamePrefix(raw: string): {
  pathname: string;
  rawValue: string;
  hadOrigin: boolean;
} {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { pathname: "", rawValue: raw, hadOrigin: false };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return {
        pathname: parsed.pathname.replace(/\/+$/, ""),
        rawValue: raw,
        hadOrigin: true
      };
    } catch {
      return { pathname: "", rawValue: raw, hadOrigin: true };
    }
  }

  return {
    pathname: trimmed.replace(/\/+$/, ""),
    rawValue: raw,
    hadOrigin: false
  };
}

/**
 * Joins a resolved client base URL prefix and request path strictly according to HTTP URL composition.
 * - Absolute request URLs (`http://` / `https://`) bypass `basePrefix` and resolve to their own pathname.
 * - Relative/rooted paths preserve repeated segments (e.g., `/api/v1` + `/api/v1/x` -> `/api/v1/api/v1/x`).
 */
export function joinClientBaseUrl(basePrefix: string, rawRequestPath: string): string {
  const normReq = rawRequestPath.trim();
  if (/^https?:\/\//i.test(normReq)) {
    try {
      return new URL(normReq).pathname || "/";
    } catch {
      return normReq;
    }
  }

  const normBase = basePrefix.trim();
  if (!normBase || normBase === "/") {
    return normReq.startsWith("/") ? normReq : "/" + normReq;
  }
  if (!normReq || normReq === "/") {
    return normBase.startsWith("/") ? normBase.replace(/\/+$/, "") || "/" : "/" + normBase.replace(/\/+$/, "");
  }

  const cleanBase = (normBase.startsWith("/") ? normBase : "/" + normBase).replace(/\/+$/, "");
  const cleanReq = normReq.startsWith("/") ? normReq : "/" + normReq;
  return cleanBase + cleanReq;
}

/**
 * Checks whether a call expression is strictly a trailing-slash/whitespace sanitizer
 * (e.g., `expr.trim()`, `expr.replace(/\/+$/, "")`, `expr.replace(/\/$/, "")`).
 */
function unwrapTrailingSlashSanitizer(node: SyntaxNode): SyntaxNode | undefined {
  if (node.kind !== "call_expression") {
    return undefined;
  }
  const fnNode = node.childForField("function") ?? node.namedChildren()[0];
  if (!fnNode || fnNode.kind !== "member_expression") {
    return undefined;
  }

  const objNode = fnNode.childForField("object") ?? fnNode.namedChildren()[0];
  const propNode = fnNode.childForField("property") ?? fnNode.namedChildren()[1];
  if (!objNode || !propNode) {
    return undefined;
  }

  const method = propNode.text();
  const args = node.childForField("arguments")?.namedChildren() ?? [];

  if (method === "trim" && args.length === 0) {
    return objNode;
  }

  if ((method === "replace" || method === "replaceAll") && args.length === 2) {
    const patternNode = args[0];
    const replacementNode = args[1];
    if (
      replacementNode.kind === "string" &&
      replacementNode.text().slice(1, -1) === "" &&
      patternNode.kind === "regex"
    ) {
      const patternText = patternNode.text();
      if (/^\/\\\/(?:\+|\*)?\$\/[gimsuy]*$/.test(patternText)) {
        return objNode;
      }
    }
  }

  return undefined;
}

/**
 * Checks whether an expression reads an environment or runtime configuration value
 * (e.g. `import.meta.env.VITE_API_BASE_URL`, `process.env.API_URL`).
 */
export function isEnvOrRuntimeLookup(node: SyntaxNode): boolean {
  const unwrapped = unwrapTransparentExpression(node);
  const text = unwrapped.text().replace(/\s+/g, "");
  return (
    text.startsWith("import.meta.env") ||
    text.startsWith("import.meta?.env") ||
    text.startsWith("process.env") ||
    text.startsWith("process?.env") ||
    /^window\.__(?:ENV|APP_CONFIG|RUNTIME_CONFIG)__/.test(text) ||
    /^globalThis\.__(?:ENV|APP_CONFIG|RUNTIME_CONFIG)__/.test(text)
  );
}

export interface ClassifiedEnvLookup {
  readonly kind: "import-meta-env" | "process-env" | "runtime-global";
  readonly variable?: string;
  readonly expression: string;
}

/**
 * Classifies an environment lookup expression such as `import.meta.env.VITE_API_BASE_URL`,
 * `process.env.API_URL`, or `window.__ENV__.API_URL`. Returns undefined for unsupported
 * dynamic constructions such as `import.meta.env[key]`.
 */
export function classifyEnvLookup(node: SyntaxNode): ClassifiedEnvLookup | undefined {
  const unwrapped = unwrapTransparentExpression(node);
  const text = unwrapped.text().replace(/\s+/g, "");
  const importMeta = /^(?:import\.meta|import\.meta\??\.env)\??\.env(?:\.([A-Za-z_$][A-Za-z0-9_$]*)|\[["']([^"']+)["']\])$/.exec(
    text
  );
  if (importMeta) {
    return {
      kind: "import-meta-env",
      variable: importMeta[1] ?? importMeta[2],
      expression: unwrapped.text()
    };
  }
  const processEnv = /^process\??\.env(?:\.([A-Za-z_$][A-Za-z0-9_$]*)|\[["']([^"']+)["']\])$/.exec(
    text
  );
  if (processEnv) {
    return {
      kind: "process-env",
      variable: processEnv[1] ?? processEnv[2],
      expression: unwrapped.text()
    };
  }
  const runtimeGlobal = /^(?:window|globalThis)\.__(?:ENV|APP_CONFIG|RUNTIME_CONFIG)__(?:\.([A-Za-z_$][A-Za-z0-9_$]*)|\[["']([^"']+)["']\])$/.exec(
    text
  );
  if (runtimeGlobal) {
    return {
      kind: "runtime-global",
      variable: runtimeGlobal[1] ?? runtimeGlobal[2],
      expression: unwrapped.text()
    };
  }
  return undefined;
}

type EnvLookupResult =
  | {
      readonly status: "present";
      readonly variable: string;
      readonly value: string;
      readonly evidence: readonly EvidenceRef[];
    }
  | {
      readonly status: "absent";
      readonly variable: string;
      readonly reason: string;
      readonly evidence: readonly EvidenceRef[];
    }
  | {
      readonly status: "unknown";
      readonly variable?: string;
      readonly reason: string;
      readonly evidence: readonly EvidenceRef[];
    };

function resolveEnvLookup(
  lookup: ClassifiedEnvLookup,
  documentUri: DocumentUri,
  resolver?: LocalReferenceResolver
): EnvLookupResult {
  const environment = resolver?.workspaceEnvironment;
  if (!environment) {
    return {
      status: "unknown",
      ...(lookup.variable ? { variable: lookup.variable } : {}),
      reason: `Workspace environment resolution is not configured for '${lookup.expression}'`,
      evidence: []
    };
  }
  if (lookup.kind === "import-meta-env") {
    if (!lookup.variable) {
      return {
        status: "unknown",
        reason: `Dynamic import.meta.env expression '${lookup.expression}' cannot be statically resolved`,
        evidence: []
      };
    }
    return environment.resolveImportMetaEnv(lookup.variable, documentUri);
  }
  if (lookup.kind === "process-env") {
    if (!lookup.variable) {
      return {
        status: "unknown",
        reason: `Dynamic process.env expression '${lookup.expression}' cannot be statically resolved`,
        evidence: []
      };
    }
    return environment.resolveProcessEnv(lookup.variable, documentUri);
  }
  return environment.resolveRuntimeGlobal(lookup.variable, documentUri);
}

function buildEnvPresentResolution(
  node: SyntaxNode,
  lookup: { variable: string; value: string; evidence: readonly EvidenceRef[] },
  documentUri: DocumentUri,
  resolver?: LocalReferenceResolver
): BaseUrlResolution {
  const extracted = extractPathnamePrefix(lookup.value);
  return {
    state: "resolved",
    prefix: extracted.pathname,
    rawValue: lookup.value,
    strength: "resolved",
    provenance: "workspace-env",
    envVariable: lookup.variable,
    envExpression: node.text(),
    evidence: [
      ...lookup.evidence,
      makeEvidence(
        node,
        documentUri,
        resolver?.index,
        "project-configuration",
        "resolved",
        `Environment expression '${node.text()}' resolved from workspace Vite configuration`
      )
    ]
  };
}

function buildVerifiedFallbackResolution(
  node: SyntaxNode,
  fallbackRes: Extract<BaseUrlResolution, { state: "resolved" }>,
  lookup: { variable?: string; reason?: string; evidence: readonly EvidenceRef[] },
  envExpression: string
): BaseUrlResolution {
  void node;
  return {
    state: "resolved",
    prefix: fallbackRes.prefix,
    rawValue: fallbackRes.rawValue,
    strength: "resolved",
    fallbackUsed: false,
    provenance: "statically-evaluated-fallback",
    ...(lookup.variable ? { envVariable: lookup.variable } : {}),
    envExpression,
    evidence: [...lookup.evidence, ...fallbackRes.evidence]
  };
}

function tryEvaluateTemplateCompletely(
  node: SyntaxNode,
  subs: readonly SyntaxNode[],
  documentUri: DocumentUri,
  resolver?: LocalReferenceResolver
): BaseUrlResolution | undefined {
  const text = node.text();
  let out = "";
  let cursor = node.range.start + 1;
  const envEvidence: EvidenceRef[] = [];

  for (const sub of subs) {
    out += text.slice(cursor - node.range.start, sub.range.start - node.range.start);
    const expr = sub.childForField("expression") ?? sub.namedChildren()[0];
    if (!expr) return undefined;
    const unwrapped = unwrapTransparentExpression(expr);

    let value: string | undefined;
    if (unwrapped.kind === "string") {
      value = unwrapped.text().slice(1, -1);
    } else if (unwrapped.kind === "template_string" && !unwrapped.text().includes("${")) {
      value = unwrapped.text().slice(1, -1);
    } else if (unwrapped.kind === "number" || unwrapped.kind === "true" || unwrapped.kind === "false") {
      value = unwrapped.text();
    } else if (unwrapTrailingSlashSanitizer(unwrapped)) {
      value = undefined;
    } else {
      const classified = classifyEnvLookup(unwrapped);
      if (classified) {
        const lookup = resolveEnvLookup(classified, documentUri, resolver);
        if (lookup.status === "present") {
          value = lookup.value;
          envEvidence.push(...lookup.evidence);
        } else {
          return undefined;
        }
      } else if (unwrapped.kind === "identifier" && resolver) {
        const constRes = resolver.resolveConstant<string | number | boolean>(
          unwrapped.text(),
          documentUri,
          unwrapped.range
        );
        if (constRes.state === "resolved" && constRes.value !== null) {
          value = String(constRes.value);
        } else {
          return undefined;
        }
      } else {
        return undefined;
      }
    }
    if (value === undefined) return undefined;
    out += value;
    cursor = sub.range.end;
  }
  out += text.slice(cursor - node.range.start, text.length - 1);

  const extracted = extractPathnamePrefix(out);
  const evidence: EvidenceRef[] = [
    ...envEvidence,
    makeEvidence(
      node,
      documentUri,
      resolver?.index,
      envEvidence.length > 0 ? "project-configuration" : "literal-syntax",
      "resolved",
      envEvidence.length > 0
        ? "Statically evaluated template base URL using resolved workspace environment values"
        : "Statically evaluated template base URL"
    )
  ];
  return {
    state: "resolved",
    prefix: extracted.pathname,
    rawValue: out,
    strength: "resolved",
    ...(envEvidence.length > 0 ? { provenance: "workspace-env" as const } : {}),
    evidence
  };
}

function makeCjsImportEvidence(
  node: SyntaxNode,
  uri: DocumentUri,
  index: LocalDeclarationIndex,
  description: string
): EvidenceRef {
  return makeEvidence(node, uri, index, "local-declaration", "resolved", description);
}

function resolveExpressionTargetInDocument(
  exprNode: SyntaxNode,
  docUri: DocumentUri,
  index: LocalDeclarationIndex,
  importEvidence: EvidenceRef,
  visited: Set<string>,
  depth: number
): ResolvedImportTarget | undefined {
  if (depth > MAX_RESOLUTION_DEPTH) {
    return undefined;
  }

  const unwrapped = unwrapTransparentExpression(exprNode);

  if (unwrapped.kind === "identifier" || unwrapped.kind === "shorthand_property_identifier") {
    const identName = unwrapped.text();
    const visitKey = `${docUri}#sym:${identName}`;
    if (!visited.has(visitKey)) {
      const nextVisited = new Set(visited);
      nextVisited.add(visitKey);

      const vars = index.getDeclarationsByKind("variable", docUri) as readonly LocalVariableDeclaration[];
      const localVar = vars.find((v) => v.name === identName);
      if (localVar) {
        if (localVar.isConstant && localVar.initializerNode) {
          const initUnwrapped = unwrapTransparentExpression(localVar.initializerNode);
          if (initUnwrapped.kind === "identifier" || isRequireCallNode(initUnwrapped)) {
            const nested = resolveExpressionTargetInDocument(
              initUnwrapped,
              docUri,
              index,
              importEvidence,
              nextVisited,
              depth + 1
            );
            if (nested) {
              return nested;
            }
          }
        }
        return {
          documentUri: docUri,
          variableDecl: localVar,
          importEvidence
        };
      }

      const importedChain = resolveImportedTargetDeclarationRecursive(
        identName,
        docUri,
        index,
        nextVisited,
        depth + 1
      );
      if (importedChain) {
        return {
          ...importedChain,
          importEvidence
        };
      }
    }
    return undefined;
  }

  if (isRequireCallNode(unwrapped)) {
    const reqSpec = extractRequireModuleSpecifier(unwrapped);
    if (reqSpec) {
      return resolveModuleMemberTarget(
        reqSpec,
        "default",
        "require",
        docUri,
        index,
        makeCjsImportEvidence(unwrapped, docUri, index, `CommonJS re-export require('${reqSpec}')`),
        visited,
        depth + 1
      );
    }
  }

  return {
    documentUri: docUri,
    inlineExprNode: unwrapped,
    importEvidence
  };
}

function isRequireCallNode(node: SyntaxNode): boolean {
  if (node.kind !== "call_expression") {
    return false;
  }
  const fnNode = node.childForField("function") ?? node.namedChildren()[0];
  return fnNode?.kind === "identifier" && fnNode.text() === "require";
}

function extractRequireModuleSpecifier(node: SyntaxNode): string | undefined {
  const args = node.childForField("arguments")?.namedChildren() ?? [];
  if (args.length === 1 && args[0].kind === "string") {
    return args[0].text().slice(1, -1);
  }
  return undefined;
}

function resolvePropertyFromObjectNode(
  objNode: SyntaxNode,
  propName: string,
  docUri: DocumentUri,
  index: LocalDeclarationIndex,
  importEvidence: EvidenceRef,
  visited: Set<string>,
  depth: number
): ResolvedImportTarget | undefined {
  if (objNode.kind !== "object") {
    return undefined;
  }

  for (const child of objNode.namedChildren()) {
    if (child.kind === "pair") {
      const k = child.childForField("key") ?? child.namedChildren()[0];
      const v = child.childForField("value") ?? child.namedChildren()[1];
      const keyText = k?.text()?.replace(/^['"]|['"]$/g, "");
      if (keyText === propName && v) {
        return resolveExpressionTargetInDocument(v, docUri, index, importEvidence, visited, depth);
      }
    } else if (child.kind === "shorthand_property_identifier" && child.text() === propName) {
      return resolveExpressionTargetInDocument(child, docUri, index, importEvidence, visited, depth);
    }
  }

  return undefined;
}

/**
 * Resolves a named/default/require symbol target from a module specifier,
 * supporting both ESM exports/re-exports and CommonJS `module.exports` / `exports.*`.
 */
export function resolveModuleMemberTarget(
  moduleSpecifier: string,
  importedName: string | undefined,
  importKind: LocalImportDeclaration["importKind"],
  fromUri: DocumentUri,
  index: LocalDeclarationIndex,
  importEvidence: EvidenceRef,
  visited: Set<string> = new Set(),
  depth = 0
): ResolvedImportTarget | undefined {
  if (depth > MAX_RESOLUTION_DEPTH) {
    return undefined;
  }

  const effectiveName = importedName ?? (importKind === "named" ? undefined : "default");

  for (const targetUri of index.getDocumentUris()) {
    if (targetUri === fromUri) continue;
    if (!matchesModuleSpecifier(fromUri, moduleSpecifier, targetUri)) {
      continue;
    }

    const visitKey = `${targetUri}#${importKind}:${effectiveName ?? ""}`;
    if (visited.has(visitKey)) {
      continue;
    }
    const nextVisited = new Set(visited);
    nextVisited.add(visitKey);

    const targetVars = index.getDeclarationsByKind(
      "variable",
      targetUri
    ) as readonly LocalVariableDeclaration[];

    // 1. ESM named exports (also accessible to CommonJS `require` interop)
    if (effectiveName && effectiveName !== "default") {
      const directVar = targetVars.find((v) => v.exported && v.name === effectiveName);
      if (directVar) {
        if (directVar.isConstant && directVar.initializerNode?.kind === "identifier") {
          const chained = resolveExpressionTargetInDocument(
            directVar.initializerNode,
            targetUri,
            index,
            importEvidence,
            nextVisited,
            depth + 1
          );
          if (chained) return chained;
        }
        return {
          documentUri: targetUri,
          variableDecl: directVar,
          importEvidence
        };
      }

      const exportClauseMatch = (
        index.getDeclarationsByKind("export", targetUri) as readonly LocalExportDeclaration[]
      ).find((e) => !e.isDefault && e.name === effectiveName);
      if (exportClauseMatch?.targetSymbolName) {
        const refVar = targetVars.find((v) => v.name === exportClauseMatch.targetSymbolName);
        if (refVar) {
          return {
            documentUri: targetUri,
            variableDecl: refVar,
            importEvidence
          };
        }
      }
    }

    // 2. ESM default exports (`export default X` / `export default <expr>`)
    if (importKind === "default" || effectiveName === "default") {
      const exportsInTarget = index.getDeclarationsByKind(
        "export",
        targetUri
      ) as readonly LocalExportDeclaration[];
      const defExport = exportsInTarget.find((e) => e.isDefault);
      if (defExport?.targetSymbolName) {
        const refVar = targetVars.find((v) => v.name === defExport.targetSymbolName);
        if (refVar) {
          if (refVar.isConstant && refVar.initializerNode?.kind === "identifier") {
            const chained = resolveExpressionTargetInDocument(
              refVar.initializerNode,
              targetUri,
              index,
              importEvidence,
              nextVisited,
              depth + 1
            );
            if (chained) return chained;
          }
          return {
            documentUri: targetUri,
            variableDecl: refVar,
            importEvidence
          };
        }
      }

      const targetParsed = index.getParsedDocument(targetUri);
      if (targetParsed) {
        for (const top of targetParsed.root.namedChildren()) {
          if (top.kind === "export_statement" && top.children().some((c) => c.text() === "default")) {
            const valNode =
              top.childForField("value") ??
              top.childForField("declaration") ??
              top.namedChildren()[0];
            if (valNode) {
              const resolvedDefault = resolveExpressionTargetInDocument(
                valNode,
                targetUri,
                index,
                importEvidence,
                nextVisited,
                depth + 1
              );
              if (resolvedDefault) {
                return resolvedDefault;
              }
            }
          }
        }
      }
    }

    // 3. ESM re-exports (`export { a as b } from "./sub"`) and CommonJS exports (`module.exports`, `exports.x`)
    const targetParsed = index.getParsedDocument(targetUri);
    if (targetParsed) {
      for (const top of targetParsed.root.namedChildren()) {
        // 3a. ESM re-exports with `source` module string
        if (top.kind === "export_statement" && effectiveName) {
          const sourceNode = top.childForField("source");
          const exportClause = top.namedChildren().find((c) => c.kind === "export_clause");
          if (sourceNode && sourceNode.kind === "string" && exportClause) {
            const reSpec = sourceNode.text().slice(1, -1);
            for (const spec of exportClause.namedChildren()) {
              if (spec.kind !== "export_specifier") continue;
              const nameN = spec.childForField("name") ?? spec.namedChildren()[0];
              const aliasN = spec.childForField("alias");
              const exportedKey = (aliasN ?? nameN)?.text();
              const originalKey = nameN?.text();
              if (exportedKey === effectiveName && originalKey) {
                const subKind: LocalImportDeclaration["importKind"] =
                  originalKey === "default" ? "default" : "named";
                const reTarget = resolveModuleMemberTarget(
                  reSpec,
                  originalKey,
                  subKind,
                  targetUri,
                  index,
                  importEvidence,
                  nextVisited,
                  depth + 1
                );
                if (reTarget) {
                  return reTarget;
                }
              }
            }
          }
        }

        // 3b. CommonJS `module.exports = ...`, `exports.<prop> = ...`, `module.exports.<prop> = ...`
        if (top.kind === "expression_statement") {
          const expr = unwrapTransparentExpression(top.namedChildren()[0] ?? top);
          if (expr.kind !== "assignment_expression") continue;

          const left = expr.childForField("left") ?? expr.namedChildren()[0];
          const right = expr.childForField("right") ?? expr.namedChildren()[1];
          if (!left || !right || left.kind !== "member_expression") continue;

          const leftObj = left.childForField("object") ?? left.namedChildren()[0];
          const leftProp = left.childForField("property") ?? left.namedChildren()[1];
          if (!leftObj || !leftProp) continue;

          const leftObjText = leftObj.text().replace(/\s+/g, "");
          const leftPropText = leftProp.text();

          // `module.exports = <rhs>`
          if (leftObjText === "module" && leftPropText === "exports") {
            const rhsUnwrapped = unwrapTransparentExpression(right);
            if (effectiveName === "default") {
              const target = resolveExpressionTargetInDocument(
                rhsUnwrapped,
                targetUri,
                index,
                importEvidence,
                nextVisited,
                depth + 1
              );
              if (target) {
                return target;
              }
            } else if (effectiveName) {
              if (rhsUnwrapped.kind === "object") {
                const propTarget = resolvePropertyFromObjectNode(
                  rhsUnwrapped,
                  effectiveName,
                  targetUri,
                  index,
                  importEvidence,
                  nextVisited,
                  depth + 1
                );
                if (propTarget) {
                  return propTarget;
                }
              } else if (rhsUnwrapped.kind === "identifier") {
                const holderVar = targetVars.find((v) => v.name === rhsUnwrapped.text());
                if (holderVar?.isConstant && holderVar.initializerNode) {
                  const holderInit = unwrapTransparentExpression(holderVar.initializerNode);
                  if (holderInit.kind === "object") {
                    const propTarget = resolvePropertyFromObjectNode(
                      holderInit,
                      effectiveName,
                      targetUri,
                      index,
                      importEvidence,
                      nextVisited,
                      depth + 1
                    );
                    if (propTarget) {
                      return propTarget;
                    }
                  }
                }
              } else if (isRequireCallNode(rhsUnwrapped)) {
                const reqSpec = extractRequireModuleSpecifier(rhsUnwrapped);
                if (reqSpec) {
                  const nested = resolveModuleMemberTarget(
                    reqSpec,
                    effectiveName,
                    "require",
                    targetUri,
                    index,
                    importEvidence,
                    nextVisited,
                    depth + 1
                  );
                  if (nested) {
                    return nested;
                  }
                }
              }
            }
          }

          // `exports.<prop> = <rhs>` or `module.exports.<prop> = <rhs>`
          if (
            (leftObjText === "exports" || leftObjText === "module.exports") &&
            effectiveName === leftPropText
          ) {
            const target = resolveExpressionTargetInDocument(
              right,
              targetUri,
              index,
              importEvidence,
              nextVisited,
              depth + 1
            );
            if (target) {
              return target;
            }
          }
        }
      }
    }
  }

  return undefined;
}

function resolveImportedTargetDeclarationRecursive(
  symbolName: string,
  fromUri: DocumentUri,
  index: LocalDeclarationIndex,
  visited: Set<string>,
  depth: number
): ResolvedImportTarget | undefined {
  const imports = index.getDeclarationsByKind(
    "import",
    fromUri
  ) as readonly LocalImportDeclaration[];
  const imp = imports.find((d) => d.name === symbolName);
  if (!imp) {
    return undefined;
  }

  return resolveModuleMemberTarget(
    imp.moduleSpecifier,
    imp.importedName,
    imp.importKind,
    fromUri,
    index,
    imp.evidence,
    visited,
    depth
  );
}

/**
 * Resolves a local or cross-module imported variable/default-export target (ESM or CommonJS)
 * in the workspace index up to bounded depth.
 */
export function resolveImportedTargetDeclaration(
  symbolName: string,
  fromUri: DocumentUri,
  index: LocalDeclarationIndex
): ResolvedImportTarget | undefined {
  return resolveImportedTargetDeclarationRecursive(symbolName, fromUri, index, new Set(), 0);
}

function makeEvidence(
  node: SyntaxNode,
  uri: DocumentUri,
  index: LocalDeclarationIndex | undefined,
  kind: EvidenceRef["kind"],
  strength: EvidenceRef["strength"],
  description: string
): EvidenceRef {
  const doc = index?.getDocument(uri);
  const source = doc
    ? new PositionMapper(doc.text, uri).toSourceSpanFromUtf16(node.range.start, node.range.end, uri)
    : {
        uri,
        range: node.range,
        start: { line: 0, character: 0 },
        end: { line: 0, character: 0 }
      };
  return {
    id: `ev-base-${node.range.start}-${node.range.end}`,
    kind,
    strength,
    source,
    description
  };
}

/**
 * Evaluates an AST base-URL / prefix expression conservatively with bounded depth and cycle checks.
 * Never coerces an unresolvable dynamic expression into an empty string.
 */
export function resolveBaseUrlExpression(
  exprNode: SyntaxNode,
  documentUri: DocumentUri,
  resolver?: LocalReferenceResolver,
  visited: Set<string> = new Set(),
  depth = 0
): BaseUrlResolution {
  if (depth > MAX_RESOLUTION_DEPTH) {
    return {
      state: "dynamic",
      expression: exprNode.text(),
      reason: `Base URL resolution depth exceeded for expression '${exprNode.text()}'`,
      evidence: []
    };
  }

  const node = unwrapTransparentExpression(exprNode);
  if (node.kind === "ERROR" || node.containsSyntaxError?.()) {
    return {
      state: "unknown",
      expression: node.text(),
      reason: `Syntax issue prevents resolving base URL expression '${node.text()}'`,
      evidence: []
    };
  }

  // 1. String literal
  if (node.kind === "string") {
    const raw = node.text().slice(1, -1);
    const extracted = extractPathnamePrefix(raw);
    return {
      state: "resolved",
      prefix: extracted.pathname,
      rawValue: raw,
      strength: "direct",
      evidence: [
        makeEvidence(
          node,
          documentUri,
          resolver?.index,
          "literal-syntax",
          "direct",
          `Literal base URL '${raw}'`
        )
      ]
    };
  }

  // 2. Template string
  if (node.kind === "template_string") {
    const subs = node.namedChildren().filter((c) => c.kind === "template_substitution");
    if (subs.length === 0) {
      const raw = node.text().slice(1, -1);
      const extracted = extractPathnamePrefix(raw);
      return {
        state: "resolved",
        prefix: extracted.pathname,
        rawValue: raw,
        strength: "direct",
        evidence: [
          makeEvidence(
            node,
            documentUri,
            resolver?.index,
            "literal-syntax",
            "direct",
            `Static template base URL '${raw}'`
          )
        ]
      };
    }

    // Resolve the full template when every substitution is statically knowable
    // (string/number literals, resolved constants, or workspace Vite environment values).
    const completeTemplate = tryEvaluateTemplateCompletely(node, subs, documentUri, resolver);
    if (completeTemplate) {
      return completeTemplate;
    }

    // Dynamic authority in `http(s)://${host}:${port}/static/prefix`:
    // safely extract the static pathname only if every substitution occurs strictly before the path slash.
    const fullText = node.text().slice(1, -1);
    const schemeMatch = /^https?:\/\//i.exec(fullText);
    if (schemeMatch) {
      const afterScheme = fullText.slice(schemeMatch[0].length);
      const slashOffset = afterScheme.indexOf("/");
      if (slashOffset >= 0) {
        const pathSuffix = afterScheme.slice(slashOffset);
        if (!pathSuffix.includes("${")) {
          const prefix = pathSuffix.replace(/\/+$/, "");
          return {
            state: "resolved",
            prefix,
            rawValue: fullText,
            strength: "resolved",
            evidence: [
              makeEvidence(
                node,
                documentUri,
                resolver?.index,
                "literal-syntax",
                "resolved",
                `Template URL with dynamic origin and static pathname prefix '${prefix}'`
              )
            ]
          };
        }
      }
    }

    return {
      state: "dynamic",
      expression: node.text(),
      reason: `Dynamic template substitutions in base URL '${node.text()}' cannot be statically resolved`,
      evidence: []
    };
  }

  // 3. Trailing-slash / trim sanitizer wrappers around a resolvable expression
  const unwrappedSanitizer = unwrapTrailingSlashSanitizer(node);
  if (unwrappedSanitizer) {
    return resolveBaseUrlExpression(unwrappedSanitizer, documentUri, resolver, visited, depth + 1);
  }

  // 3b. Standalone environment lookup (for example `const BASE = import.meta.env.VITE_API_BASE_URL`)
  const standaloneEnvLookup = classifyEnvLookup(node);
  if (standaloneEnvLookup) {
    const lookup = resolveEnvLookup(standaloneEnvLookup, documentUri, resolver);
    if (lookup.status === "present") {
      return buildEnvPresentResolution(node, lookup, documentUri, resolver);
    }
    if (lookup.status === "absent") {
      return {
        state: "unknown",
        expression: node.text(),
        reason: `${lookup.reason}; no fallback expression is present`,
        evidence: lookup.evidence,
        reasonCode: "env-fallback"
      };
    }
    return {
      state: "dynamic",
      expression: node.text(),
      reason: lookup.reason,
      evidence: lookup.evidence,
      reasonCode: "env-fallback"
    };
  }

  // 4. Nullish coalescing or logical-OR expressions (`left ?? right`, `left || right`)
  if (node.kind === "binary_expression") {
    const opNode = node.children().find((c) => c.text() === "??" || c.text() === "||");
    if (opNode) {
      const op = opNode.text() as "??" | "||";
      const left = node.childForField("left") ?? node.namedChildren()[0];
      const right = node.childForField("right") ?? node.namedChildren()[1];
      if (left && right) {
        const leftUnwrapped = unwrapTransparentExpression(left);
        const leftText = leftUnwrapped.text().replace(/\s+/g, "");

        const isStaticNullish =
          leftUnwrapped.kind === "null" ||
          leftUnwrapped.kind === "undefined" ||
          (leftUnwrapped.kind === "identifier" && leftUnwrapped.text() === "undefined") ||
          (leftUnwrapped.kind === "unary_expression" && leftText.startsWith("void"));

        if (isStaticNullish) {
          return resolveBaseUrlExpression(right, documentUri, resolver, visited, depth + 1);
        }

        const isStaticNonStringFalsy =
          leftUnwrapped.kind === "false" ||
          (leftUnwrapped.kind === "number" &&
            (leftUnwrapped.text() === "0" || leftUnwrapped.text() === "0.0")) ||
          (leftUnwrapped.kind === "identifier" && leftUnwrapped.text() === "NaN");

        if (isStaticNonStringFalsy) {
          if (op === "||") {
            return resolveBaseUrlExpression(right, documentUri, resolver, visited, depth + 1);
          }
          return {
            state: "dynamic",
            expression: node.text(),
            reason: `Non-string falsy operand '${left.text()}' in nullish coalescing expression cannot produce a base URL`,
            evidence: []
          };
        }

        const buildFallbackResolution = (
          fallbackRes: Extract<BaseUrlResolution, { state: "resolved" }>,
          envExprText: string,
          uncertaintyReason?: string
        ): BaseUrlResolution => ({
          state: "resolved",
          prefix: fallbackRes.prefix,
          rawValue: fallbackRes.rawValue,
          strength: "inferred",
          fallbackUsed: true,
          envExpression: envExprText,
          ...(uncertaintyReason ? { uncertaintyReason } : {}),
          reasonCode: "env-fallback",
          evidence: [
            makeEvidence(
              node,
              documentUri,
              resolver?.index,
              "project-configuration",
              "inferred",
              `Unverified runtime fallback candidate '${fallbackRes.rawValue}' for '${envExprText}'${uncertaintyReason ? ` (${uncertaintyReason})` : ""}`
            ),
            ...fallbackRes.evidence
          ]
        });

        if (isEnvOrRuntimeLookup(leftUnwrapped)) {
          const classified = classifyEnvLookup(leftUnwrapped);
          const envLookup = classified
            ? resolveEnvLookup(classified, documentUri, resolver)
            : {
                status: "unknown" as const,
                reason: `Environment expression '${left.text()}' uses unsupported dynamic construction`,
                evidence: [] as EvidenceRef[]
              };

          if (envLookup.status === "present") {
            // JavaScript semantics: `??` keeps an empty string; `||` treats it as falsy.
            if (envLookup.value.length > 0 || op === "??") {
              return buildEnvPresentResolution(leftUnwrapped, envLookup, documentUri, resolver);
            }
            const fallbackRes = resolveBaseUrlExpression(
              right,
              documentUri,
              resolver,
              visited,
              depth + 1
            );
            if (fallbackRes.state === "resolved") {
              return buildVerifiedFallbackResolution(
                leftUnwrapped,
                fallbackRes,
                {
                  variable: envLookup.variable,
                  reason: `'${op}' applies the static fallback because the variable is an empty string in the selected Vite environment`,
                  evidence: envLookup.evidence
                },
                left.text()
              );
            }
            return fallbackRes;
          }

          if (envLookup.status === "absent") {
            const fallbackRes = resolveBaseUrlExpression(
              right,
              documentUri,
              resolver,
              visited,
              depth + 1
            );
            if (fallbackRes.state === "resolved") {
              return buildVerifiedFallbackResolution(leftUnwrapped, fallbackRes, envLookup, left.text());
            }
            return fallbackRes;
          }

          const fallbackRes = resolveBaseUrlExpression(
            right,
            documentUri,
            resolver,
            visited,
            depth + 1
          );
          if (fallbackRes.state === "resolved") {
            return buildFallbackResolution(fallbackRes, left.text(), envLookup.reason);
          }
        } else {
          const leftRes = resolveBaseUrlExpression(
            left,
            documentUri,
            resolver,
            visited,
            depth + 1
          );

          if (leftRes.state === "unknown") {
            return leftRes;
          }

          if (leftRes.state === "resolved" && !leftRes.fallbackUsed) {
            if (leftRes.rawValue.length > 0) {
              // Non-empty string is neither nullish (`??`) nor falsy (`||`): left always wins.
              return leftRes;
            }
            // Empty string `""` is NOT nullish (`??`), but IS falsy (`||`).
            if (op === "??") {
              return leftRes;
            }
            return resolveBaseUrlExpression(right, documentUri, resolver, visited, depth + 1);
          }

          // Dynamic left or cascaded fallback left: preserve unverified fallback candidate
          const fallbackRes = resolveBaseUrlExpression(
            right,
            documentUri,
            resolver,
            visited,
            depth + 1
          );
          if (fallbackRes.state === "resolved") {
            const envLabel =
              leftRes.state === "resolved" && leftRes.envExpression
                ? leftRes.envExpression
                : left.text();
            return buildFallbackResolution(
              fallbackRes,
              envLabel,
              leftRes.state === "resolved" ? leftRes.uncertaintyReason : undefined
            );
          }
        }
      }
    }
  }

  // 5. Identifier: same-file constant or 1-hop imported constant
  if (node.kind === "identifier" && resolver?.index) {
    const identName = node.text();
    const visitKey = `${documentUri}#${identName}`;
    if (visited.has(visitKey)) {
      return {
        state: "unknown",
        expression: identName,
        reason: `Cyclic base URL reference detected at '${identName}'`,
        evidence: []
      };
    }

    const nextVisited = new Set(visited);
    nextVisited.add(visitKey);

    // 5a. Check constant resolution first for exact string literal
    const constRes = resolver.resolveConstant<string>(identName, documentUri, node.range);
    if (constRes.state === "resolved" && typeof constRes.value === "string") {
      const extracted = extractPathnamePrefix(constRes.value);
      return {
        state: "resolved",
        prefix: extracted.pathname,
        rawValue: constRes.value,
        strength: "resolved",
        evidence: constRes.evidence
      };
    }

    // 5b. Check local const variable initializer AST (supports env fallbacks, .replace(), etc.)
    const localVars = resolver.index.getDeclarationsByKind(
      "variable",
      documentUri
    ) as readonly LocalVariableDeclaration[];
    const matchingVars = localVars.filter((v) => v.name === identName);
    if (matchingVars.length === 1 && matchingVars[0].isConstant && matchingVars[0].initializerNode) {
      const initRes = resolveBaseUrlExpression(
        matchingVars[0].initializerNode,
        documentUri,
        resolver,
        nextVisited,
        depth + 1
      );
      if (initRes.state === "resolved") {
        return {
          ...initRes,
          strength: initRes.fallbackUsed ? "inferred" : "resolved",
          evidence: [matchingVars[0].evidence, ...initRes.evidence]
        };
      }
      return initRes;
    }

    // 5c. Check 1-hop imported constant / default export across workspace modules
    const importedTarget = resolveImportedTargetDeclaration(
      identName,
      documentUri,
      resolver.index
    );
    if (importedTarget) {
      if (importedTarget.variableDecl?.isConstant && importedTarget.variableDecl.initializerNode) {
        const targetRes = resolveBaseUrlExpression(
          importedTarget.variableDecl.initializerNode,
          importedTarget.documentUri,
          resolver,
          nextVisited,
          depth + 1
        );
        if (targetRes.state === "resolved") {
          return {
            ...targetRes,
            strength: targetRes.fallbackUsed ? "inferred" : "resolved",
            evidence: [
              importedTarget.importEvidence,
              importedTarget.variableDecl.evidence,
              ...targetRes.evidence
            ]
          };
        }
        return targetRes;
      }

      if (importedTarget.inlineExprNode) {
        const targetRes = resolveBaseUrlExpression(
          importedTarget.inlineExprNode,
          importedTarget.documentUri,
          resolver,
          nextVisited,
          depth + 1
        );
        if (targetRes.state === "resolved") {
          return {
            ...targetRes,
            strength: targetRes.fallbackUsed ? "inferred" : "resolved",
            evidence: [importedTarget.importEvidence, ...targetRes.evidence]
          };
        }
        return targetRes;
      }
    }
  }

  return {
    state: "dynamic",
    expression: node.text(),
    reason: `Base URL expression '${node.text()}' cannot be statically resolved`,
    evidence: []
  };
}
