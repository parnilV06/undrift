// Axios call extractor as specified in LLD.md Section 7.1 and 7.2.
// Extracts client-side API observations from Axios method calls in JavaScript and TypeScript.

import type {
  AnalysisWarning,
  ApiObservation,
  DocumentUri,
  EvidenceRef,
  EvidenceStrength,
  FieldShape,
  HttpMethod,
  ObservationId,
  ObservedValue,
  ParsedDocument,
  PrimitiveTypeName,
  RequestShapeObservation,
  ResponseShapeObservation,
  RoutePattern,
  RouteSegment,
  ShapeObservation,
  SourceDocument,
  SourceSpan,
  SyntaxNode,
  TypeShape
} from "@undrift/core";
import { PositionMapper } from "@undrift/parser-tree-sitter";
import {
  LocalReferenceResolver,
  createLocalReferenceResolver
} from "../project-index/local-reference-resolver";
import {
  createLocalDeclarationIndex,
  type LocalVariableDeclaration
} from "../project-index/local-declaration-index";
import { extractTemplateRoute } from "./template-url-parser";
import {
  findEnclosingFunction,
  resolveRouteHelperCallsites,
  type ResolvedHelperRoute,
  type RouteHelperResolution
} from "./route-helper-resolver";
import {
  analyzeFormData,
  analyzeWrapperCallsites,
  extractFormDataFields,
  extractObjectFields,
  extractTypeFields,
  findEnclosingParameter,
  isFormDataNode,
  isMultipartHeaders,
  parseTypeNode,
  type WrapperCallsitesResult
} from "../shapes/shape-extractor";
import {
  classifyPayloadLimitation,
  createPayloadWarning
} from "../shapes/payload-diagnostic-helper";
import { CrossModuleFlowResolver } from "../shapes/cross-module-flow-resolver";
import {
  resolveBaseUrlExpression,
  resolveImportedTargetDeclaration,
  resolveModuleMemberTarget,
  joinClientBaseUrl,
  unwrapTransparentExpression,
  type BaseUrlResolution
} from "../project-index/base-url-resolver";
import {
  buildDocumentScopeIndex,
  findBindingForVariableDeclaration,
  isConfigBindingMutatedOrUncertain,
  resolveSpreadBindingInScope
} from "./axios-config-alias-tracker";

const VALID_AXIOS_METHODS: ReadonlyMap<string, HttpMethod> = new Map([
  ["get", "GET"],
  ["post", "POST"],
  ["put", "PUT"],
  ["patch", "PATCH"],
  ["delete", "DELETE"],
  ["head", "HEAD"],
  ["options", "OPTIONS"]
]);

// Methods where the second argument is the request payload data
const BODY_METHODS = new Set<HttpMethod>(["POST", "PUT", "PATCH"]);

interface AxiosCallMatch {
  matched: boolean;
  receiver: string;
  methodName: string;
  httpMethod?: HttpMethod;
  isDynamicMethod?: boolean;
  isConfigRequest?: boolean;
  strength: EvidenceStrength;
}

interface AppliedBaseUrlResult {
  readonly path: ObservedValue<RoutePattern>;
  readonly relativePath?: ObservedValue<RoutePattern>;
  readonly baseUrlState?: "known" | "resolved" | "inferred" | "dynamic" | "unknown";
  readonly fallbackCandidate?: ObservedValue<RoutePattern>;
}

function applyEffectiveBaseUrl(
  basePathVal: ObservedValue<RoutePattern>,
  effectiveBase: AxiosBaseConfigState,
  callSpan: SourceSpan,
  localWarnings: AnalysisWarning[],
  receiverLabel: string
): AppliedBaseUrlResult {
  if (basePathVal.state !== "known" || !basePathVal.value) {
    return { path: basePathVal };
  }

  const raw = basePathVal.value.rawPath;
  if (/^https?:\/\//i.test(raw.trim())) {
    const pathnameOnly = joinClientBaseUrl("", raw);
    return {
      path: {
        ...basePathVal,
        value: parseRoutePattern(pathnameOnly)
      },
      baseUrlState: "known"
    };
  }

  if (effectiveBase.state === "none") {
    return { path: basePathVal };
  }

  if (effectiveBase.state !== "resolved") {
    localWarnings.push({
      code: "DYNAMIC_ROUTE",
      message: effectiveBase.reason,
      source: callSpan,
      analyzerId: "analyzer-js-ts",
      scope: "consumer",
      targetDimension: "route",
      affectsCompleteness: true,
      ...(effectiveBase.reasonCode ? { reasonCode: effectiveBase.reasonCode } : {})
    });
    return {
      path: {
        state: "dynamic",
        expression: `${effectiveBase.expression}${raw}`,
        reason: effectiveBase.reason,
        evidence: [...basePathVal.evidence, ...effectiveBase.evidence]
      },
      relativePath: basePathVal,
      baseUrlState: effectiveBase.state
    };
  }

  const baseStateTag: AppliedBaseUrlResult["baseUrlState"] =
    effectiveBase.strength === "inferred"
      ? "inferred"
      : effectiveBase.strength === "direct"
        ? "known"
        : "resolved";

  if (effectiveBase.fallbackUsed || baseStateTag === "inferred") {
    const envExpr = effectiveBase.envExpression ?? "runtime expression";
    const composedRaw =
      !effectiveBase.prefix || effectiveBase.prefix === "/"
        ? raw
        : joinClientBaseUrl(effectiveBase.prefix, raw);
    const candidatePath: ObservedValue<RoutePattern> = {
      ...basePathVal,
      value: composedRaw === raw ? basePathVal.value : parseRoutePattern(composedRaw),
      strength: "inferred",
      evidence: [...basePathVal.evidence, ...effectiveBase.evidence]
    };

    localWarnings.push({
      code: "DYNAMIC_ROUTE",
      message: `Axios client '${receiverLabel}' uses unverified fallback '${effectiveBase.prefix}' for '${envExpr}'${effectiveBase.uncertaintyReason ? ` (${effectiveBase.uncertaintyReason})` : ""}`,
      source: callSpan,
      analyzerId: "analyzer-js-ts",
      scope: "consumer",
      targetDimension: "route",
      affectsCompleteness: true,
      reasonCode: effectiveBase.reasonCode ?? "env-fallback"
    });

    return {
      path: {
        state: "dynamic",
        expression: `${envExpr}${raw}`,
        reason: `Axios client '${receiverLabel}' uses unverified fallback candidate '${effectiveBase.prefix}' for '${envExpr}'; effective runtime route cannot be verified`,
        evidence: candidatePath.evidence
      },
      relativePath: basePathVal,
      fallbackCandidate: candidatePath,
      baseUrlState: "inferred"
    };
  }

  if (!effectiveBase.prefix || effectiveBase.prefix === "/") {
    return {
      path: basePathVal,
      baseUrlState: baseStateTag
    };
  }

  const composedRaw = joinClientBaseUrl(effectiveBase.prefix, raw);
  const composedPath: ObservedValue<RoutePattern> = {
    ...basePathVal,
    value: parseRoutePattern(composedRaw),
    strength: basePathVal.strength,
    evidence: [...basePathVal.evidence, ...effectiveBase.evidence]
  };
  return {
    path: composedPath,
    relativePath: basePathVal,
    baseUrlState: baseStateTag
  };
}

/**
 * Discovers Axios client instances created with `axios.create({ baseURL: ... })`.
 * Returns a map from client variable name to its static baseURL pathname prefix.
 */
type AxiosBaseConfigState = BaseUrlResolution | { readonly state: "none" };

interface AxiosClientInfo {
  readonly name: string;
  readonly baseConfig: AxiosBaseConfigState;
  readonly span?: SourceSpan;
}

interface DiscoveredAxiosClients {
  readonly clients: Map<string, AxiosClientInfo>;
  readonly nonAxiosBindings: Set<string>;
}

const OBVIOUS_NON_AXIOS_KINDS = new Set([
  "object",
  "array",
  "string",
  "number",
  "true",
  "false",
  "null",
  "arrow_function",
  "function_expression",
  "function"
]);

function isRequireCallExpression(node: SyntaxNode): boolean {
  const unwrapped = unwrapTransparentExpression(node);
  if (unwrapped.kind !== "call_expression") {
    return false;
  }
  const callee = unwrapped.childForField("function") ?? unwrapped.namedChildren()[0];
  return callee?.kind === "identifier" && callee.text() === "require";
}

function getRequireModuleSpec(callNode: SyntaxNode): string | undefined {
  const args = callNode.childForField("arguments")?.namedChildren() ?? [];
  if (args.length === 1 && args[0].kind === "string") {
    return args[0].text().slice(1, -1);
  }
  return undefined;
}

function isAxiosCreateCall(exprNode: SyntaxNode): SyntaxNode | undefined {
  const unwrapped = unwrapTransparentExpression(exprNode);
  if (unwrapped.kind !== "call_expression" || unwrapped.containsSyntaxError?.()) {
    return undefined;
  }
  const callee = unwrapped.childForField("function") ?? unwrapped.namedChildren()[0];
  if (!callee || callee.kind !== "member_expression") {
    return undefined;
  }
  const obj = callee.childForField("object") ?? callee.namedChildren()[0];
  const prop = callee.childForField("property") ?? callee.namedChildren()[1];
  if (obj?.text() === "axios" && prop?.text() === "create") {
    return unwrapped;
  }
  return undefined;
}

function resolveStaticObjectSpreadNode(
  identName: string,
  documentUri: DocumentUri,
  resolver?: LocalReferenceResolver,
  rootNode?: SyntaxNode,
  spreadTargetNode?: SyntaxNode
): { objNode: SyntaxNode; docUri: DocumentUri; rootNode?: SyntaxNode } | undefined {
  const docParsedRoot = resolver?.index.getParsedDocument(documentUri)?.root ?? rootNode;
  if (!docParsedRoot) {
    return undefined;
  }

  const docScopeIndex = buildDocumentScopeIndex(docParsedRoot);
  const spreadResolution = resolveSpreadBindingInScope(identName, spreadTargetNode, docScopeIndex);
  if (spreadResolution.ambiguous || !spreadResolution.binding) {
    return undefined;
  }

  const binding = spreadResolution.binding;

  if (!binding.isImport) {
    if (!binding.isConst || !binding.initializerNode) {
      return undefined;
    }
    const init = unwrapTransparentExpression(binding.initializerNode);
    if (init.kind !== "object") {
      return undefined;
    }

    const declStart = binding.declaratorNode?.range.start ?? binding.nameNode.range.start;
    const isMutated = isConfigBindingMutatedOrUncertain({
      rootNode: docParsedRoot,
      scopeIndex: docScopeIndex,
      documentUri,
      targetBinding: binding,
      resolver,
      importedSource:
        binding.exported && resolver?.index
          ? {
              documentUri,
              exportedName: binding.name,
              declStart
            }
          : undefined
    });
    if (isMutated) {
      return undefined;
    }

    return { objNode: init, docUri: documentUri, rootNode: docParsedRoot };
  }

  if (!resolver?.index) {
    return undefined;
  }

  const imported = resolveImportedTargetDeclaration(identName, documentUri, resolver.index);
  if (!imported || !imported.variableDecl?.isConstant || !imported.variableDecl.initializerNode) {
    return undefined;
  }

  // Check mutations through aliases or calls in the consuming module
  if (
    isConfigBindingMutatedOrUncertain({
      rootNode: docParsedRoot,
      scopeIndex: docScopeIndex,
      documentUri,
      targetBinding: binding,
      resolver
    })
  ) {
    return undefined;
  }

  // Check mutations in the defining module and any verified importers of the same exported binding
  const targetRoot = resolver.index.getParsedDocument(imported.documentUri)?.root;
  if (!targetRoot) {
    return undefined;
  }

  const targetScopeIndex = buildDocumentScopeIndex(targetRoot);
  const targetBinding = findBindingForVariableDeclaration(
    targetScopeIndex,
    imported.variableDecl.name,
    imported.variableDecl.source.range.start
  );
  if (!targetBinding) {
    return undefined;
  }

  if (
    isConfigBindingMutatedOrUncertain({
      rootNode: targetRoot,
      scopeIndex: targetScopeIndex,
      documentUri: imported.documentUri,
      targetBinding,
      resolver,
      importedSource: {
        documentUri: imported.documentUri,
        exportedName: targetBinding.name,
        declStart: imported.variableDecl.source.range.start
      }
    })
  ) {
    return undefined;
  }

  const init = unwrapTransparentExpression(imported.variableDecl.initializerNode);
  return init.kind === "object"
    ? { objNode: init, docUri: imported.documentUri, rootNode: targetRoot }
    : undefined;
}

/**
 * Extracts `baseURL` from an Axios config object node, honoring JavaScript source-order object spread semantics.
 */
function extractAxiosConfigBaseUrl(
  configObjNode: SyntaxNode,
  documentUri: DocumentUri,
  resolver?: LocalReferenceResolver,
  rootNode?: SyntaxNode,
  depth = 0
): AxiosBaseConfigState {
  if (depth > 3 || configObjNode.kind !== "object" || configObjNode.containsSyntaxError?.()) {
    return { state: "none" };
  }

  let currentBase: AxiosBaseConfigState = { state: "none" };

  for (const child of configObjNode.namedChildren()) {
    if (child.kind === "spread_element") {
      const rawSpreadTarget = child.namedChildren()[0];
      const spreadTarget = rawSpreadTarget ? unwrapTransparentExpression(rawSpreadTarget) : undefined;
      if (spreadTarget?.kind === "identifier") {
        const resolvedObj = resolveStaticObjectSpreadNode(
          spreadTarget.text(),
          documentUri,
          resolver,
          rootNode,
          spreadTarget
        );
        if (resolvedObj) {
          const spreadBase = extractAxiosConfigBaseUrl(
            resolvedObj.objNode,
            resolvedObj.docUri,
            resolver,
            resolvedObj.rootNode,
            depth + 1
          );
          if (spreadBase.state !== "none") {
            currentBase = spreadBase;
          }
          continue;
        }
      } else if (spreadTarget?.kind === "object") {
        const spreadBase = extractAxiosConfigBaseUrl(
          spreadTarget,
          documentUri,
          resolver,
          rootNode,
          depth + 1
        );
        if (spreadBase.state !== "none") {
          currentBase = spreadBase;
        }
        continue;
      }

      // Unresolved or mutable spread could set or override baseURL at runtime
      currentBase = {
        state: "dynamic",
        expression: child.text(),
        reason: `Spread expression '${child.text()}' may set or override configured baseURL at runtime`,
        evidence: []
      };
    } else if (child.kind === "pair") {
      const key = child.childForField("key") ?? child.namedChildren()[0];
      const val = child.childForField("value") ?? child.namedChildren()[1];
      const keyText = key?.text()?.replace(/['"]/g, "");
      if ((keyText === "baseURL" || keyText === "baseUrl") && val) {
        currentBase = resolveBaseUrlExpression(val, documentUri, resolver);
      }
    }
  }

  return currentBase;
}

/**
 * Discovers Axios client instances created with `axios.create({ baseURL: ... })`,
 * both within the current document and via ES/CommonJS module imports, while
 * tracking declared non-Axios bindings and unresolved imported `api` references.
 */
function discoverAxiosClients(
  root: SyntaxNode,
  documentUri: DocumentUri,
  mapper: PositionMapper,
  resolver?: LocalReferenceResolver
): DiscoveredAxiosClients {
  const clients = new Map<string, AxiosClientInfo>();
  const nonAxiosBindings = new Set<string>();

  const registerResolvedClient = (
    bindingName: string,
    initExpr: SyntaxNode,
    targetUri: DocumentUri,
    fallbackSpan?: SourceSpan
  ): "registered" | "non-axios" | "unknown" => {
    const createCall = isAxiosCreateCall(initExpr);
    if (createCall) {
      const targetParsed = resolver?.index.getParsedDocument(targetUri);
      const targetDoc = resolver?.index.getDocument(targetUri);
      const args = createCall.childForField("arguments")?.namedChildren() ?? [];
      const baseConfig: AxiosBaseConfigState =
        args.length > 0 && args[0].kind === "object"
          ? extractAxiosConfigBaseUrl(
              args[0],
              targetUri,
              resolver,
              targetUri === documentUri ? root : targetParsed?.root
            )
          : { state: "none" };

      const targetSpan =
        targetUri === documentUri
          ? mapper.toSourceSpanFromUtf16(initExpr.range.start, initExpr.range.end, documentUri)
          : targetDoc
            ? new PositionMapper(targetDoc.text, targetUri).toSourceSpanFromUtf16(
                initExpr.range.start,
                initExpr.range.end,
                targetUri
              )
            : fallbackSpan;

      clients.set(bindingName, {
        name: bindingName,
        baseConfig,
        span: targetSpan ?? fallbackSpan
      });
      return "registered";
    }

    const unwrappedInit = unwrapTransparentExpression(initExpr);
    if (OBVIOUS_NON_AXIOS_KINDS.has(unwrappedInit.kind)) {
      return "non-axios";
    }
    return "unknown";
  };

  walkTree(root, (node) => {
    if (node.kind === "function_declaration" || node.kind === "class_declaration") {
      const idNode = node.childForField("name");
      if (idNode?.kind === "identifier") {
        nonAxiosBindings.add(idNode.text());
      }
      return;
    }

    if (node.kind !== "variable_declarator") {
      return;
    }

    const nameNode = node.childForField("name") ?? node.namedChildren()[0];
    const valNode = node.childForField("value") ?? node.namedChildren()[1];
    if (!nameNode || nameNode.kind !== "identifier") {
      return;
    }

    const bindingName = nameNode.text();
    if (!valNode) {
      nonAxiosBindings.add(bindingName);
      return;
    }

    if (isRequireCallExpression(valNode)) {
      return;
    }

    // Handle `const client = require("./mod").prop`
    const unwrappedVal = unwrapTransparentExpression(valNode);
    if (unwrappedVal.kind === "member_expression") {
      const reqObj = unwrappedVal.childForField("object") ?? unwrappedVal.namedChildren()[0];
      const reqProp = unwrappedVal.childForField("property") ?? unwrappedVal.namedChildren()[1];
      if (reqObj && reqProp && isRequireCallExpression(reqObj)) {
        const modSpec = getRequireModuleSpec(unwrapTransparentExpression(reqObj));
        if (modSpec) {
          const callSpan = mapper.toSourceSpanFromUtf16(node.range.start, node.range.end, documentUri);
          const ev: EvidenceRef = {
            id: `ev-req-mem-${node.range.start}`,
            kind: "local-declaration",
            strength: "resolved",
            source: callSpan,
            description: `CommonJS member require('${modSpec}').${reqProp.text()}`
          };
          if (resolver?.index) {
            const target = resolveModuleMemberTarget(
              modSpec,
              reqProp.text(),
              "require",
              documentUri,
              resolver.index,
              ev
            );
            const initExpr = target?.variableDecl?.initializerNode ?? target?.inlineExprNode;
            if (target && initExpr) {
              const status = registerResolvedClient(bindingName, initExpr, target.documentUri, ev.source);
              if (status === "non-axios" && bindingName === "api") {
                nonAxiosBindings.add(bindingName);
              }
              return;
            }
          }
          if (bindingName === "api") {
            clients.set(bindingName, {
              name: bindingName,
              baseConfig: {
                state: "unknown",
                expression: `${modSpec}.${reqProp.text()}`,
                reason: `Imported client '${bindingName}' from '${modSpec}' could not be statically resolved; baseURL unknown`,
                evidence: [ev]
              },
              span: callSpan
            });
          }
          return;
        }
      }
    }

    const status = registerResolvedClient(
      bindingName,
      valNode,
      documentUri,
      mapper.toSourceSpanFromUtf16(node.range.start, node.range.end, documentUri)
    );
    if (status !== "registered") {
      nonAxiosBindings.add(bindingName);
    }
  });

  // Resolve imported ESM and CommonJS Axios instances (e.g. `import { api } from "./client"`, `const api = require("./client")`)
  if (resolver?.index) {
    const imports = resolver.index.getDeclarationsByKind("import", documentUri);
    for (const imp of imports) {
      if (clients.has(imp.name)) continue;
      if (imp.kind !== "import") continue;

      const target = resolveImportedTargetDeclaration(imp.name, documentUri, resolver.index);
      const initExpr = target?.variableDecl?.initializerNode ?? target?.inlineExprNode;
      if (target && initExpr) {
        const status = registerResolvedClient(imp.name, initExpr, target.documentUri, imp.evidence.source);
        if (status === "registered") {
          continue;
        }
        if (status === "non-axios" && imp.name === "api") {
          nonAxiosBindings.add("api");
          continue;
        }
      }

      if (imp.name === "api" && !nonAxiosBindings.has("api")) {
        clients.set("api", {
          name: "api",
          baseConfig: {
            state: "unknown",
            expression: imp.moduleSpecifier,
            reason: `Imported client 'api' from '${imp.moduleSpecifier}' could not be statically verified as an Axios instance with a known baseURL`,
            evidence: [imp.evidence]
          },
          span: imp.evidence.source
        });
      }
    }
  }

  return { clients, nonAxiosBindings };
}

/**
 * Checks if a syntax node represents an Axios method call expression.
 * Matches:
 *  - `axios.<method>(...)`
 *  - `window.axios.<method>(...)`
 *  - `globalThis.axios.<method>(...)`
 *  - `api.<method>(...)` (configured client per LLD Section 7.2)
 *  - configured clients created via `axios.create(...)`
 * Rejects:
 *  - non-HTTP members like `axios.create`, `axios.all`, `axios.isAxiosError`
 *  - unrelated receivers like `console.log`, `router.get`, `app.get`, `client.get`
 */
function checkAxiosCall(
  node: SyntaxNode,
  knownClients?: ReadonlyMap<string, AxiosClientInfo>,
  nonAxiosBindings?: ReadonlySet<string>
): AxiosCallMatch & { isConfigRequest?: boolean } {
  if (node.kind !== "call_expression" || node.containsSyntaxError?.()) {
    return { matched: false, receiver: "", methodName: "", strength: "direct" };
  }

  const fnNode = node.childForField("function") ?? node.namedChildren()[0];
  if (!fnNode) {
    return { matched: false, receiver: "", methodName: "", strength: "direct" };
  }

  // 0. Direct axios(config) invocation
  if (fnNode.kind === "identifier" && fnNode.text() === "axios") {
    return {
      matched: true,
      receiver: "axios",
      methodName: "axios",
      isConfigRequest: true,
      strength: "direct"
    };
  }

  // 1. Direct member expression: receiver.method(...)
  if (fnNode.kind === "member_expression") {
    const objectNode = fnNode.childForField("object") ?? fnNode.namedChildren()[0];
    const propNode = fnNode.childForField("property") ?? fnNode.namedChildren()[1];

    if (!objectNode || !propNode) {
      return { matched: false, receiver: "", methodName: "", strength: "direct" };
    }

    const propText = propNode.text();

    // receiver.request(config) on axios or known configured Axios client
    if (propText.toLowerCase() === "request" && objectNode.kind === "identifier") {
      const objName = objectNode.text();
      if (nonAxiosBindings?.has(objName)) {
        return { matched: false, receiver: "", methodName: "", strength: "direct" };
      }
      if (objName === "axios" || objName === "api" || (knownClients && knownClients.has(objName))) {
        return {
          matched: true,
          receiver: objName,
          methodName: propText,
          isConfigRequest: true,
          strength: objName === "axios" ? "direct" : "inferred"
        };
      }
    }

    const httpMethod = VALID_AXIOS_METHODS.get(propText.toLowerCase());

    // Discard non-HTTP methods like create, all, interceptors
    if (!httpMethod) {
      return { matched: false, receiver: "", methodName: "", strength: "direct" };
    }

    // Direct `axios.<method>`
    if (objectNode.kind === "identifier" && objectNode.text() === "axios") {
      return {
        matched: true,
        receiver: "axios",
        methodName: propText,
        httpMethod,
        strength: "direct"
      };
    }

    // Direct `api.<method>` or discovered configured client
    if (objectNode.kind === "identifier") {
      const objName = objectNode.text();
      if (nonAxiosBindings?.has(objName)) {
        return { matched: false, receiver: "", methodName: "", strength: "direct" };
      }
      if (objName === "api" || (knownClients && knownClients.has(objName))) {
        return {
          matched: true,
          receiver: objName,
          methodName: propText,
          httpMethod,
          strength: "inferred"
        };
      }
    }

    // Global member: `window.axios.<method>` or `globalThis.axios.<method>`
    if (objectNode.kind === "member_expression") {
      const globObj = objectNode.childForField("object") ?? objectNode.namedChildren()[0];
      const globProp = objectNode.childForField("property") ?? objectNode.namedChildren()[1];

      if (
        (globObj?.text() === "window" || globObj?.text() === "globalThis") &&
        globProp?.text() === "axios"
      ) {
        return {
          matched: true,
          receiver: `${globObj.text()}.axios`,
          methodName: propText,
          httpMethod,
          strength: "direct"
        };
      }
    }
  }

  // 2. Dynamic method dispatch: `axios[methodVar](...)`
  if (fnNode.kind === "subscript_expression") {
    const objectNode = fnNode.childForField("object") ?? fnNode.namedChildren()[0];
    const indexNode = fnNode.childForField("index") ?? fnNode.namedChildren()[1];

    if (objectNode?.kind === "identifier" && objectNode.text() === "axios" && indexNode) {
      return {
        matched: true,
        receiver: "axios",
        methodName: indexNode.text(),
        isDynamicMethod: true,
        strength: "inferred"
      };
    }
  }

  return { matched: false, receiver: "", methodName: "", strength: "direct" };
}

/**
 * Parses raw path string into structural RoutePattern.
 */
function parseRoutePattern(rawUrl: string): RoutePattern {
  const queryIndex = rawUrl.indexOf("?");
  const pathPart = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
  const trailingSlash = pathPart.length > 1 && pathPart.endsWith("/") ? "present" : "absent";
  const queryHandling = "excluded-from-path";

  const rawSegments = pathPart.split("/").filter((seg) => seg.length > 0);
  const segments: RouteSegment[] = rawSegments.map((seg) => {
    if (seg.startsWith(":") && seg.length > 1) {
      return { kind: "parameter", name: seg.slice(1) };
    }
    if (seg === "*") {
      return { kind: "wildcard" };
    }
    return { kind: "static", value: seg };
  });

  return {
    segments,
    trailingSlash,
    queryHandling,
    rawPath: pathPart
  };
}

interface ExtractedPathResult {
  readonly routeValue: ObservedValue<RoutePattern>;
  readonly relativePath?: ObservedValue<RoutePattern>;
  readonly fallbackCandidate?: ObservedValue<RoutePattern>;
  readonly baseUrlState?: "known" | "resolved" | "inferred" | "dynamic" | "unknown";
  readonly helperResolution?: RouteHelperResolution;
}

/**
 * Extracts URL path ObservedValue from the first argument of an Axios call.
 */
function extractPath(
  argNode: SyntaxNode,
  documentUri: DocumentUri,
  mapper: PositionMapper,
  warnings: AnalysisWarning[],
  resolver?: LocalReferenceResolver,
  rootNode?: SyntaxNode
): ExtractedPathResult {
  const argSpan = mapper.toSourceSpanFromUtf16(argNode.range.start, argNode.range.end, documentUri);

  // 1. Literal string e.g. "/api/users"
  if (argNode.kind === "string") {
    const raw = argNode.text();
    const unquoted = raw.slice(1, -1);
    const routePattern = parseRoutePattern(unquoted);

    const evidence: EvidenceRef = {
      id: `ev-path-${argNode.range.start}`,
      kind: "literal-syntax",
      strength: "direct",
      source: argSpan,
      description: `Static URL literal '${routePattern.rawPath}' in Axios call`
    };

    return {
      routeValue: {
        state: "known",
        value: routePattern,
        strength: "direct",
        evidence: [evidence]
      }
    };
  }

  // 2. Template string literal
  if (argNode.kind === "template_string") {
    const extraction = extractTemplateRoute(
      argNode,
      documentUri,
      mapper,
      "Axios",
      resolver,
      rootNode
    );
    if (extraction.warning) {
      warnings.push(extraction.warning);
    }
    return {
      routeValue: extraction.routeValue,
      ...(extraction.relativePath ? { relativePath: extraction.relativePath } : {}),
      ...(extraction.fallbackCandidate ? { fallbackCandidate: extraction.fallbackCandidate } : {}),
      ...(extraction.baseUrlState ? { baseUrlState: extraction.baseUrlState } : {}),
      helperResolution: extraction.helperResolution
    };
  }

  // 3. Local constant resolution via resolver for identifier expressions
  if (argNode.kind === "identifier" && resolver) {
    const refName = argNode.text();
    const result = resolver.resolveConstant<string>(refName, documentUri, argNode.range);
    if (result.state === "resolved") {
      if (typeof result.value === "string") {
        const routePattern = parseRoutePattern(result.value);
        return {
          routeValue: {
            state: "known",
            value: routePattern,
            strength: "resolved",
            evidence: result.evidence
          }
        };
      }

      // Resolved, but not a valid string URL
      const warning: AnalysisWarning = {
        code: "UNSUPPORTED_PATTERN",
        message: `Resolved constant '${refName}' is not a string URL: ${String(result.value)}`,
        source: argSpan,
        analyzerId: "analyzer-js-ts",
        scope: "consumer",
        targetDimension: "route",
        affectsCompleteness: true
      };
      warnings.push(warning);

      return {
        routeValue: {
          state: "dynamic",
          expression: refName,
          reason: `Constant '${refName}' resolved to non-string value`,
          evidence: result.evidence
        }
      };
    }

    // If not resolved as constant, check if it's a locally initialized variable (e.g. let url = '/path?param=...')
    const localDecls = resolver.index
      .lookupSymbols(refName, documentUri)
      .filter((c) => c.documentUri === documentUri);
    if (localDecls.length === 1 && localDecls[0].kind === "variable") {
      const varDecl = localDecls[0] as LocalVariableDeclaration;
      const initText = varDecl.initializerText?.trim();
      if (
        initText &&
        (initText.startsWith('"') || initText.startsWith("'") || initText.startsWith("`"))
      ) {
        const unquoted = initText.slice(1, -1);
        const queryIndex = unquoted.indexOf("?");
        const subStart = initText.startsWith("`") ? unquoted.indexOf("${") : -1;
        let pathPart: string | undefined;
        if (queryIndex > 0 && (subStart === -1 || queryIndex < subStart)) {
          pathPart = unquoted.slice(0, queryIndex);
        } else if (subStart > 0) {
          const subExpr = unquoted.slice(subStart + 2);
          if (/(?:query|search|param|qs)/i.test(subExpr) || subExpr.includes("?")) {
            pathPart = unquoted.slice(0, subStart);
          }
        } else if (queryIndex > 0) {
          pathPart = unquoted.slice(0, queryIndex);
        }
        // Only resolve mutable variable if the path is separated from dynamic query parameters
        if (pathPart && pathPart.startsWith("/")) {
          const normalizedPath = pathPart.replace(/\$\{([a-zA-Z0-9_$]+)\}/g, ":$1");
          if (!normalizedPath.includes("${")) {
            const routePattern = parseRoutePattern(normalizedPath);
            const evidence: EvidenceRef = {
              id: `ev-path-${argNode.range.start}`,
              kind: "local-declaration",
              strength: "resolved",
              source: argSpan,
              description: `Resolved local variable '${refName}' with path '${routePattern.rawPath}' (query parameters excluded from route)`
            };

            return {
              routeValue: {
                state: "known",
                value: routePattern,
                strength: "resolved",
                evidence: [evidence, varDecl.evidence]
              }
            };
          }
        }
      }
    }
  }

  // Phase 6.3 Task 3.1: Bounded callsite resolution for direct parameter forwarding
  if (argNode.kind === "identifier" && rootNode) {
    const enclosingFn = findEnclosingFunction(argNode, rootNode);
    const param = enclosingFn?.params.find((p) => p.name === argNode.text());
    if (
      enclosingFn &&
      !enclosingFn.isExported &&
      enclosingFn.isModuleScope &&
      enclosingFn.fnName &&
      param
    ) {
      const fnName = enclosingFn.fnName;
      const fnNode = enclosingFn.fnNode;
      const callsitesResult = resolveRouteHelperCallsites(
        rootNode,
        fnName,
        param.index,
        param.name,
        fnNode,
        documentUri,
        mapper,
        resolver
      );

      if (callsitesResult.status === "resolved") {
        const resolvedRoutes: ResolvedHelperRoute[] = [];
        for (const cs of callsitesResult.resolvedCallsites) {
          const routePattern = parseRoutePattern(cs.staticValue);
          const evidence: EvidenceRef = {
            id: `ev-path-${argNode.range.start}-${cs.callNode.range.start}`,
            kind: "local-declaration",
            strength: "resolved",
            source: cs.callSpan,
            description: `Resolved URL '${routePattern.rawPath}' from helper call to '${fnName}' in Axios call`
          };

          resolvedRoutes.push({
            routeValue: {
              state: "known",
              value: routePattern,
              strength: "resolved",
              evidence: [evidence, ...cs.evidence]
            },
            callNode: cs.callNode,
            callSpan: cs.callSpan,
            staticValue: cs.staticValue
          });
        }

        return {
          routeValue: resolvedRoutes[0].routeValue,
          helperResolution: {
            status: "resolved",
            resolvedRoutes,
            dynamicRoutes: []
          }
        };
      }
    }
  }

  // 3b. Binary expression string concatenation: e.g. '/api/posts/' + postId
  if (argNode.kind === "binary_expression") {
    const left = argNode.childForField("left");
    const right = argNode.childForField("right");
    const op = argNode.children().find((c) => c.text() === "+");
    if (op && left && right) {
      if (left.kind === "string" && right.kind === "identifier") {
        const leftVal = left.text().slice(1, -1);
        if (leftVal.startsWith("/") || leftVal.length > 0) {
          const identName = right.text();
          if (rootNode) {
            const enclosingFn = findEnclosingFunction(argNode, rootNode);
            const param = enclosingFn?.params.find((p) => p.name === identName);
            if (
              enclosingFn &&
              !enclosingFn.isExported &&
              enclosingFn.isModuleScope &&
              enclosingFn.fnName &&
              param
            ) {
              const fnName = enclosingFn.fnName;
              const fnNode = enclosingFn.fnNode;
              const callsitesResult = resolveRouteHelperCallsites(
                rootNode,
                fnName,
                param.index,
                param.name,
                fnNode,
                documentUri,
                mapper,
                resolver
              );
              if (callsitesResult.status === "resolved") {
                const resolvedRoutes: ResolvedHelperRoute[] = [];
                for (const cs of callsitesResult.resolvedCallsites) {
                  const combined = leftVal.endsWith("/")
                    ? leftVal + cs.staticValue
                    : leftVal + "/" + cs.staticValue;
                  const routePattern = parseRoutePattern(combined);
                  const evidence: EvidenceRef = {
                    id: `ev-path-${argNode.range.start}-${cs.callNode.range.start}`,
                    kind: "local-declaration",
                    strength: "resolved",
                    source: cs.callSpan,
                    description: `Resolved URL '${routePattern.rawPath}' from helper call to '${fnName}' in Axios call`
                  };
                  resolvedRoutes.push({
                    routeValue: {
                      state: "known",
                      value: routePattern,
                      strength: "resolved",
                      evidence: [evidence, ...cs.evidence]
                    },
                    callNode: cs.callNode,
                    callSpan: cs.callSpan,
                    staticValue: cs.staticValue
                  });
                }
                return {
                  routeValue: resolvedRoutes[0].routeValue,
                  helperResolution: {
                    status: "resolved",
                    resolvedRoutes,
                    dynamicRoutes: []
                  }
                };
              }
            }
          }

          // Standard single-segment resource parameter representation:
          const combined = leftVal.endsWith("/")
            ? leftVal + ":" + identName
            : leftVal + "/:" + identName;
          const routePattern = parseRoutePattern(combined);
          const evidence: EvidenceRef = {
            id: `ev-path-${argNode.range.start}`,
            kind: "literal-syntax",
            strength: "inferred",
            source: argSpan,
            description: `Concatenated URL path with parameter '${identName}' in Axios call`
          };
          return {
            routeValue: {
              state: "known",
              value: routePattern,
              strength: "inferred",
              evidence: [evidence]
            }
          };
        }
      }
    }
  }

  // 4. Dynamic expression (variable, call, binary expression, unresolved reference, etc.)
  const warning: AnalysisWarning = {
    code: "DYNAMIC_ROUTE",
    message: `Dynamic URL expression in Axios call cannot be statically resolved: ${argNode.text()}`,
    source: argSpan,
    analyzerId: "analyzer-js-ts",
    scope: "consumer",
    targetDimension: "route",
    affectsCompleteness: true
  };
  warnings.push(warning);

  const evidence: EvidenceRef = {
    id: `ev-path-${argNode.range.start}`,
    kind: "literal-syntax",
    strength: "inferred",
    source: argSpan,
    description: "Dynamic URL expression in Axios call"
  };

  return {
    routeValue: {
      state: "dynamic",
      expression: argNode.text(),
      reason: "Dynamic URL expression",
      evidence: [evidence]
    }
  };
}

/**
 * Extracts request body shape from the payload argument (arg 1 in POST/PUT/PATCH).
 */
function extractRequestBody(
  dataNode: SyntaxNode | undefined,
  documentUri: DocumentUri,
  mapper: PositionMapper,
  warnings: AnalysisWarning[],
  resolver?: LocalReferenceResolver,
  parsed?: ParsedDocument,
  document?: SourceDocument,
  isMultipartHint?: boolean
): ShapeObservation | undefined {
  if (!dataNode) {
    return undefined;
  }

  const dataSpan = mapper.toSourceSpanFromUtf16(
    dataNode.range.start,
    dataNode.range.end,
    documentUri
  );

  // 1. Direct object literal e.g. axios.post("/api", { name: "Alice" })
  if (dataNode.kind === "object") {
    const properties = extractObjectFields(dataNode, documentUri, mapper, resolver);

    const evidence: EvidenceRef = {
      id: `ev-body-${dataNode.range.start}`,
      kind: "literal-syntax",
      strength: "direct",
      source: dataSpan,
      description: "Direct object literal request body in Axios call"
    };

    return {
      shape: {
        kind: "object",
        properties,
        additionalProperties: "unknown"
      },
      completeness: "complete",
      evidence: [evidence]
    };
  }

  // 2. Literal string e.g. axios.post("/api", "raw data")
  if (dataNode.kind === "string") {
    const evidence: EvidenceRef = {
      id: `ev-body-${dataNode.range.start}`,
      kind: "literal-syntax",
      strength: "direct",
      source: dataSpan,
      description: "Literal string request body in Axios call"
    };

    return {
      shape: {
        kind: "primitive",
        name: "string"
      },
      completeness: "complete",
      evidence: [evidence]
    };
  }

  // 3. Local identifier resolution (object literal, constant, or useState state)
  if (dataNode.kind === "identifier") {
    const refName = dataNode.text();
    let resolved = resolver?.resolveObjectLiteral(refName, documentUri, dataNode.range);
    if ((!resolved || resolved.state !== "resolved") && parsed && document) {
      try {
        const localIndex = createLocalDeclarationIndex([{ document, parsed }]);
        const localResolver = createLocalReferenceResolver(localIndex);
        resolved = localResolver.resolveObjectLiteral(refName, documentUri, dataNode.range);
      } catch {
        // ignore
      }
    }

    if (resolved && resolved.state === "resolved" && resolved.value) {
      return {
        shape: {
          kind: "object",
          properties: [...resolved.value],
          additionalProperties: "unknown"
        },
        completeness: "complete",
        evidence: resolved.evidence
      };
    }
  }

  // 4. Multipart FormData
  const isMultipart = isMultipartHint || isFormDataNode(dataNode, resolver, documentUri);
  if (isMultipart) {
    const enclosingParam = findEnclosingParameter(dataNode, dataNode.text());
    let searchScope: SyntaxNode = enclosingParam?.fnNode ?? dataNode;
    if (!enclosingParam?.fnNode) {
      let curr: SyntaxNode | undefined = dataNode.parent();
      while (curr) {
        if (
          curr.kind === "function_declaration" ||
          curr.kind === "function_expression" ||
          curr.kind === "arrow_function" ||
          curr.kind === "method_definition"
        ) {
          searchScope = curr;
          break;
        }
        curr = curr.parent();
      }
      if (!curr && parsed?.root) {
        searchScope = parsed.root;
      }
    }
    const formAnalysis = analyzeFormData(searchScope, dataNode.text(), documentUri, mapper);

    if (formAnalysis.fields.length > 0 && !formAnalysis.hasDynamicAppends) {
      return {
        shape: {
          kind: "object",
          properties: formAnalysis.fields,
          additionalProperties: "unknown"
        },
        completeness: "complete",
        evidence: formAnalysis.fields.flatMap((f) => f.evidence)
      };
    }

    if (formAnalysis.fields.length > 0 && formAnalysis.hasDynamicAppends) {
      const limitation = classifyPayloadLimitation(dataNode, {
        isMultipart: true,
        formDataAnalysis: formAnalysis,
        parsed,
        documentUri,
        mapper,
        resolver
      });
      const warning = createPayloadWarning(limitation, dataSpan);
      warnings.push(warning);

      return {
        shape: {
          kind: "object",
          properties: formAnalysis.fields,
          additionalProperties: "unknown"
        },
        completeness: "partial",
        evidence: formAnalysis.fields.flatMap((f) => f.evidence)
      };
    }

    const limitation = classifyPayloadLimitation(dataNode, {
      isMultipart: true,
      formDataAnalysis: formAnalysis,
      parsed,
      documentUri,
      mapper,
      resolver
    });
    const warning = createPayloadWarning(limitation, dataSpan);
    warnings.push(warning);

    const evidence: EvidenceRef = {
      id: `ev-body-${dataNode.range.start}`,
      kind: "literal-syntax",
      strength: "inferred",
      source: dataSpan,
      description: limitation.evidenceDescription
    };

    return {
      shape: {
        kind: "unknown",
        reason: limitation.evidenceReason
      },
      completeness: "partial",
      evidence: [evidence]
    };
  }

  // 5. Parameter type annotation or wrapper callsites for identifiers
  let callRes: WrapperCallsitesResult | undefined;
  if (dataNode.kind === "identifier") {
    const refName = dataNode.text();

    // 5a. Enclosing function parameter type annotation (inline object_type or type_identifier)
    const paramInfo = findEnclosingParameter(dataNode, refName);
    if (paramInfo?.innerTypeNode) {
      const innerNode = paramInfo.innerTypeNode;
      if (innerNode.kind === "object_type") {
        const properties = extractTypeFields(innerNode, documentUri, mapper);
        const evidence: EvidenceRef = {
          id: `ev-body-${dataNode.range.start}`,
          kind: "explicit-annotation",
          strength: "direct",
          source: mapper.toSourceSpanFromUtf16(
            paramInfo.paramNode.range.start,
            paramInfo.paramNode.range.end,
            documentUri
          ),
          description: `Request payload typed with inline object type for parameter '${refName}'`
        };
        return {
          shape: {
            kind: "object",
            properties,
            additionalProperties: "unknown"
          },
          completeness: "complete",
          evidence: [evidence]
        };
      }

      if (innerNode.kind === "type_identifier") {
        const typeName = innerNode.text();
        let typeRes = resolver?.resolveObjectLiteral(typeName, documentUri);
        if ((!typeRes || typeRes.state !== "resolved") && parsed && document) {
          try {
            const localIndex = createLocalDeclarationIndex([{ document, parsed }]);
            const localResolver = createLocalReferenceResolver(localIndex);
            typeRes = localResolver.resolveObjectLiteral(typeName, documentUri);
          } catch {
            // ignore
          }
        }

        if (typeRes && typeRes.state === "resolved" && typeRes.value) {
          return {
            shape: {
              kind: "object",
              properties: [...typeRes.value],
              additionalProperties: "unknown"
            },
            completeness: "complete",
            evidence: typeRes.evidence
          };
        }
      }
    }

    // 4c. Local API wrapper callsites
    if (paramInfo?.fnName && parsed) {
      callRes = analyzeWrapperCallsites(
        parsed.root,
        paramInfo.fnName,
        paramInfo.paramIndex,
        documentUri,
        mapper,
        resolver
      );
      if (callRes.status === "resolved" && callRes.properties) {
        return {
          shape: {
            kind: "object",
            properties: callRes.properties,
            additionalProperties: "unknown"
          },
          completeness: "complete",
          evidence: callRes.evidence ?? [
            {
              id: `ev-body-${dataNode.range.start}`,
              kind: "local-declaration",
              strength: "inferred",
              source: dataSpan,
              description: `Resolved wrapper payload from consistent callsites for '${refName}'`
            }
          ]
        };
      }
    }

    // 4d. Cross-module dataflow resolution (for unannotated parameters)
    const isExplicitUnknownOrAny =
      paramInfo?.innerTypeNode &&
      (paramInfo.innerTypeNode.text().trim() === "unknown" ||
        paramInfo.innerTypeNode.text().trim() === "any");

    if (!isExplicitUnknownOrAny && paramInfo?.fnName && resolver?.index) {
      const crossFlow = new CrossModuleFlowResolver(resolver.index);
      const flowRes = crossFlow.resolvePayloadFlow(
        paramInfo.fnName,
        paramInfo.paramIndex,
        documentUri
      );
      if (flowRes.status === "resolved" && flowRes.properties && flowRes.properties.length > 0) {
        return {
          shape: {
            kind: "object",
            properties: [...flowRes.properties],
            additionalProperties: "unknown"
          },
          completeness: "complete",
          evidence: flowRes.evidence
            ? [...flowRes.evidence]
            : [
                {
                  id: `ev-body-${dataNode.range.start}`,
                  kind: "local-declaration",
                  strength: "inferred",
                  source: dataSpan,
                  description: `Resolved payload from cross-module dataflow for '${refName}'`
                }
              ]
        };
      }
    }
  }

  // 5. Dynamic variable or unresolved expression e.g. axios.post("/api", payload)
  const limitation = classifyPayloadLimitation(dataNode, {
    isMultipart: false,
    parsed,
    documentUri,
    mapper,
    resolver,
    wrapperCallsites: callRes
  });
  const warning = createPayloadWarning(limitation, dataSpan);
  warnings.push(warning);

  const evidence: EvidenceRef = {
    id: `ev-body-${dataNode.range.start}`,
    kind: "literal-syntax",
    strength: "inferred",
    source: dataSpan,
    description: limitation.evidenceDescription
  };

  return {
    shape: {
      kind: "unknown",
      reason: limitation.evidenceReason
    },
    completeness: "partial",
    evidence: [evidence]
  };
}

/**
 * Extracts response type annotation from TypeScript generic type arguments on the call expression.
 * e.g. `axios.get<User[]>("/api/users")` -> extracts `User[]` response type.
 */
function extractResponseType(
  callNode: SyntaxNode,
  documentUri: DocumentUri,
  mapper: PositionMapper
): ResponseShapeObservation[] {
  const typeArgsNode =
    callNode.childForField("type_arguments") ??
    callNode.namedChildren().find((c) => c.kind === "type_arguments");

  if (!typeArgsNode) {
    return [];
  }

  const typeArgs = typeArgsNode.namedChildren();
  if (typeArgs.length === 0) {
    return [];
  }

  // First type argument is the response payload type T in Axios
  const respTypeNode = typeArgs[0];
  const typeShape = parseTypeNode(respTypeNode, documentUri, mapper);

  const typeSpan = mapper.toSourceSpanFromUtf16(
    typeArgsNode.range.start,
    typeArgsNode.range.end,
    documentUri
  );

  const evidence: EvidenceRef = {
    id: `ev-resp-${typeArgsNode.range.start}`,
    kind: "literal-syntax",
    strength: "direct",
    source: typeSpan,
    description: `Explicit generic response type '<${respTypeNode.text()}>' in Axios call`
  };

  const responseObservation: ResponseShapeObservation = {
    body: {
      shape: typeShape,
      completeness: typeShape.kind === "unknown" ? "partial" : "complete",
      evidence: [evidence]
    },
    source: [typeSpan]
  };

  return [responseObservation];
}

/**
 * Traverses syntax node tree recursively using pre-order depth-first search.
 */
function walkTree(node: SyntaxNode, visitor: (node: SyntaxNode) => void, isRoot = true): void {
  if (!isRoot && (node.kind === "ERROR" || node.isMissingToken?.())) {
    return;
  }
  if (!isRoot || node.kind !== "ERROR") {
    visitor(node);
  }
  for (const child of node.namedChildren()) {
    walkTree(child, visitor, false);
  }
}

/**
 * Result of Axios extraction containing extracted API observations and analysis warnings.
 */
export interface AxiosExtractionResult {
  observations: ApiObservation[];
  warnings: AnalysisWarning[];
}

/**
 * Extracts standard Axios call observations from a parsed JavaScript or TypeScript document.
 * Follows LLD Section 7.2 extraction rules and emits structured ApiObservation instances.
 */
export function extractAxiosObservations(
  document: SourceDocument,
  parsed: ParsedDocument,
  signal?: AbortSignal | LocalReferenceResolver,
  resolver?: LocalReferenceResolver
): AxiosExtractionResult {
  let actualSignal: AbortSignal | undefined;
  let actualResolver = resolver;

  if (signal) {
    if (
      "aborted" in signal ||
      typeof (signal as unknown as AbortSignal).addEventListener === "function"
    ) {
      actualSignal = signal as unknown as AbortSignal;
    } else {
      actualResolver = signal as unknown as LocalReferenceResolver;
    }
  }

  const observations: ApiObservation[] = [];
  const warnings: AnalysisWarning[] = [];
  const mapper = new PositionMapper(document.text, document.uri);
  const { clients, nonAxiosBindings } = discoverAxiosClients(
    parsed.root,
    document.uri,
    mapper,
    actualResolver
  );

  walkTree(parsed.root, (node) => {
    actualSignal?.throwIfAborted();

    const match = checkAxiosCall(node, clients, nonAxiosBindings);
    if (!match.matched) {
      return;
    }

    const callSpan = mapper.toSourceSpanFromUtf16(node.range.start, node.range.end, document.uri);

    const argsNode = node.childForField("arguments");
    const args = argsNode ? argsNode.namedChildren() : [];

    // 0. Config-object request style: axios(config) or client.request(config)
    if (match.isConfigRequest) {
      if (args.length === 0) {
        warnings.push({
          code: "UNSUPPORTED_PATTERN",
          message: `${match.receiver}.${match.methodName}() call without required config object cannot be analyzed`,
          source: callSpan,
          analyzerId: "analyzer-js-ts",
          scope: "consumer",
          affectsCompleteness: true
        });
        return;
      }

      const cfgArg = unwrapTransparentExpression(args[0]);
      if (cfgArg.kind !== "object") {
        warnings.push({
          code: "UNSUPPORTED_PATTERN",
          message: `Dynamic config expression in ${match.receiver}.${match.methodName}() cannot be statically analyzed: ${cfgArg.text()}`,
          source: callSpan,
          analyzerId: "analyzer-js-ts",
          scope: "consumer",
          affectsCompleteness: true
        });
        return;
      }

      let urlNode: SyntaxNode | undefined;
      let methodExpr: SyntaxNode | undefined;
      let dataNode: SyntaxNode | undefined;
      let hasMethodSpreadOverride = false;
      let isMultipartHint = false;

      for (const child of cfgArg.namedChildren()) {
        if (child.kind === "spread_element") {
          methodExpr = undefined;
          hasMethodSpreadOverride = true;
        } else if (child.kind === "pair") {
          const k = child.childForField("key") ?? child.namedChildren()[0];
          const v = child.childForField("value") ?? child.namedChildren()[1];
          const keyText = k?.text()?.replace(/['"]/g, "");
          if (keyText === "url" && v) {
            urlNode = v;
          } else if (keyText === "method" && v) {
            methodExpr = v;
            hasMethodSpreadOverride = false;
          } else if (keyText === "data" && v) {
            dataNode = v;
          } else if (keyText === "headers" && v && isMultipartHeaders(v)) {
            isMultipartHint = true;
          }
        }
      }

      const localWarnings: AnalysisWarning[] = [];
      let methodValue: ObservedValue<HttpMethod>;
      if (hasMethodSpreadOverride) {
        localWarnings.push({
          code: "UNSUPPORTED_PATTERN",
          message: "Dynamic spread in Axios config object may override HTTP method",
          source: callSpan,
          analyzerId: "analyzer-js-ts",
          scope: "consumer",
          targetDimension: "method",
          affectsCompleteness: true
        });
        methodValue = {
          state: "dynamic",
          expression: cfgArg.text(),
          reason: "Spread options may override HTTP method",
          evidence: []
        };
      } else if (methodExpr) {
        if (methodExpr.kind === "string") {
          const upper = methodExpr.text().slice(1, -1).toUpperCase();
          if (VALID_AXIOS_METHODS.has(methodExpr.text().slice(1, -1).toLowerCase())) {
            methodValue = {
              state: "known",
              value: upper as HttpMethod,
              strength: "direct",
              evidence: [
                {
                  id: `ev-method-${methodExpr.range.start}`,
                  kind: "literal-syntax",
                  strength: "direct",
                  source: mapper.toSourceSpanFromUtf16(
                    methodExpr.range.start,
                    methodExpr.range.end,
                    document.uri
                  ),
                  description: `HTTP method '${upper}' from Axios config`
                }
              ]
            };
          } else {
            methodValue = {
              state: "dynamic",
              expression: methodExpr.text(),
              reason: `Unsupported HTTP method literal '${upper}'`,
              evidence: []
            };
          }
        } else {
          methodValue = {
            state: "dynamic",
            expression: methodExpr.text(),
            reason: `Dynamic HTTP method expression '${methodExpr.text()}'`,
            evidence: []
          };
        }
      } else {
        methodValue = {
          state: "known",
          value: "GET",
          strength: "direct",
          evidence: [
            {
              id: `ev-method-${node.range.start}`,
              kind: "framework-convention",
              strength: "direct",
              source: callSpan,
              description: "Default HTTP GET method for Axios request() call"
            }
          ]
        };
      }

      if (!urlNode) {
        localWarnings.push({
          code: "UNSUPPORTED_PATTERN",
          message: `Axios ${match.methodName}() config object missing 'url' property`,
          source: callSpan,
          analyzerId: "analyzer-js-ts",
          scope: "consumer",
          targetDimension: "route",
          affectsCompleteness: true
        });
        warnings.push(...localWarnings);
        return;
      }

      const pathResult = extractPath(
        urlNode,
        document.uri,
        mapper,
        localWarnings,
        actualResolver,
        parsed.root
      );
      const clientInfo = clients.get(match.receiver);
      const reqBase = extractAxiosConfigBaseUrl(cfgArg, document.uri, actualResolver, parsed.root);
      const effectiveBase: AxiosBaseConfigState =
        reqBase.state !== "none" ? reqBase : (clientInfo?.baseConfig ?? { state: "none" });
      const applied = applyEffectiveBaseUrl(
        pathResult.routeValue,
        effectiveBase,
        callSpan,
        localWarnings,
        match.receiver
      );

      let request: RequestShapeObservation | undefined;
      if (dataNode) {
        const bodyShape = extractRequestBody(
          dataNode,
          document.uri,
          mapper,
          localWarnings,
          actualResolver,
          parsed,
          document,
          isMultipartHint
        );
        if (bodyShape) {
          request = { body: bodyShape };
        }
      }

      const responses = extractResponseType(node, document.uri, mapper);
      warnings.push(...localWarnings);

      const appliedRelPath = applied.relativePath ?? pathResult.relativePath;
      const appliedBaseState = applied.baseUrlState ?? pathResult.baseUrlState;
      const appliedFallbackCandidate = applied.fallbackCandidate ?? pathResult.fallbackCandidate;

      observations.push({
        id: `obs:${document.uri}:${node.range.start}-${node.range.end}`,
        role: "consumer",
        languageId: document.languageId,
        framework: "axios",
        extractorId: "axios-extractor",
        source: [{ ...callSpan, role: "consumer" }],
        snapshot: {
          uri: document.uri,
          contentHash: document.contentHash
        },
        endpoint: {
          method: methodValue,
          path: applied.path,
          ...(appliedRelPath ? { relativePath: appliedRelPath } : {}),
          ...(appliedBaseState ? { baseUrlState: appliedBaseState } : {}),
          ...(appliedFallbackCandidate ? { fallbackCandidate: appliedFallbackCandidate } : {}),
          request,
          responses
        },
        limitations: localWarnings
      });
      return;
    }

    // Zero arguments e.g. `axios.get()`
    if (args.length === 0) {
      warnings.push({
        code: "UNSUPPORTED_PATTERN",
        message: `${match.receiver}.${match.methodName}() call without required URL argument cannot be analyzed`,
        source: callSpan,
        analyzerId: "analyzer-js-ts",
        scope: "consumer",
        affectsCompleteness: true
      });
      return;
    }

    const localWarnings: AnalysisWarning[] = [];

    // 1. Method
    let methodValue: ObservedValue<HttpMethod>;
    if (match.isDynamicMethod || !match.httpMethod) {
      const warning: AnalysisWarning = {
        code: "UNSUPPORTED_PATTERN",
        message: `Dynamic HTTP method dispatch on Axios call cannot be statically determined: ${match.methodName}`,
        source: callSpan,
        analyzerId: "analyzer-js-ts",
        scope: "consumer",
        targetDimension: "method",
        affectsCompleteness: true
      };
      localWarnings.push(warning);

      methodValue = {
        state: "dynamic",
        expression: match.methodName,
        reason: "Dynamic HTTP method dispatch",
        evidence: [
          {
            id: `ev-method-${node.range.start}`,
            kind: "literal-syntax",
            strength: "inferred",
            source: callSpan,
            description: "Dynamic HTTP method dispatch on Axios call"
          }
        ]
      };
    } else {
      const methodEvidence: EvidenceRef = {
        id: `ev-method-${node.range.start}`,
        kind: "literal-syntax",
        strength: match.strength,
        source: callSpan,
        description: `HTTP method '${match.httpMethod}' from ${match.receiver}.${match.methodName} call`
      };

      methodValue = {
        state: "known",
        value: match.httpMethod,
        strength: match.strength === "inferred" ? "inferred" : "direct",
        evidence: [methodEvidence]
      };
    }

    // Determine request-level config argument (2nd arg for non-body methods, 3rd arg for body methods)
    const configArgIndex = match.httpMethod && BODY_METHODS.has(match.httpMethod) ? 2 : 1;
    const reqConfigNode =
      args.length > configArgIndex ? unwrapTransparentExpression(args[configArgIndex]) : undefined;
    const reqBaseConfig: AxiosBaseConfigState =
      reqConfigNode?.kind === "object"
        ? extractAxiosConfigBaseUrl(reqConfigNode, document.uri, actualResolver, parsed.root)
        : { state: "none" };
    const clientBaseConfig: AxiosBaseConfigState =
      clients.get(match.receiver)?.baseConfig ?? { state: "none" };
    const effectiveBaseConfig: AxiosBaseConfigState =
      reqBaseConfig.state !== "none" ? reqBaseConfig : clientBaseConfig;

    // 2. URL Path
    const pathResult = extractPath(
      args[0],
      document.uri,
      mapper,
      localWarnings,
      actualResolver,
      parsed.root
    );
    const appliedDirect = applyEffectiveBaseUrl(
      pathResult.routeValue,
      effectiveBaseConfig,
      callSpan,
      localWarnings,
      match.receiver
    );
    const path = appliedDirect.path;
    const directRelativePath = appliedDirect.relativePath ?? pathResult.relativePath;
    const directFallbackCandidate =
      appliedDirect.fallbackCandidate ?? pathResult.fallbackCandidate;
    const directBaseUrlState = appliedDirect.baseUrlState ?? pathResult.baseUrlState;
    const helperResolution = pathResult.helperResolution;

    // 3. Request body (for POST, PUT, PATCH: arg 1 is payload data)
    let request: RequestShapeObservation | undefined;
    if (match.httpMethod && BODY_METHODS.has(match.httpMethod) && args.length > 1) {
      let isMultipartHint = false;
      if (args.length > 2 && args[2].kind === "object") {
        for (const child of args[2].namedChildren()) {
          if (child.kind === "pair") {
            const k = child.childForField("key") ?? child.namedChildren()[0];
            const v = child.childForField("value") ?? child.namedChildren()[1];
            if (k && v && (k.text() === "headers" || k.text() === "'headers'")) {
              if (isMultipartHeaders(v)) {
                isMultipartHint = true;
              }
            }
          }
        }
      }

      const bodyShape = extractRequestBody(
        args[1],
        document.uri,
        mapper,
        localWarnings,
        actualResolver,
        parsed,
        document,
        isMultipartHint
      );
      if (bodyShape) {
        request = { body: bodyShape };
      }
    }

    // 4. Response type generic (TypeScript)
    const responses = extractResponseType(node, document.uri, mapper);

    // Collect local warnings to document-level warnings
    warnings.push(...localWarnings);

    // Phase 6.3 Task 3: If helper resolution resolved one or more static callsites:
    if (helperResolution && helperResolution.status === "resolved") {
      for (const resRoute of helperResolution.resolvedRoutes) {
        const appliedHelper = applyEffectiveBaseUrl(
          resRoute.routeValue,
          effectiveBaseConfig,
          callSpan,
          localWarnings,
          match.receiver
        );
        const helperRelPath = appliedHelper.relativePath ?? resRoute.relativePath;
        const helperBaseState = appliedHelper.baseUrlState ?? resRoute.baseUrlState;
        const helperFallbackCand = appliedHelper.fallbackCandidate ?? resRoute.fallbackCandidate;
        if (resRoute.warning) {
          warnings.push(resRoute.warning);
        }

        const observationId: ObservationId = `obs:${document.uri}:${resRoute.callNode.range.start}-${resRoute.callNode.range.end}`;
        const observation: ApiObservation = {
          id: observationId,
          role: "consumer",
          languageId: document.languageId,
          framework: "axios",
          extractorId: "axios-extractor",
          source: [
            { ...resRoute.callSpan, role: "consumer" },
            { ...callSpan, role: "consumer-helper" }
          ],
          snapshot: {
            uri: document.uri,
            contentHash: document.contentHash
          },
          endpoint: {
            method: methodValue,
            path: appliedHelper.path,
            ...(helperRelPath ? { relativePath: helperRelPath } : {}),
            ...(helperBaseState ? { baseUrlState: helperBaseState } : {}),
            ...(helperFallbackCand ? { fallbackCandidate: helperFallbackCand } : {}),
            request,
            responses
          },
          limitations: resRoute.warning ? [...localWarnings, resRoute.warning] : localWarnings
        };
        observations.push(observation);
      }
      return;
    }

    if (helperResolution && helperResolution.status === "mixed") {
      for (const resRoute of helperResolution.resolvedRoutes) {
        const appliedMixed = applyEffectiveBaseUrl(
          resRoute.routeValue,
          effectiveBaseConfig,
          callSpan,
          localWarnings,
          match.receiver
        );
        const mixedRelPath = appliedMixed.relativePath ?? resRoute.relativePath;
        const mixedBaseState = appliedMixed.baseUrlState ?? resRoute.baseUrlState;
        const mixedFallbackCand = appliedMixed.fallbackCandidate ?? resRoute.fallbackCandidate;
        if (resRoute.warning) {
          warnings.push(resRoute.warning);
        }

        const observationId: ObservationId = `obs:${document.uri}:${resRoute.callNode.range.start}-${resRoute.callNode.range.end}`;
        const observation: ApiObservation = {
          id: observationId,
          role: "consumer",
          languageId: document.languageId,
          framework: "axios",
          extractorId: "axios-extractor",
          source: [
            { ...resRoute.callSpan, role: "consumer" },
            { ...callSpan, role: "consumer-helper" }
          ],
          snapshot: {
            uri: document.uri,
            contentHash: document.contentHash
          },
          endpoint: {
            method: methodValue,
            path: appliedMixed.path,
            ...(mixedRelPath ? { relativePath: mixedRelPath } : {}),
            ...(mixedBaseState ? { baseUrlState: mixedBaseState } : {}),
            ...(mixedFallbackCand ? { fallbackCandidate: mixedFallbackCand } : {}),
            request,
            responses
          },
          limitations: resRoute.warning ? [...localWarnings, resRoute.warning] : localWarnings
        };
        observations.push(observation);
      }

      for (const dynRoute of helperResolution.dynamicRoutes) {
        const dynCallSpan = dynRoute.callSpan ?? callSpan;
        const dynId: ObservationId = dynRoute.callNode
          ? `obs:${document.uri}:${dynRoute.callNode.range.start}-${dynRoute.callNode.range.end}`
          : `obs:${document.uri}:${node.range.start}-${node.range.end}`;
        const dynObs: ApiObservation = {
          id: dynId,
          role: "consumer",
          languageId: document.languageId,
          framework: "axios",
          extractorId: "axios-extractor",
          source: [
            { ...dynCallSpan, role: "consumer" },
            { ...callSpan, role: "consumer-helper" }
          ],
          snapshot: {
            uri: document.uri,
            contentHash: document.contentHash
          },
          endpoint: {
            method: methodValue,
            path: dynRoute.routeValue,
            request,
            responses
          },
          limitations: [...localWarnings, dynRoute.warning]
        };
        observations.push(dynObs);
        warnings.push(dynRoute.warning);
      }
      return;
    }

    // 5. Build ApiObservation
    const observationId: ObservationId = `obs:${document.uri}:${node.range.start}-${node.range.end}`;

    const observation: ApiObservation = {
      id: observationId,
      role: "consumer",
      languageId: document.languageId,
      framework: "axios",
      extractorId: "axios-extractor",
      source: [{ ...callSpan, role: "consumer" }],
      snapshot: {
        uri: document.uri,
        contentHash: document.contentHash
      },
      endpoint: {
        method: methodValue,
        path,
        ...(directRelativePath ? { relativePath: directRelativePath } : {}),
        ...(directBaseUrlState ? { baseUrlState: directBaseUrlState } : {}),
        ...(directFallbackCandidate ? { fallbackCandidate: directFallbackCandidate } : {}),
        request,
        responses
      },
      limitations: localWarnings
    };

    observations.push(observation);
  });

  return { observations, warnings };
}

/**
 * Extractor class conforming to extractor module architecture.
 */
export class AxiosExtractor {
  constructor(private readonly resolver?: LocalReferenceResolver) {}

  extract(
    document: SourceDocument,
    parsed: ParsedDocument,
    signal?: AbortSignal,
    resolver?: LocalReferenceResolver
  ): AxiosExtractionResult {
    return extractAxiosObservations(document, parsed, signal, resolver ?? this.resolver);
  }
}
