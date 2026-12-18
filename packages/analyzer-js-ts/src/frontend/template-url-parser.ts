// Template URL parser extracting static, parameterized, and dynamic route patterns
// from template literal expressions in JavaScript and TypeScript client calls (Axios and fetch).
// Conforms strictly to Phase 6 Section 5 requirements.

import type {
  AnalysisWarning,
  DocumentUri,
  EvidenceRef,
  ObservedValue,
  RoutePattern,
  RouteSegment,
  SyntaxNode
} from "@undrift/core";
import { PositionMapper } from "@undrift/parser-tree-sitter";
import type { LocalReferenceResolver } from "../project-index/local-reference-resolver";
import type { LocalVariableDeclaration } from "../project-index/local-declaration-index";
import { joinClientBaseUrl, resolveBaseUrlExpression } from "../project-index/base-url-resolver";
import {
  findEnclosingFunction,
  resolveRouteHelperCallsites,
  type DynamicHelperRoute,
  type ResolvedHelperRoute,
  type RouteHelperResolution
} from "./route-helper-resolver";

export interface TemplateRouteExtraction {
  readonly routeValue: ObservedValue<RoutePattern>;
  readonly relativePath?: ObservedValue<RoutePattern>;
  readonly fallbackCandidate?: ObservedValue<RoutePattern>;
  readonly baseUrlState?: "known" | "resolved" | "inferred" | "dynamic" | "unknown";
  readonly warning?: AnalysisWarning;
  readonly helperResolution?: RouteHelperResolution;
}

/**
 * Parses raw path string into structural RoutePattern.
 */
function parseRawPathToPattern(rawPath: string): RoutePattern {
  const queryIndex = rawPath.indexOf("?");
  const pathPart = queryIndex >= 0 ? rawPath.slice(0, queryIndex) : rawPath;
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
    rawPath: pathPart.startsWith("/") ? pathPart : "/" + pathPart
  };
}

/**
 * Unwraps strictly bounded path-segment expressions:
 * - bare `identifier` (e.g. `${id}`)
 * - single-argument `encodeURIComponent(identifier)` (e.g. `${encodeURIComponent(id)}`)
 * All other call/binary/member/conditional expressions return undefined so they remain dynamic.
 */
function unwrapBoundedSegmentIdentifier(
  exprNode: SyntaxNode
): { identNode: SyntaxNode; identName: string; isUriEncoded: boolean } | undefined {
  if (exprNode.kind === "identifier") {
    return {
      identNode: exprNode,
      identName: exprNode.text(),
      isUriEncoded: false
    };
  }

  if (exprNode.kind === "call_expression") {
    const fnNode = exprNode.childForField("function") ?? exprNode.namedChildren()[0];
    if (fnNode?.kind !== "identifier" || fnNode.text() !== "encodeURIComponent") {
      return undefined;
    }
    const argsNode = exprNode.childForField("arguments");
    const args = argsNode ? argsNode.namedChildren() : [];
    if (args.length === 1 && args[0].kind === "identifier") {
      return {
        identNode: args[0],
        identName: args[0].text(),
        isUriEncoded: true
      };
    }
  }

  return undefined;
}

function findConstInitializerInAst(rootNode: SyntaxNode, identName: string): SyntaxNode | undefined {
  let found: SyntaxNode | undefined;
  let multiple = false;

  function scan(node: SyntaxNode): void {
    if (multiple) return;
    if (node.kind === "variable_declarator") {
      const nameNode = node.childForField("name") ?? node.namedChildren()[0];
      const valNode = node.childForField("value") ?? node.namedChildren()[1];
      const parent = node.parent();
      const isConst = Boolean(
        parent && parent.kind === "lexical_declaration" && parent.text().trimStart().startsWith("const ")
      );
      if (isConst && nameNode?.kind === "identifier" && nameNode.text() === identName && valNode) {
        if (found) {
          multiple = true;
          found = undefined;
          return;
        }
        found = valNode;
      }
    }
    for (const child of node.namedChildren()) {
      scan(child);
    }
  }

  scan(rootNode);
  return found;
}

function resolveBaseSubWithFallbackAst(
  exprNode: SyntaxNode | undefined,
  documentUri: DocumentUri,
  resolver?: LocalReferenceResolver,
  rootNode?: SyntaxNode
) {
  if (!exprNode) {
    return undefined;
  }
  const direct = resolveBaseUrlExpression(exprNode, documentUri, resolver);
  if (direct.state === "resolved" || resolver || !rootNode || exprNode.kind !== "identifier") {
    return direct;
  }
  const astInit = findConstInitializerInAst(rootNode, exprNode.text());
  if (astInit) {
    return resolveBaseUrlExpression(astInit, documentUri, undefined);
  }
  return direct;
}

/**
 * Analyzes a template_string syntax node and extracts a RoutePattern if the pathname
 * is static, uses base URL interpolation, or uses single-segment parameter interpolations.
 */
export function extractTemplateRoute(
  argNode: SyntaxNode,
  documentUri: DocumentUri,
  mapper: PositionMapper,
  frameworkName: "Axios" | "fetch",
  resolver?: LocalReferenceResolver,
  rootNode?: SyntaxNode
): TemplateRouteExtraction {
  const argSpan = mapper.toSourceSpanFromUtf16(argNode.range.start, argNode.range.end, documentUri);
  const rawText = argNode.text();

  // Find all template_substitution child nodes
  const substitutions = argNode
    .namedChildren()
    .filter((child) => child.kind === "template_substitution");

  // 1. Static template literal without substitutions e.g. `/api/users`
  if (substitutions.length === 0) {
    const unquoted = rawText.slice(1, -1);
    const routePattern = parseRawPathToPattern(unquoted);

    const evidence: EvidenceRef = {
      id: `ev-path-${argNode.range.start}`,
      kind: "literal-syntax",
      strength: "direct",
      source: argSpan,
      description: `Static template URL literal '${routePattern.rawPath}' in ${frameworkName} call`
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

  // 2. Locate the first query '?' in literal text outside of substitutions
  let queryOffset = -1;
  for (let i = 1; i < rawText.length - 1; i++) {
    const absPos = argNode.range.start + i;
    const isInsideSub = substitutions.some(
      (sub) => absPos >= sub.range.start && absPos < sub.range.end
    );
    if (!isInsideSub && rawText[i] === "?") {
      queryOffset = i;
      break;
    }
  }

  // 2b. If no literal '?' found, check if a trailing substitution builds query parameters
  // e.g. `${buildQueryString(params)}` or trailing query generator
  let trailingQueryBuilderFound = false;
  if (queryOffset === -1 && substitutions.length > 0) {
    const lastSub = substitutions[substitutions.length - 1];
    const textAfter = rawText.slice(lastSub.range.end - argNode.range.start, -1);
    if (!textAfter.includes("/")) {
      const subExpr = lastSub.childForField("expression") ?? lastSub.namedChildren()[0];
      const exprText = subExpr?.text() ?? "";
      const textBefore = rawText.slice(0, lastSub.range.start - argNode.range.start);

      const isQueryBuilder =
        /(?:query|search|param|qs)/i.test(exprText) ||
        textBefore.endsWith("?") ||
        textBefore.endsWith("&");

      if (isQueryBuilder) {
        queryOffset = lastSub.range.start - argNode.range.start;
        trailingQueryBuilderFound = true;
      }
    }
  }

  const pathEndOffset = queryOffset >= 0 ? queryOffset : rawText.length - 1;
  let pathRawText = rawText.slice(1, pathEndOffset);

  // 2c. Inspect if the template starts with a base URL interpolation e.g. `${API_BASE_URL}/api/...`
  let baseSub: SyntaxNode | undefined;
  let baseUrlPrefix = "";
  let baseUrlEvidence: readonly EvidenceRef[] | undefined;
  let envFallbackInfo:
    | {
        envExpr: string;
        prefix: string;
        evidence: readonly EvidenceRef[];
        uncertaintyReason?: string;
        reasonCode?: string;
      }
    | undefined;
  let dynamicBaseInfo:
    | { expr: string; reason: string; evidence: readonly EvidenceRef[]; reasonCode?: string }
    | undefined;

  if (substitutions.length > 0 && substitutions[0].range.start === argNode.range.start + 1) {
    const firstSub = substitutions[0];
    const exprNode = firstSub.childForField("expression") ?? firstSub.namedChildren()[0];
    const exprText = exprNode?.text() ?? "";

    const directBaseRes = resolveBaseSubWithFallbackAst(exprNode, documentUri, resolver, rootNode);

    const isBaseUrlIdent =
      Boolean(directBaseRes && directBaseRes.state === "resolved") ||
      /(?:base_?url|api_?url|server_?url|backend_?url|host|origin|api_?base)/i.test(exprText) ||
      exprText.startsWith("process.env.") ||
      exprText.startsWith("import.meta.env.");

    if (isBaseUrlIdent) {
      baseSub = firstSub;

      if (directBaseRes && directBaseRes.state === "resolved") {
        if (directBaseRes.fallbackUsed) {
          // Even an empty fallback (`|| ""` or `?? ""`) never guarantees the runtime variable
          // contributes only an origin; preserve uncertainty for all runtime fallbacks.
          envFallbackInfo = {
            envExpr: directBaseRes.envExpression ?? exprText,
            prefix: directBaseRes.prefix,
            evidence: directBaseRes.evidence,
            uncertaintyReason: directBaseRes.uncertaintyReason,
            reasonCode: directBaseRes.reasonCode
          };
        } else {
          baseUrlPrefix = directBaseRes.prefix;
          baseUrlEvidence = directBaseRes.evidence;
        }
      } else if (resolver && exprNode?.kind === "identifier") {
        const res = resolver.resolveConstant<string>(exprText, documentUri, exprNode.range);
        if (res.state === "resolved" && typeof res.value === "string") {
          try {
            if (res.value.startsWith("http://") || res.value.startsWith("https://")) {
              const parsedUrl = new URL(res.value);
              baseUrlPrefix = parsedUrl.pathname.replace(/\/+$/, "");
            } else {
              baseUrlPrefix = res.value.replace(/\/+$/, "");
            }
            baseUrlEvidence = res.evidence;
          } catch {
            baseUrlPrefix = res.value.replace(/\/+$/, "");
            baseUrlEvidence = res.evidence;
          }
        } else {
          let initText: string | undefined;
          const decl = "declaration" in res ? res.declaration : undefined;
          if (decl && decl.kind === "variable") {
            initText = (decl as LocalVariableDeclaration).initializerText?.trim();
          } else {
            const localCandidates = resolver.index
              .lookupSymbols(exprText, documentUri)
              .filter((c) => c.documentUri === documentUri && c.kind === "variable");
            if (localCandidates.length === 1) {
              initText = (localCandidates[0] as LocalVariableDeclaration).initializerText?.trim();
            }
          }

          let recoveredOriginPath = false;
          if (initText && !/(?:\?\?|\|\|)/.test(initText)) {
            const urlPathMatch = initText.match(
              /(?:https?:)?\/\/[^/`'"]*\/([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*)/
            );
            if (urlPathMatch && urlPathMatch[1]) {
              baseUrlPrefix = "/" + urlPathMatch[1];
              recoveredOriginPath = true;
            }
          }
          if (!recoveredOriginPath) {
            dynamicBaseInfo = {
              expr: exprText,
              reason:
                directBaseRes?.state === "dynamic" || directBaseRes?.state === "unknown"
                  ? directBaseRes.reason
                  : `Base URL expression '${exprText}' cannot be statically resolved`,
              evidence: directBaseRes?.evidence ?? [],
              ...(directBaseRes?.state === "dynamic" || directBaseRes?.state === "unknown"
                ? directBaseRes.reasonCode
                  ? { reasonCode: directBaseRes.reasonCode }
                  : {}
                : {})
            };
          }
        }
      } else {
        dynamicBaseInfo = {
          expr: exprText,
          reason:
            directBaseRes?.state === "dynamic" || directBaseRes?.state === "unknown"
              ? directBaseRes.reason
              : `Base URL expression '${exprText}' cannot be statically resolved`,
          evidence: directBaseRes?.evidence ?? [],
          ...(directBaseRes?.state === "dynamic" || directBaseRes?.state === "unknown"
            ? directBaseRes.reasonCode
              ? { reasonCode: directBaseRes.reasonCode }
              : {}
            : {})
        };
      }

      // Cut the base URL substitution out of pathRawText
      const subEndRel = firstSub.range.end - argNode.range.start - 1;
      pathRawText = pathRawText.slice(subEndRel);

      if (
        !envFallbackInfo &&
        !dynamicBaseInfo &&
        baseUrlPrefix &&
        baseUrlPrefix !== "/" &&
        !pathRawText.startsWith(baseUrlPrefix)
      ) {
        pathRawText =
          baseUrlPrefix + (pathRawText.startsWith("/") ? pathRawText : "/" + pathRawText);
      }
    }
  }

  // 3. Find substitutions that occur in the path portion (excluding baseSub and trailing query builder)
  const pathSubstitutions = substitutions.filter((sub) => {
    if (baseSub && sub.range.start === baseSub.range.start) return false;
    return sub.range.start < argNode.range.start + pathEndOffset;
  });

  // If NO substitutions exist in the path portion, the pathname is completely static!
  // e.g. `/api/posts?page=${page}&limit=10` or `${API_BASE_URL}/api/transactions${buildQueryString(params)}`
  if (pathSubstitutions.length === 0) {
    const parsedPattern = parseRawPathToPattern(pathRawText);
    const routePattern: RoutePattern = trailingQueryBuilderFound
      ? { ...parsedPattern, queryHandling: "unknown" }
      : parsedPattern;
    const querySuffixNote = trailingQueryBuilderFound
      ? " (dynamic query string uncertainty preserved)"
      : "";
    const evidence: EvidenceRef = {
      id: `ev-path-${argNode.range.start}`,
      kind: "literal-syntax",
      strength: baseSub ? "inferred" : "direct",
      source: argSpan,
      description: baseSub
        ? `Static template URL literal '${routePattern.rawPath}' with base URL interpolation${querySuffixNote} in ${frameworkName} call`
        : `Static URL literal '${routePattern.rawPath}' with dynamic query parameters${querySuffixNote} in ${frameworkName} call`
    };

    if (envFallbackInfo) {
      const candidateRaw = joinClientBaseUrl(envFallbackInfo.prefix, routePattern.rawPath);
      const parsedCandidate = parseRawPathToPattern(candidateRaw);
      const candidatePattern: RoutePattern = trailingQueryBuilderFound
        ? { ...parsedCandidate, queryHandling: "unknown" }
        : parsedCandidate;
      return {
        routeValue: {
          state: "dynamic",
          expression: rawText,
          reason: `${frameworkName} template URL uses unverified fallback candidate '${envFallbackInfo.prefix}' for runtime expression '${envFallbackInfo.envExpr}'`,
          evidence: [...envFallbackInfo.evidence, evidence]
        },
        relativePath: {
          state: "known",
          value: routePattern,
          strength: "direct",
          evidence: [evidence]
        },
        fallbackCandidate: {
          state: "known",
          value: candidatePattern,
          strength: "inferred",
          evidence: [...envFallbackInfo.evidence, evidence]
        },
        baseUrlState: "inferred",
        warning: {
          code: "DYNAMIC_ROUTE",
          message: `${frameworkName} call uses unverified fallback '${envFallbackInfo.prefix}' for runtime expression '${envFallbackInfo.envExpr}'${envFallbackInfo.uncertaintyReason ? ` (${envFallbackInfo.uncertaintyReason})` : ""}`,
          source: argSpan,
          analyzerId: "analyzer-js-ts",
          scope: "consumer",
          targetDimension: "route",
          affectsCompleteness: true,
          reasonCode: envFallbackInfo.reasonCode ?? "env-fallback"
        }
      };
    }

    if (dynamicBaseInfo) {
      return {
        routeValue: {
          state: "dynamic",
          expression: rawText,
          reason: dynamicBaseInfo.reason,
          evidence: [...dynamicBaseInfo.evidence, evidence]
        },
        relativePath: {
          state: "known",
          value: routePattern,
          strength: "direct",
          evidence: [evidence]
        },
        baseUrlState: "dynamic",
        warning: {
          code: "DYNAMIC_ROUTE",
          message: `${frameworkName} call uses unresolved runtime base URL '${dynamicBaseInfo.expr}' (${dynamicBaseInfo.reason})`,
          source: argSpan,
          analyzerId: "analyzer-js-ts",
          scope: "consumer",
          targetDimension: "route",
          affectsCompleteness: true,
          ...(dynamicBaseInfo.reasonCode ? { reasonCode: dynamicBaseInfo.reasonCode } : {})
        }
      };
    }

    return {
      routeValue: {
        state: "known",
        value: routePattern,
        strength: baseSub ? "inferred" : "direct",
        evidence: [evidence, ...(baseUrlEvidence ?? [])]
      }
    };
  }

  // Guard against bare single-substitution templates like `${dynamicUrl}` that have NO static path prefix
  // or literal slash: an entire URL/path variable must not be coerced into a root `/:param` route.
  if (
    !baseSub &&
    !pathRawText.startsWith("/") &&
    pathSubstitutions.length === 1 &&
    pathRawText.trim() === pathSubstitutions[0].text()
  ) {
    const soleExpr =
      pathSubstitutions[0].childForField("expression") ?? pathSubstitutions[0].namedChildren()[0];
    if (soleExpr?.kind === "identifier" && resolver) {
      const res = resolver.resolveConstant<string>(soleExpr.text(), documentUri, soleExpr.range);
      if (res.state === "resolved" && typeof res.value === "string" && res.value.startsWith("/")) {
        const parsedPattern = parseRawPathToPattern(res.value);
        const routePattern: RoutePattern = trailingQueryBuilderFound
          ? { ...parsedPattern, queryHandling: "unknown" }
          : parsedPattern;
        return {
          routeValue: {
            state: "known",
            value: routePattern,
            strength: "resolved",
            evidence: res.evidence
          }
        };
      }
    }

    const warning: AnalysisWarning = {
      code: "DYNAMIC_ROUTE",
      message: `Entirely dynamic template string in ${frameworkName} URL cannot be statically resolved: ${rawText}`,
      source: argSpan,
      analyzerId: "analyzer-js-ts",
      scope: "consumer",
      targetDimension: "route",
      affectsCompleteness: true
    };
    return {
      routeValue: {
        state: "dynamic",
        expression: rawText,
        reason: `Entirely dynamic template URL expression '${soleExpr?.text() ?? rawText}' cannot be inferred as a parameterized path`,
        evidence: [
          {
            id: `ev-path-${argNode.range.start}`,
            kind: "literal-syntax",
            strength: "inferred",
            source: argSpan,
            description: `Entirely dynamic template string URL expression in ${frameworkName} call`
          }
        ]
      },
      warning
    };
  }

  // 4. Inspect substitutions in the path portion segment-by-segment
  // Check if every path substitution occupies a complete segment and is a bounded identifier or encodeURIComponent(identifier)
  const rawSegments = pathRawText.split("/").filter((s) => s.length > 0);
  const segments: RouteSegment[] = [];
  let isDynamicAmbiguous = false;
  let dynamicReason = "";
  let hasUriEncodedParam = false;

  for (const segText of rawSegments) {
    if (!segText.includes("${")) {
      // Pure static segment
      if (segText.startsWith(":") && segText.length > 1) {
        segments.push({ kind: "parameter", name: segText.slice(1) });
      } else if (segText === "*") {
        segments.push({ kind: "wildcard" });
      } else {
        segments.push({ kind: "static", value: segText });
      }
      continue;
    }

    // Segment contains substitution: must be an exact complete substitution `${...}`
    if (!segText.startsWith("${") || !segText.endsWith("}")) {
      isDynamicAmbiguous = true;
      dynamicReason = `Partial segment template interpolation '${segText}' cannot be safely normalized`;
      break;
    }

    // Find the corresponding template_substitution node
    const matchingSub = pathSubstitutions.find((sub) => sub.text() === segText);
    if (!matchingSub) {
      isDynamicAmbiguous = true;
      dynamicReason = `Unmatched substitution for segment '${segText}'`;
      break;
    }

    const exprNode = matchingSub.childForField("expression") ?? matchingSub.namedChildren()[0];
    if (!exprNode) {
      isDynamicAmbiguous = true;
      dynamicReason = `Empty substitution for segment '${segText}'`;
      break;
    }

    // If the expression is an identifier or bounded encodeURIComponent(identifier),
    // check if it can be resolved or treated as a single-segment route parameter
    const bounded = unwrapBoundedSegmentIdentifier(exprNode);
    if (bounded) {
      const { identNode, identName, isUriEncoded } = bounded;
      if (isUriEncoded) {
        hasUriEncodedParam = true;
      }

      // Check if constant resolver can resolve it to a static string
      if (resolver) {
        const res = resolver.resolveConstant<string>(identName, documentUri, identNode.range);
        if (res.state === "resolved" && typeof res.value === "string") {
          if (!res.value.includes("/")) {
            segments.push({
              kind: "static",
              value: isUriEncoded ? encodeURIComponent(res.value) : res.value
            });
            continue;
          }
        }
      }

      // Phase 6.3 Task 3: Check if identName is a formal parameter of an unexported local helper function
      if (rootNode) {
        const enclosingFn = findEnclosingFunction(argNode, rootNode);
        const param = enclosingFn?.params.find((p) => p.name === identName);
        // Phase 6.3 Task 3.1: Check if identName is a formal parameter of an unexported module-scope helper function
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
              const resolvedSegments = rawSegments.map((s) => (s === segText ? cs.staticValue : s));
              const resolvedPathRaw = "/" + resolvedSegments.filter((s) => s.length > 0).join("/");
              const routePattern = parseRawPathToPattern(resolvedPathRaw);

              const evidence: EvidenceRef = {
                id: `ev-path-${argNode.range.start}-${cs.callNode.range.start}`,
                kind: "local-declaration",
                strength: "resolved",
                source: cs.callSpan,
                description: `Resolved URL '${routePattern.rawPath}' from helper call to '${fnName}' in ${frameworkName} call`
              };

              if (envFallbackInfo) {
                const candidateRaw = joinClientBaseUrl(envFallbackInfo.prefix, routePattern.rawPath);
                const candidatePattern = parseRawPathToPattern(candidateRaw);
                const warn: AnalysisWarning = {
                  code: "DYNAMIC_ROUTE",
                  message: `${frameworkName} helper '${fnName}' uses unverified fallback '${envFallbackInfo.prefix}' for runtime expression '${envFallbackInfo.envExpr}'${envFallbackInfo.uncertaintyReason ? ` (${envFallbackInfo.uncertaintyReason})` : ""}`,
                  source: cs.callSpan,
                  analyzerId: "analyzer-js-ts",
                  scope: "consumer",
                  targetDimension: "route",
                  affectsCompleteness: true,
                  reasonCode: envFallbackInfo.reasonCode ?? "env-fallback"
                };
                resolvedRoutes.push({
                  routeValue: {
                    state: "dynamic",
                    expression: `${envFallbackInfo.envExpr}${routePattern.rawPath}`,
                    reason: `${frameworkName} helper '${fnName}' uses unverified fallback candidate '${envFallbackInfo.prefix}' for runtime expression '${envFallbackInfo.envExpr}'`,
                    evidence: [...envFallbackInfo.evidence, evidence, ...cs.evidence]
                  },
                  relativePath: {
                    state: "known",
                    value: routePattern,
                    strength: "resolved",
                    evidence: [evidence, ...cs.evidence]
                  },
                  fallbackCandidate: {
                    state: "known",
                    value: candidatePattern,
                    strength: "inferred",
                    evidence: [...envFallbackInfo.evidence, evidence, ...cs.evidence]
                  },
                  baseUrlState: "inferred",
                  warning: warn,
                  callNode: cs.callNode,
                  callSpan: cs.callSpan,
                  staticValue: cs.staticValue
                });
              } else if (dynamicBaseInfo) {
                const warn: AnalysisWarning = {
                  code: "DYNAMIC_ROUTE",
                  message: `${frameworkName} helper '${fnName}' uses unresolved runtime base URL '${dynamicBaseInfo.expr}'`,
                  source: cs.callSpan,
                  analyzerId: "analyzer-js-ts",
                  scope: "consumer",
                  targetDimension: "route",
                  affectsCompleteness: true
                };
                resolvedRoutes.push({
                  routeValue: {
                    state: "dynamic",
                    expression: `${dynamicBaseInfo.expr}${routePattern.rawPath}`,
                    reason: dynamicBaseInfo.reason,
                    evidence: [...dynamicBaseInfo.evidence, evidence, ...cs.evidence]
                  },
                  relativePath: {
                    state: "known",
                    value: routePattern,
                    strength: "resolved",
                    evidence: [evidence, ...cs.evidence]
                  },
                  baseUrlState: "dynamic",
                  warning: warn,
                  callNode: cs.callNode,
                  callSpan: cs.callSpan,
                  staticValue: cs.staticValue
                });
              } else {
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
            }

            const firstRoute = resolvedRoutes[0].routeValue;
            return {
              routeValue: firstRoute,
              ...(resolvedRoutes[0].relativePath
                ? { relativePath: resolvedRoutes[0].relativePath }
                : {}),
              ...(resolvedRoutes[0].fallbackCandidate
                ? { fallbackCandidate: resolvedRoutes[0].fallbackCandidate }
                : {}),
              ...(resolvedRoutes[0].baseUrlState
                ? { baseUrlState: resolvedRoutes[0].baseUrlState }
                : {}),
              helperResolution: {
                status: "resolved",
                resolvedRoutes,
                dynamicRoutes: []
              }
            };
          }

          if (callsitesResult.status === "mixed") {
            const resolvedRoutes: ResolvedHelperRoute[] = [];
            for (const cs of callsitesResult.resolvedCallsites) {
              const resolvedSegments = rawSegments.map((s) => (s === segText ? cs.staticValue : s));
              const resolvedPathRaw = "/" + resolvedSegments.filter((s) => s.length > 0).join("/");
              const routePattern = parseRawPathToPattern(resolvedPathRaw);

              const evidence: EvidenceRef = {
                id: `ev-path-${argNode.range.start}-${cs.callNode.range.start}`,
                kind: "local-declaration",
                strength: "resolved",
                source: cs.callSpan,
                description: `Resolved URL '${routePattern.rawPath}' from helper call to '${fnName}' in ${frameworkName} call`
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

            const dynamicRoutes: DynamicHelperRoute[] = [];
            for (const dyn of callsitesResult.dynamicCallsites) {
              const warn: AnalysisWarning = {
                code: "DYNAMIC_ROUTE",
                message: `Dynamic route argument in helper callsite to '${fnName}' cannot be statically resolved: ${dyn.expressionText}`,
                source: dyn.callSpan,
                analyzerId: "analyzer-js-ts",
                scope: "consumer",
                targetDimension: "route",
                affectsCompleteness: true
              };

              dynamicRoutes.push({
                routeValue: {
                  state: "dynamic",
                  expression: `${rawText} (via ${fnName}(${dyn.expressionText}))`,
                  reason: `Dynamic route argument '${dyn.expressionText}' in helper callsite to '${fnName}'`,
                  evidence: [
                    {
                      id: `ev-path-${argNode.range.start}-${dyn.callNode.range.start}`,
                      kind: "literal-syntax",
                      strength: "inferred",
                      source: dyn.callSpan,
                      description: `Dynamic route argument in helper callsite to '${fnName}'`
                    }
                  ]
                },
                warning: warn,
                callNode: dyn.callNode,
                callSpan: dyn.callSpan
              });
            }

            const firstRoute =
              resolvedRoutes.length > 0
                ? resolvedRoutes[0].routeValue
                : dynamicRoutes[0].routeValue;

            return {
              routeValue: firstRoute,
              warning: dynamicRoutes[0]?.warning,
              helperResolution: {
                status: "mixed",
                resolvedRoutes,
                dynamicRoutes
              }
            };
          }

          if (callsitesResult.status === "no-callsites") {
            const warning: AnalysisWarning = {
              code: "DYNAMIC_ROUTE",
              message: `Dynamic URL parameter forwarded in helper function; individual endpoints are analyzed at wrapper callsites: ${identName}`,
              source: argSpan,
              analyzerId: "analyzer-js-ts",
              scope: "consumer",
              targetDimension: "route",
              affectsCompleteness: false
            };

            return {
              routeValue: {
                state: "dynamic",
                expression: rawText,
                reason: `Dynamic URL parameter forwarded in helper function without discoverable callsites: ${identName}`,
                evidence: [
                  {
                    id: `ev-path-${argNode.range.start}`,
                    kind: "literal-syntax",
                    strength: "inferred",
                    source: argSpan,
                    description: `Dynamic URL parameter forwarded in helper function`
                  }
                ]
              },
              warning,
              helperResolution: {
                status: "no-callsites",
                resolvedRoutes: [],
                dynamicRoutes: [
                  {
                    routeValue: {
                      state: "dynamic",
                      expression: rawText,
                      reason: `Dynamic URL parameter forwarded in helper function without discoverable callsites: ${identName}`,
                      evidence: []
                    },
                    warning
                  }
                ]
              }
            };
          }

          if (callsitesResult.status === "unresolved" || callsitesResult.status === "escaping") {
            const warning: AnalysisWarning = {
              code: "DYNAMIC_ROUTE",
              message: `Dynamic URL parameter forwarded in helper function cannot be statically resolved: ${identName}`,
              source: argSpan,
              analyzerId: "analyzer-js-ts",
              scope: "consumer",
              targetDimension: "route",
              affectsCompleteness: true
            };

            return {
              routeValue: {
                state: "dynamic",
                expression: rawText,
                reason: `Dynamic URL parameter in helper function cannot be statically resolved: ${identName}`,
                evidence: [
                  {
                    id: `ev-path-${argNode.range.start}`,
                    kind: "literal-syntax",
                    strength: "inferred",
                    source: argSpan,
                    description: `Dynamic URL parameter forwarded in helper function`
                  }
                ]
              },
              warning,
              helperResolution: {
                status: callsitesResult.status,
                resolvedRoutes: [],
                dynamicRoutes: [
                  {
                    routeValue: {
                      state: "dynamic",
                      expression: rawText,
                      reason: `Dynamic URL parameter in helper function cannot be statically resolved: ${identName}`,
                      evidence: []
                    },
                    warning
                  }
                ]
              }
            };
          }
        }
      }

      // If not an unexported helper parameter (e.g. exported client method like export function getPost(id)),
      // retain standard parameter segment representation:
      segments.push({ kind: "parameter", name: identName });
      continue;
    }

    // Non-identifier expression (function call, binary expression, ternary, etc.)
    isDynamicAmbiguous = true;
    dynamicReason = `Dynamic expression '${exprNode.text()}' in template string URL might represent multiple path segments`;
    break;
  }

  if (isDynamicAmbiguous) {
    const warning: AnalysisWarning = {
      code: "DYNAMIC_ROUTE",
      message: `Dynamic template string in ${frameworkName} URL cannot be statically resolved: ${rawText}`,
      source: argSpan,
      analyzerId: "analyzer-js-ts",
      scope: "consumer",
      targetDimension: "route",
      affectsCompleteness: true
    };

    const evidence: EvidenceRef = {
      id: `ev-path-${argNode.range.start}`,
      kind: "literal-syntax",
      strength: "inferred",
      source: argSpan,
      description: `Dynamic template string URL expression in ${frameworkName} call`
    };

    return {
      routeValue: {
        state: "dynamic",
        expression: rawText,
        reason: dynamicReason || "Dynamic template string URL interpolation",
        evidence: [evidence]
      },
      warning
    };
  }

  // Successfully extracted parameterized RoutePattern!
  const trailingSlash = pathRawText.length > 1 && pathRawText.endsWith("/") ? "present" : "absent";
  const rawPath =
    "/" +
    segments
      .map((s) =>
        s.kind === "parameter"
          ? `:${s.name}`
          : s.kind === "wildcard"
            ? "*"
            : s.kind === "static"
              ? s.value
              : s.sourceText
      )
      .join("/");

  const routePattern: RoutePattern = {
    segments,
    trailingSlash,
    queryHandling: trailingQueryBuilderFound ? "unknown" : "excluded-from-path",
    rawPath
  };

  const detailNotes: string[] = [];
  if (hasUriEncodedParam) {
    detailNotes.push("encodeURIComponent parameter");
  }
  if (trailingQueryBuilderFound) {
    detailNotes.push("dynamic query suffix uncertainty preserved");
  }
  const detailSuffix = detailNotes.length > 0 ? ` (${detailNotes.join(", ")})` : "";

  const evidence: EvidenceRef = {
    id: `ev-path-${argNode.range.start}`,
    kind: "literal-syntax",
    strength: "inferred",
    source: argSpan,
    description: `Parameterized template string URL '${routePattern.rawPath}'${detailSuffix} in ${frameworkName} call`
  };

  if (envFallbackInfo) {
    const candidateRaw = joinClientBaseUrl(envFallbackInfo.prefix, routePattern.rawPath);
    const parsedCandidate = parseRawPathToPattern(candidateRaw);
    const candidatePattern: RoutePattern = trailingQueryBuilderFound
      ? { ...parsedCandidate, queryHandling: "unknown" }
      : parsedCandidate;
    return {
      routeValue: {
        state: "dynamic",
        expression: rawText,
        reason: `${frameworkName} template URL uses unverified fallback candidate '${envFallbackInfo.prefix}' for runtime expression '${envFallbackInfo.envExpr}'`,
        evidence: [...envFallbackInfo.evidence, evidence]
      },
      relativePath: {
        state: "known",
        value: routePattern,
        strength: "inferred",
        evidence: [evidence]
      },
      fallbackCandidate: {
        state: "known",
        value: candidatePattern,
        strength: "inferred",
        evidence: [...envFallbackInfo.evidence, evidence]
      },
      baseUrlState: "inferred",
      warning: {
        code: "DYNAMIC_ROUTE",
        message: `${frameworkName} call uses unverified fallback '${envFallbackInfo.prefix}' for runtime expression '${envFallbackInfo.envExpr}'${envFallbackInfo.uncertaintyReason ? ` (${envFallbackInfo.uncertaintyReason})` : ""}`,
        source: argSpan,
        analyzerId: "analyzer-js-ts",
        scope: "consumer",
        targetDimension: "route",
        affectsCompleteness: true,
        reasonCode: envFallbackInfo.reasonCode ?? "env-fallback"
      }
    };
  }

  if (dynamicBaseInfo) {
    return {
      routeValue: {
        state: "dynamic",
        expression: rawText,
        reason: dynamicBaseInfo.reason,
        evidence: [...dynamicBaseInfo.evidence, evidence]
      },
      relativePath: {
        state: "known",
        value: routePattern,
        strength: "inferred",
        evidence: [evidence]
      },
      baseUrlState: "dynamic",
      warning: {
        code: "DYNAMIC_ROUTE",
        message: `${frameworkName} call uses unresolved runtime base URL '${dynamicBaseInfo.expr}' (${dynamicBaseInfo.reason})`,
        source: argSpan,
        analyzerId: "analyzer-js-ts",
        scope: "consumer",
        targetDimension: "route",
        affectsCompleteness: true,
        ...(dynamicBaseInfo.reasonCode ? { reasonCode: dynamicBaseInfo.reasonCode } : {})
      }
    };
  }

  return {
    routeValue: {
      state: "known",
      value: routePattern,
      strength: "inferred",
      evidence: [evidence, ...(baseUrlEvidence ?? [])]
    }
  };
}
