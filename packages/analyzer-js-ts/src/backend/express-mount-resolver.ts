// Express router mount resolver as specified in UNDRIFT Phase 6.
// Discovers app.use(prefix, router) and router.use(prefix, childRouter) mount declarations,
// resolves imported/required router files across workspace documents, and computes effective routes.

import type {
  DocumentUri,
  EvidenceRef,
  ParsedDocument,
  SourceDocument,
  SourceSpan,
  SyntaxNode
} from "@undrift/core";
import { PositionMapper } from "@undrift/parser-tree-sitter";
import { resolveBaseUrlExpression } from "../project-index/base-url-resolver";
import type { LocalReferenceResolver } from "../project-index/local-reference-resolver";

export type ExpressBindingKind = "express-app" | "express-router" | "non-express";

export interface ExpressBindingsResult {
  readonly bindings: ReadonlyMap<string, ExpressBindingKind>;
  readonly nonExpressImports: ReadonlySet<string>;
}

/**
 * Checks whether a call_expression initializes an Express app or router from recognized factory origins.
 */
function classifyExpressFactoryCall(
  initNode: SyntaxNode,
  expressImports: ReadonlySet<string>,
  expressRouterImports: ReadonlySet<string>,
  nonExpressImports: ReadonlySet<string>
): ExpressBindingKind {
  if (initNode.kind !== "call_expression") {
    return "non-express";
  }

  const fnNode = initNode.childForField("function") ?? initNode.namedChildren()[0];
  if (!fnNode) {
    return "non-express";
  }

  // Direct call: express() or Router()
  if (fnNode.kind === "identifier") {
    const fnName = fnNode.text();
    if (expressImports.has(fnName)) {
      return "express-app";
    }
    if (expressRouterImports.has(fnName)) {
      return "express-router";
    }
    if (fnName === "express" && !nonExpressImports.has("express")) {
      return "express-app";
    }
    if (fnName === "Router" && !nonExpressImports.has("Router")) {
      return "express-router";
    }
    return "non-express";
  }

  // Member call: express.Router() or require("express").Router()
  if (fnNode.kind === "member_expression") {
    const objNode = fnNode.childForField("object") ?? fnNode.namedChildren()[0];
    const propNode = fnNode.childForField("property") ?? fnNode.namedChildren()[1];
    if (propNode?.text() === "Router" && objNode) {
      if (objNode.kind === "identifier") {
        const objName = objNode.text();
        if (expressImports.has(objName) || (objName === "express" && !nonExpressImports.has("express"))) {
          return "express-router";
        }
      } else if (objNode.kind === "call_expression") {
        const subFn = objNode.childForField("function") ?? objNode.namedChildren()[0];
        const subArgs = objNode.childForField("arguments")?.namedChildren() ?? [];
        if (
          subFn?.text() === "require" &&
          subArgs.length > 0 &&
          subArgs[0].kind === "string" &&
          subArgs[0].text().slice(1, -1) === "express"
        ) {
          return "express-router";
        }
      }
    }
  }

  // Chained require("express")()
  if (fnNode.kind === "call_expression") {
    const subFn = fnNode.childForField("function") ?? fnNode.namedChildren()[0];
    const subArgs = fnNode.childForField("arguments")?.namedChildren() ?? [];
    if (
      subFn?.text() === "require" &&
      subArgs.length > 0 &&
      subArgs[0].kind === "string" &&
      subArgs[0].text().slice(1, -1) === "express"
    ) {
      return "express-app";
    }
  }

  return "non-express";
}

/**
 * Tracks declaration-based Express application and router bindings within a parsed document.
 * Variable names alone never override known non-Express declarations or non-Express imports.
 */
export function collectExpressBindings(root: SyntaxNode): ExpressBindingsResult {
  const expressImports = new Set<string>();
  const expressRouterImports = new Set<string>();
  const nonExpressImports = new Set<string>();
  const bindings = new Map<string, ExpressBindingKind>();

  function collectImports(node: SyntaxNode): void {
    if (node.kind === "import_statement") {
      // Skip type-only imports
      if (node.text().trimStart().startsWith("import type")) {
        return;
      }
      const sourceNode = node.childForField("source") ?? node.namedChildren().find((c) => c.kind === "string");
      const specifier = sourceNode?.kind === "string" ? sourceNode.text().slice(1, -1) : undefined;
      const clause = node.namedChildren().find((c) => c.kind === "import_clause");
      if (clause && specifier !== undefined) {
        const isExpress = specifier === "express";
        for (const child of clause.namedChildren()) {
          if (child.kind === "identifier") {
            if (isExpress) {
              expressImports.add(child.text());
            } else {
              nonExpressImports.add(child.text());
            }
          } else if (child.kind === "namespace_import") {
            const nsIdent = child.namedChildren().find((c) => c.kind === "identifier");
            if (nsIdent) {
              if (isExpress) {
                expressImports.add(nsIdent.text());
              } else {
                nonExpressImports.add(nsIdent.text());
              }
            }
          } else if (child.kind === "named_imports") {
            for (const spec of child.namedChildren()) {
              if (spec.kind === "import_specifier") {
                const nameChild = spec.childForField("name") ?? spec.namedChildren()[0];
                const aliasChild = spec.childForField("alias") ?? spec.namedChildren()[1];
                const importedName = nameChild?.text();
                const localName = aliasChild ? aliasChild.text() : importedName;
                if (localName) {
                  if (isExpress && importedName === "Router") {
                    expressRouterImports.add(localName);
                  } else {
                    nonExpressImports.add(localName);
                  }
                }
              }
            }
          }
        }
      }
      return;
    }

    // CommonJS require("express")
    if (node.kind === "variable_declarator") {
      const nameNode = node.childForField("name") ?? node.namedChildren()[0];
      const valNode = node.childForField("value") ?? node.namedChildren()[1];
      if (valNode?.kind === "call_expression") {
        const fn = valNode.childForField("function") ?? valNode.namedChildren()[0];
        const args = valNode.childForField("arguments")?.namedChildren() ?? [];
        if (fn?.text() === "require" && args.length > 0 && args[0].kind === "string") {
          const reqSpec = args[0].text().slice(1, -1);
          const isExpress = reqSpec === "express";
          if (nameNode?.kind === "identifier") {
            if (isExpress) {
              expressImports.add(nameNode.text());
            } else {
              nonExpressImports.add(nameNode.text());
            }
          } else if (nameNode?.kind === "object_pattern") {
            for (const prop of nameNode.namedChildren()) {
              if (prop.kind === "shorthand_property_identifier_pattern") {
                const sym = prop.text();
                if (isExpress && sym === "Router") {
                  expressRouterImports.add(sym);
                } else {
                  nonExpressImports.add(sym);
                }
              } else if (prop.kind === "pair_pattern") {
                const key = prop.childForField("key") ?? prop.namedChildren()[0];
                const val = prop.childForField("value") ?? prop.namedChildren()[1];
                if (val?.kind === "identifier") {
                  if (isExpress && key?.text() === "Router") {
                    expressRouterImports.add(val.text());
                  } else {
                    nonExpressImports.add(val.text());
                  }
                }
              }
            }
          }
        }
      }
    }

    for (const child of node.namedChildren()) {
      collectImports(child);
    }
  }

  function collectVariableBindings(node: SyntaxNode): void {
    if (node.kind === "variable_declarator") {
      const nameNode = node.childForField("name") ?? node.namedChildren()[0];
      const valNode = node.childForField("value") ?? node.namedChildren()[1];
      if (nameNode?.kind === "identifier" && valNode) {
        const varName = nameNode.text();
        // Skip require("express") module import binding itself
        const isPlainExpressRequire =
          expressImports.has(varName) &&
          valNode.kind === "call_expression" &&
          (valNode.childForField("function") ?? valNode.namedChildren()[0])?.text() === "require";
        if (!isPlainExpressRequire) {
          const kind = classifyExpressFactoryCall(
            valNode,
            expressImports,
            expressRouterImports,
            nonExpressImports
          );
          bindings.set(varName, kind);
        }
      }
    }

    for (const child of node.namedChildren()) {
      collectVariableBindings(child);
    }
  }

  collectImports(root);
  collectVariableBindings(root);
  return { bindings, nonExpressImports };
}

export interface ExpressMountInfo {
  readonly mountingDocUri: DocumentUri;
  readonly mountingRouterName?: string;
  readonly mountPrefix: string;
  readonly targetModuleSpecifier?: string;
  readonly targetDocUri?: DocumentUri;
  readonly targetRouterName?: string;
  readonly isDynamic?: boolean;
  readonly dynamicReason?: string;
  readonly sourceSpan: SourceSpan;
}

/**
 * Normalizes document URIs and paths to use forward slashes.
 */
export function normalizePath(pathStr: string): string {
  return pathStr.replace(/\\/g, "/");
}

/**
 * Combines a mount prefix and a child route path into an effective path.
 * Ensures no duplicate or missing slashes while preserving repeated path segments faithfully
 * (e.g. '/api/v1' + '/api/v1/users' -> '/api/v1/api/v1/users').
 */
export function combineRoutePaths(prefix: string, childPath: string): string {
  const normPrefix = prefix.trim();
  const normChild = childPath.trim();

  if (!normPrefix || normPrefix === "/") {
    return normChild.startsWith("/") ? normChild : "/" + normChild;
  }
  if (!normChild || normChild === "/") {
    return normPrefix.startsWith("/") ? normPrefix : "/" + normPrefix;
  }

  const cleanPrefix = normPrefix.startsWith("/")
    ? normPrefix.replace(/\/+$/, "")
    : "/" + normPrefix.replace(/\/+$/, "");

  const cleanChild = normChild.startsWith("/") ? normChild : "/" + normChild;

  return cleanPrefix + cleanChild;
}

/**
 * Resolves a relative module specifier (e.g. './routes/authRoutes.js')
 * against the directory of the mounting document.
 */
export function resolveRelativeSpecifier(
  mountingDocUri: DocumentUri,
  moduleSpecifier: string,
  knownDocUris: Iterable<DocumentUri>
): DocumentUri | undefined {
  if (!moduleSpecifier.startsWith(".")) {
    return undefined;
  }

  const normMountingUri = normalizePath(mountingDocUri);
  let prefix = "";
  let pathOnly = normMountingUri;

  if (normMountingUri.startsWith("file:///")) {
    prefix = "file:///";
    pathOnly = normMountingUri.slice(8);
  } else if (normMountingUri.startsWith("file://")) {
    prefix = "file://";
    pathOnly = normMountingUri.slice(7);
  } else if (normMountingUri.startsWith("/")) {
    prefix = "/";
    pathOnly = normMountingUri.slice(1);
  }

  const lastSlash = pathOnly.lastIndexOf("/");
  const dir = lastSlash >= 0 ? pathOnly.slice(0, lastSlash) : "";

  // Normalize path segments (handles ./ and ../)
  const parts = (dir ? dir.split("/") : []).concat(moduleSpecifier.split("/"));
  const resolvedParts: string[] = [];

  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      resolvedParts.pop();
    } else {
      resolvedParts.push(part);
    }
  }

  const candidateBase = prefix + resolvedParts.join("/");

  // Try direct match, standard extensions (.js, .ts, .jsx, .tsx, /index.js, /index.ts)
  const candidateExtensions = [
    "",
    ".js",
    ".ts",
    ".jsx",
    ".tsx",
    ".mjs",
    ".cjs",
    "/index.js",
    "/index.ts"
  ];

  const knownList = Array.from(knownDocUris).map((u) => ({
    original: u,
    normalized: normalizePath(u)
  }));

  const baseCandidates = [candidateBase];
  // Handle TypeScript ESM specifiers that use runtime extensions (.js/.jsx/.mjs/.cjs -> .ts/.tsx/.mts/.cts)
  if (candidateBase.endsWith(".js")) {
    baseCandidates.push(candidateBase.slice(0, -3) + ".ts", candidateBase.slice(0, -3) + ".tsx");
  } else if (candidateBase.endsWith(".jsx")) {
    baseCandidates.push(candidateBase.slice(0, -4) + ".tsx");
  } else if (candidateBase.endsWith(".mjs")) {
    baseCandidates.push(candidateBase.slice(0, -4) + ".mts");
  } else if (candidateBase.endsWith(".cjs")) {
    baseCandidates.push(candidateBase.slice(0, -4) + ".cts");
  }

  for (const base of baseCandidates) {
    for (const ext of candidateExtensions) {
      const candidate = base + ext;
      const match = knownList.find(
        (k) =>
          k.normalized === candidate ||
          k.normalized.endsWith("/" + candidate) ||
          candidate.endsWith("/" + k.normalized)
      );
      if (match) {
        return match.original;
      }
    }
  }

  // Fallback: return candidate with .js extension if not in knownList
  const fallbackExt =
    candidateBase.endsWith(".js") ||
    candidateBase.endsWith(".ts") ||
    candidateBase.endsWith(".jsx") ||
    candidateBase.endsWith(".tsx")
      ? ""
      : ".js";
  return candidateBase + fallbackExt;
}

/**
 * Scans a parsed document for imports and requires, returning a map of bound names to module specifiers.
 */
export function extractImportMap(parsed: ParsedDocument): Map<string, string> {
  const importMap = new Map<string, string>();

  function walk(node: SyntaxNode): void {
    // 1. ES import statement: import router from './path'; or import { router } from './path';
    if (node.kind === "import_statement") {
      const sourceNode = node.childForField("source");
      if (sourceNode && sourceNode.kind === "string") {
        const specifier = sourceNode.text().slice(1, -1);
        const clause = node.namedChildren().find((c) => c.kind === "import_clause");
        if (clause) {
          for (const child of clause.namedChildren()) {
            if (child.kind === "identifier") {
              importMap.set(child.text(), specifier);
            } else if (child.kind === "named_imports") {
              for (const spec of child.namedChildren()) {
                if (spec.kind === "import_specifier") {
                  const nameChild = spec.childForField("name") ?? spec.namedChildren()[0];
                  const aliasChild = spec.childForField("alias") ?? spec.namedChildren()[1];
                  const bound = aliasChild ? aliasChild.text() : nameChild?.text();
                  if (bound) {
                    importMap.set(bound, specifier);
                  }
                }
              }
            }
          }
        }
      }
      return;
    }

    // 2. CommonJS require: const router = require('./path');
    if (node.kind === "variable_declarator") {
      const nameNode = node.childForField("name") ?? node.namedChildren()[0];
      const valNode = node.childForField("value") ?? node.namedChildren()[1];
      if (nameNode && valNode && valNode.kind === "call_expression") {
        const fn = valNode.childForField("function") ?? valNode.namedChildren()[0];
        const args = valNode.childForField("arguments")?.namedChildren() ?? [];
        if (fn?.text() === "require" && args.length > 0 && args[0].kind === "string") {
          const specifier = args[0].text().slice(1, -1);
          if (nameNode.kind === "identifier") {
            importMap.set(nameNode.text(), specifier);
          }
        }
      }
    }

    for (const child of node.namedChildren()) {
      walk(child);
    }
  }

  walk(parsed.root);
  return importMap;
}

/**
 * Discovers Express mount calls: `app.use(prefix, router)` or `router.use(prefix, childRouter)`.
 */
export function discoverExpressMounts(
  document: SourceDocument,
  parsed: ParsedDocument,
  knownDocUris: Iterable<DocumentUri>,
  resolver?: LocalReferenceResolver
): ExpressMountInfo[] {
  const mounts: ExpressMountInfo[] = [];
  const mapper = new PositionMapper(document.text, document.uri);
  const importMap = extractImportMap(parsed);
  const { bindings, nonExpressImports } = collectExpressBindings(parsed.root);

  function walk(node: SyntaxNode, isRoot = true): void {
    if (!isRoot && (node.kind === "ERROR" || node.isMissingToken?.())) {
      return;
    }

    if (node.kind === "call_expression" && !node.containsSyntaxError?.()) {
      const fnNode = node.childForField("function") ?? node.namedChildren()[0];
      if (fnNode && fnNode.kind === "member_expression") {
        const propNode = fnNode.childForField("property") ?? fnNode.namedChildren()[1];
        const objNode = fnNode.childForField("object") ?? fnNode.namedChildren()[0];

        if (propNode?.text() === "use" && objNode) {
          const receiver = objNode.text();
          let isExpressReceiver = false;
          if (objNode.kind === "identifier") {
            const declared = bindings.get(receiver);
            if (declared === "express-app" || declared === "express-router") {
              isExpressReceiver = true;
            } else if (declared === "non-express") {
              isExpressReceiver = false;
            } else if (!nonExpressImports.has(receiver)) {
              isExpressReceiver =
                receiver === "app" ||
                receiver === "router" ||
                receiver === "server";
            }
          } else if (objNode.kind === "member_expression") {
            const subProp = objNode.childForField("property") ?? objNode.namedChildren()[1];
            isExpressReceiver = subProp?.text() === "router" || subProp?.text() === "app";
          }

          if (isExpressReceiver) {
            const argsNode = node.childForField("arguments");
            const args = argsNode ? argsNode.namedChildren() : [];

            // A route mount requires at least 2 arguments: prefix and router handler
            // e.g. app.use('/api/users', userRoutes) or app.use('/api', require('./routes'))
            if (args.length >= 2) {
              const prefixArg = args[0];
              const routerArg = args[args.length - 1]; // target router is typically the last arg

              let mountPrefix: string | undefined;
              let isDynamic = false;
              let dynamicReason: string | undefined;

              if (prefixArg.kind === "string") {
                const raw = prefixArg.text().slice(1, -1);
                // Must start with '/' to be an Express route mount prefix
                if (raw.startsWith("/")) {
                  mountPrefix = raw;
                }
              } else if (prefixArg.kind === "template_string") {
                // Static template without substitutions
                const subs = prefixArg
                  .namedChildren()
                  .filter((c) => c.kind === "template_substitution");
                if (subs.length === 0) {
                  const raw = prefixArg.text().slice(1, -1);
                  if (raw.startsWith("/")) {
                    mountPrefix = raw;
                  }
                } else {
                  isDynamic = true;
                  dynamicReason = `Dynamic mount prefix template in Express use(): ${prefixArg.text()}`;
                }
              } else {
                const resolvedPrefix = resolveBaseUrlExpression(
                  prefixArg,
                  document.uri,
                  resolver
                );
                if (resolvedPrefix.state === "resolved" && !resolvedPrefix.fallbackUsed) {
                  const candidate =
                    resolvedPrefix.rawValue.trim() === "/" ? "/" : resolvedPrefix.prefix;
                  if (candidate.startsWith("/")) {
                    mountPrefix = candidate;
                  }
                } else {
                  isDynamic = true;
                  dynamicReason = `Dynamic mount prefix expression in Express use(): ${prefixArg.text()}`;
                }
              }

              if (mountPrefix || isDynamic) {
                const callSpan = mapper.toSourceSpanFromUtf16(
                  node.range.start,
                  node.range.end,
                  document.uri
                );

                let targetModuleSpecifier: string | undefined;
                let targetDocUri: DocumentUri | undefined;
                let targetRouterName: string | undefined;

                // Case A: Inline require('./routes/...')
                if (routerArg.kind === "call_expression") {
                  const subFn = routerArg.childForField("function") ?? routerArg.namedChildren()[0];
                  const subArgs = routerArg.childForField("arguments")?.namedChildren() ?? [];
                  if (
                    subFn?.text() === "require" &&
                    subArgs.length > 0 &&
                    subArgs[0].kind === "string"
                  ) {
                    targetModuleSpecifier = subArgs[0].text().slice(1, -1);
                    targetDocUri = resolveRelativeSpecifier(
                      document.uri,
                      targetModuleSpecifier,
                      knownDocUris
                    );
                  }
                } else if (routerArg.kind === "identifier") {
                  // Case B: Identifier imported from module
                  const ident = routerArg.text();
                  targetRouterName = ident;
                  if (importMap.has(ident)) {
                    targetModuleSpecifier = importMap.get(ident);
                    if (targetModuleSpecifier) {
                      targetDocUri = resolveRelativeSpecifier(
                        document.uri,
                        targetModuleSpecifier,
                        knownDocUris
                      );
                    }
                  }
                }

                mounts.push({
                  mountingDocUri: document.uri,
                  mountingRouterName: objNode.kind === "identifier" ? receiver : undefined,
                  mountPrefix: mountPrefix ?? "",
                  targetModuleSpecifier,
                  targetDocUri,
                  targetRouterName,
                  isDynamic,
                  dynamicReason,
                  sourceSpan: callSpan
                });
              }
            }
          }
        }
      }
    }

    for (const child of node.namedChildren()) {
      walk(child, false);
    }
  }

  walk(parsed.root);
  return mounts;
}

/**
 * Resolved router mount map for a workspace.
 * Maps document URIs and local router names to their effective mount prefixes and mount evidence.
 */
export class ExpressMountRegistry {
  private readonly documentMounts = new Map<
    DocumentUri,
    Array<{ prefix: string; mount: ExpressMountInfo }>
  >();

  private readonly localRouterMounts = new Map<
    string,
    Array<{ prefix: string; mount: ExpressMountInfo }>
  >();

  /**
   * Builds an ExpressMountRegistry by discovering mounts across all parsed workspace documents
   * and computing effective composite mount prefixes (resolving nested mounts).
   */
  public static build(
    entries: Array<{ document: SourceDocument; parsed: ParsedDocument }> | readonly ParsedDocument[],
    resolver?: LocalReferenceResolver
  ): ExpressMountRegistry {
    const registry = new ExpressMountRegistry();
    const docUris = entries.map((e) => ("document" in e ? e.document.uri : e.source.uri));
    const directDocEdges = new Map<
      DocumentUri,
      Array<{ prefix: string; mount: ExpressMountInfo }>
    >();
    const directLocalEdges = new Map<string, Array<{ prefix: string; mount: ExpressMountInfo }>>();

    for (const entry of entries) {
      const doc = "document" in entry ? entry.document : entry.source;
      const parsed = "parsed" in entry ? entry.parsed : entry;
      const mounts = discoverExpressMounts(doc, parsed, docUris, resolver);
      for (const mount of mounts) {
        if (mount.targetDocUri) {
          const norm = normalizePath(mount.targetDocUri);
          const list = directDocEdges.get(norm) ?? [];
          list.push({ prefix: mount.mountPrefix, mount });
          directDocEdges.set(norm, list);
        }
        if (mount.targetRouterName) {
          const key = `${normalizePath(mount.mountingDocUri)}#${mount.targetRouterName}`;
          const list = directLocalEdges.get(key) ?? [];
          list.push({ prefix: mount.mountPrefix, mount });
          directLocalEdges.set(key, list);
        }
      }
    }

    const expandMount = (
      item: { prefix: string; mount: ExpressMountInfo },
      visitedDocs: Set<string>,
      visitedKeys: Set<string>
    ): Array<{ prefix: string; mount: ExpressMountInfo }> => {
      const parentDoc = normalizePath(item.mount.mountingDocUri);
      const localKey = item.mount.mountingRouterName
        ? `${parentDoc}#${item.mount.mountingRouterName}`
        : undefined;

      // Prefer explicit local parent router chain if present inside the same file
      if (localKey && !visitedKeys.has(localKey)) {
        const localParents = directLocalEdges.get(localKey);
        if (localParents && localParents.length > 0) {
          const nextVisitedKeys = new Set(visitedKeys);
          nextVisitedKeys.add(localKey);
          const expanded: Array<{ prefix: string; mount: ExpressMountInfo }> = [];
          for (const pEdge of localParents) {
            for (const pResolved of expandMount(pEdge, visitedDocs, nextVisitedKeys)) {
              const composite = combineRoutePaths(pResolved.prefix, item.prefix);
              expanded.push({ prefix: composite, mount: item.mount });
            }
          }
          if (expanded.length > 0) {
            return expanded;
          }
        }
      }

      // Fall back to cross-file parent document mounts
      if (!visitedDocs.has(parentDoc)) {
        const docParents = directDocEdges.get(parentDoc);
        if (docParents && docParents.length > 0) {
          const nextVisitedDocs = new Set(visitedDocs);
          nextVisitedDocs.add(parentDoc);
          const expanded: Array<{ prefix: string; mount: ExpressMountInfo }> = [];
          for (const pEdge of docParents) {
            for (const pResolved of expandMount(pEdge, nextVisitedDocs, visitedKeys)) {
              const composite = combineRoutePaths(pResolved.prefix, item.prefix);
              expanded.push({ prefix: composite, mount: item.mount });
            }
          }
          if (expanded.length > 0) {
            return expanded;
          }
        }
      }

      return [item];
    };

    for (const [targetDoc, edges] of directDocEdges.entries()) {
      for (const edge of edges) {
        const visitedDocs = new Set<string>([targetDoc]);
        for (const resolved of expandMount(edge, visitedDocs, new Set())) {
          registry.addDirectMount(targetDoc, resolved.prefix, resolved.mount);
        }
      }
    }

    for (const [targetKey, edges] of directLocalEdges.entries()) {
      for (const edge of edges) {
        const visitedKeys = new Set<string>([targetKey]);
        for (const resolved of expandMount(edge, new Set(), visitedKeys)) {
          registry.addLocalMount(targetKey, resolved.prefix, resolved.mount);
        }
      }
    }

    return registry;
  }

  private addDirectMount(targetDocUri: DocumentUri, prefix: string, mount: ExpressMountInfo): void {
    const norm = normalizePath(targetDocUri);
    const list = this.documentMounts.get(norm) ?? [];
    if (!list.some((item) => item.prefix === prefix && item.mount.isDynamic === mount.isDynamic)) {
      list.push({ prefix, mount });
      this.documentMounts.set(norm, list);
    }
  }

  private addLocalMount(key: string, prefix: string, mount: ExpressMountInfo): void {
    const list = this.localRouterMounts.get(key) ?? [];
    if (!list.some((item) => item.prefix === prefix && item.mount.isDynamic === mount.isDynamic)) {
      list.push({ prefix, mount });
      this.localRouterMounts.set(key, list);
    }
  }

  /**
   * Retrieves all effective mount prefixes for a document.
   */
  public getMountsForDocument(
    documentUri: DocumentUri
  ): Array<{ prefix: string; mount: ExpressMountInfo }> {
    const norm = normalizePath(documentUri);
    return this.documentMounts.get(norm) ?? [];
  }

  /**
   * Retrieves effective mount prefixes for a locally declared router in a document.
   */
  public getMountsForLocalRouter(
    documentUri: DocumentUri,
    routerName: string
  ): Array<{ prefix: string; mount: ExpressMountInfo }> {
    const key = `${normalizePath(documentUri)}#${routerName}`;
    return this.localRouterMounts.get(key) ?? [];
  }
}
