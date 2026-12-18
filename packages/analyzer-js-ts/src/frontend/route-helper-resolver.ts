// Route helper callsite resolver as specified in Phase 6.3 Task 3.
// Resolves static route path parameters forwarded through unexported local helper functions.

import type {
  AnalysisWarning,
  DocumentUri,
  EvidenceRef,
  HttpMethod,
  ObservedValue,
  RoutePattern,
  SourceSpan,
  SyntaxNode
} from "@undrift/core";
import { PositionMapper } from "@undrift/parser-tree-sitter";
import type { LocalReferenceResolver } from "../project-index/local-reference-resolver";
import type {
  LocalDeclarationIndex,
  LocalImportDeclaration,
  LocalVariableDeclaration
} from "../project-index/local-declaration-index";
import { matchesModuleSpecifier } from "../shapes/cross-module-flow-resolver";
import { resolveBaseUrlExpression } from "../project-index/base-url-resolver";

export interface EnclosingParameterInfo {
  readonly name: string;
  readonly index: number;
  readonly node: SyntaxNode;
}

export interface EnclosingFunctionInfo {
  readonly fnNode: SyntaxNode;
  readonly fnName?: string;
  readonly isExported: boolean;
  readonly isModuleScope: boolean;
  readonly params: readonly EnclosingParameterInfo[];
}

export interface ResolvedHelperCallsite {
  readonly callNode: SyntaxNode;
  readonly callSpan: SourceSpan;
  readonly staticValue: string;
  readonly evidence: readonly EvidenceRef[];
}

export interface DynamicHelperCallsite {
  readonly callNode: SyntaxNode;
  readonly callSpan: SourceSpan;
  readonly expressionText: string;
}

export interface RouteHelperCallsitesResult {
  readonly status: "resolved" | "mixed" | "unresolved" | "escaping" | "no-callsites";
  readonly fnName?: string;
  readonly paramIndex?: number;
  readonly paramName?: string;
  readonly resolvedCallsites: readonly ResolvedHelperCallsite[];
  readonly dynamicCallsites: readonly DynamicHelperCallsite[];
}

export interface ResolvedHelperRoute {
  readonly routeValue: ObservedValue<RoutePattern>;
  readonly relativePath?: ObservedValue<RoutePattern>;
  readonly fallbackCandidate?: ObservedValue<RoutePattern>;
  readonly baseUrlState?: "known" | "resolved" | "inferred" | "dynamic" | "unknown";
  readonly warning?: AnalysisWarning;
  readonly callNode: SyntaxNode;
  readonly callSpan: SourceSpan;
  readonly staticValue: string;
}

export interface DynamicHelperRoute {
  readonly routeValue: ObservedValue<RoutePattern>;
  readonly warning: AnalysisWarning;
  readonly callNode?: SyntaxNode;
  readonly callSpan?: SourceSpan;
}

export interface RouteHelperResolution {
  readonly status: "resolved" | "mixed" | "no-callsites" | "unresolved" | "escaping";
  readonly resolvedRoutes: readonly ResolvedHelperRoute[];
  readonly dynamicRoutes: readonly DynamicHelperRoute[];
}

/**
 * Checks if a symbol identifier is exported anywhere in the document AST.
 */
export function isSymbolExported(root: SyntaxNode, symbolName: string): boolean {
  for (const child of root.namedChildren()) {
    // 1. ES Module export statements
    if (child.kind === "export_statement") {
      const text = child.text();
      if (!text.includes(symbolName)) {
        continue;
      }

      // Check export clause specifiers e.g. export { requestUser, foo as bar }
      const exportClause = child.namedChildren().find((c) => c.kind === "export_clause");
      if (exportClause) {
        for (const spec of exportClause.namedChildren()) {
          if (spec.kind === "export_specifier") {
            const nameNode = spec.childForField("name") ?? spec.namedChildren()[0];
            const aliasNode = spec.childForField("alias") ?? spec.namedChildren()[1];
            if (nameNode?.text() === symbolName || aliasNode?.text() === symbolName) {
              return true;
            }
          }
        }
      }

      // Check default export e.g. export default requestUser;
      const valNode = child.childForField("value") ?? child.namedChildren()[0];
      if (valNode?.kind === "identifier" && valNode.text() === symbolName) {
        return true;
      }

      // Check declaration e.g. export function requestUser or export const requestUser
      const decl = child.childForField("declaration") ?? child.namedChildren()[0];
      if (decl) {
        if (
          decl.kind === "function_declaration" ||
          decl.kind === "generator_function_declaration"
        ) {
          const fnName = decl.childForField("name")?.text();
          if (fnName === symbolName) {
            return true;
          }
        } else if (decl.kind === "lexical_declaration" || decl.kind === "variable_declaration") {
          for (const declarator of decl.namedChildren()) {
            if (declarator.kind === "variable_declarator") {
              const varName = declarator.childForField("name")?.text();
              if (varName === symbolName) {
                return true;
              }
            }
          }
        }
      }
    }

    // 2. CommonJS module.exports or exports.xyz
    if (child.kind === "expression_statement") {
      const expr = child.namedChildren()[0];
      if (expr && expr.kind === "assignment_expression") {
        const left = expr.childForField("left") ?? expr.namedChildren()[0];
        const right = expr.childForField("right") ?? expr.namedChildren()[1];
        const leftText = left?.text() ?? "";

        // module.exports = symbolName
        if (leftText === "module.exports" && right?.text() === symbolName) {
          return true;
        }

        // module.exports = { symbolName } or { foo: symbolName }
        if (leftText === "module.exports" && right?.kind === "object") {
          if (right.text().includes(symbolName)) {
            for (const prop of right.namedChildren()) {
              if (prop.kind === "shorthand_property_identifier" && prop.text() === symbolName) {
                return true;
              }
              if (prop.kind === "pair") {
                const val = prop.childForField("value") ?? prop.namedChildren()[1];
                if (val?.text() === symbolName) {
                  return true;
                }
              }
            }
          }
        }

        // exports.symbolName = ... or module.exports.symbolName = ...
        if (leftText === `exports.${symbolName}` || leftText === `module.exports.${symbolName}`) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Checks whether a function syntax node is declared directly at module/file scope
 * rather than being nested inside another function, method, or class body.
 */
export function isFunctionAtModuleScope(fnNode: SyntaxNode, root?: SyntaxNode): boolean {
  let p: SyntaxNode | undefined = fnNode.parent();
  while (p) {
    if (root && p.range.start === root.range.start && p.range.end === root.range.end) {
      return true;
    }
    if (p.kind === "program") {
      return true;
    }
    // If the function is declared inside another function, method, or class body, it is NOT at module scope
    if (
      p.kind === "function_declaration" ||
      p.kind === "function_expression" ||
      p.kind === "arrow_function" ||
      p.kind === "method_definition" ||
      p.kind === "generator_function" ||
      p.kind === "generator_function_declaration" ||
      p.kind === "class_declaration" ||
      p.kind === "class_expression" ||
      p.kind === "class_body"
    ) {
      return false;
    }
    p = p.parent();
  }
  return true;
}

/**
 * Checks whether an occurrence of an identifier is shadowed by an intervening parameter or local declaration.
 */
export function isIdentifierShadowed(
  node: SyntaxNode,
  symbolName: string,
  declNode: SyntaxNode
): boolean {
  let curr: SyntaxNode | undefined = node.parent();
  while (curr) {
    if (curr.range.start === declNode.range.start && curr.range.end === declNode.range.end) {
      break;
    }
    if (
      curr.kind === "function_declaration" ||
      curr.kind === "function_expression" ||
      curr.kind === "arrow_function" ||
      curr.kind === "method_definition"
    ) {
      const paramsNode =
        curr.childForField("parameters") ??
        curr.namedChildren().find((c) => c.kind === "formal_parameters");
      if (paramsNode) {
        for (const p of paramsNode.namedChildren()) {
          let paramName: string | undefined;
          if (p.kind === "identifier") {
            paramName = p.text();
          } else if (p.kind === "required_parameter" || p.kind === "optional_parameter") {
            const pat = p.childForField("pattern") ?? p.namedChildren()[0];
            if (pat?.kind === "identifier") paramName = pat.text();
          }
          if (paramName === symbolName) {
            return true;
          }
        }
      }
    }

    if (curr.kind === "statement_block") {
      for (const stmt of curr.namedChildren()) {
        if (stmt.range.start === declNode.range.start && stmt.range.end === declNode.range.end) {
          continue;
        }
        if (stmt.kind === "lexical_declaration" || stmt.kind === "variable_declaration") {
          for (const declarator of stmt.namedChildren()) {
            if (declarator.kind === "variable_declarator") {
              const nameNode = declarator.childForField("name") ?? declarator.namedChildren()[0];
              if (nameNode?.kind === "identifier" && nameNode.text() === symbolName) {
                if (declarator.range.start < node.range.start) {
                  return true;
                }
              }
            }
          }
        }
      }
    }

    curr = curr.parent();
  }
  return false;
}

/**
 * Finds the immediate enclosing function node, its name, export status, and formal parameters.
 */
export function findEnclosingFunction(
  node: SyntaxNode,
  root?: SyntaxNode
): EnclosingFunctionInfo | undefined {
  let curr: SyntaxNode | undefined = node.parent();
  while (curr) {
    if (
      curr.kind === "function_declaration" ||
      curr.kind === "function_expression" ||
      curr.kind === "arrow_function" ||
      curr.kind === "method_definition"
    ) {
      let fnName: string | undefined;
      const nameNode = curr.childForField("name");
      if (nameNode && nameNode.kind === "identifier") {
        fnName = nameNode.text();
      } else if (curr.parent()?.kind === "variable_declarator") {
        const varNameNode = curr.parent()?.childForField("name");
        if (varNameNode && varNameNode.kind === "identifier") {
          fnName = varNameNode.text();
        }
      } else if (curr.parent()?.kind === "pair") {
        const keyNode = curr.parent()?.childForField("key");
        if (keyNode && keyNode.kind === "identifier") {
          fnName = keyNode.text();
        }
      }

      // Check export status directly from parent AST
      let isExported = false;
      let p: SyntaxNode | undefined = curr.parent();
      while (p) {
        if (p.kind === "export_statement") {
          isExported = true;
          break;
        }
        p = p.parent();
      }

      if (!isExported && fnName && root) {
        isExported = isSymbolExported(root, fnName);
      }

      // Check module-level declaration context
      const isModuleScope = isFunctionAtModuleScope(curr, root);

      // Extract formal parameters
      const paramsNode =
        curr.childForField("parameters") ??
        curr.namedChildren().find((c) => c.kind === "formal_parameters");
      const params: EnclosingParameterInfo[] = [];

      if (paramsNode) {
        const namedChildren = paramsNode.namedChildren();
        for (let i = 0; i < namedChildren.length; i++) {
          const param = namedChildren[i];
          let paramName: string | undefined;
          if (param.kind === "identifier") {
            paramName = param.text();
          } else if (param.kind === "required_parameter" || param.kind === "optional_parameter") {
            const pattern = param.childForField("pattern") ?? param.namedChildren()[0];
            if (pattern && pattern.kind === "identifier") {
              paramName = pattern.text();
            }
          } else if (param.kind === "assignment_pattern") {
            const left = param.childForField("left") ?? param.namedChildren()[0];
            if (left && left.kind === "identifier") {
              paramName = left.text();
            }
          }
          if (paramName) {
            params.push({ name: paramName, index: i, node: param });
          }
        }
      }

      return {
        fnNode: curr,
        fnName,
        isExported,
        isModuleScope,
        params
      };
    }
    curr = curr.parent();
  }
  return undefined;
}

/**
 * Discovers and resolves callsites of an unexported local helper function.
 */
export function resolveRouteHelperCallsites(
  root: SyntaxNode,
  fnName: string,
  paramIndex: number,
  paramName: string,
  declNode: SyntaxNode,
  documentUri: DocumentUri,
  mapper: PositionMapper,
  resolver?: LocalReferenceResolver
): RouteHelperCallsitesResult {
  const directCallsites: Array<{
    callNode: SyntaxNode;
    callSpan: SourceSpan;
    argNode?: SyntaxNode;
  }> = [];
  let hasEscapingReference = false;

  function walk(n: SyntaxNode) {
    if (n.kind === "identifier" && n.text() === fnName) {
      // 1. Inside declaration itself?
      if (n.range.start >= declNode.range.start && n.range.end <= declNode.range.end) {
        return;
      }

      // Check if this reference is shadowed by an intervening lexical parameter or variable
      if (isIdentifierShadowed(n, fnName, declNode)) {
        return;
      }

      // 2. Direct callee of a call expression?
      const parent = n.parent();
      if (parent && parent.kind === "call_expression") {
        const callee = parent.childForField("function") ?? parent.namedChildren()[0];
        if (callee) {
          let isDirectCallee = false;
          if (callee.range.start === n.range.start && callee.range.end === n.range.end) {
            isDirectCallee = true;
          } else if (callee.kind === "member_expression") {
            const prop = callee.childForField("property") ?? callee.namedChildren()[1];
            if (prop && prop.range.start === n.range.start && prop.range.end === n.range.end) {
              isDirectCallee = true;
            }
          }

          if (isDirectCallee) {
            const argsNode = parent.childForField("arguments");
            const args = argsNode ? argsNode.namedChildren() : [];
            const argNode = paramIndex < args.length ? args[paramIndex] : undefined;
            const callSpan = mapper.toSourceSpanFromUtf16(
              parent.range.start,
              parent.range.end,
              documentUri
            );
            directCallsites.push({
              callNode: parent,
              callSpan,
              argNode
            });
            return;
          }
        }
      }

      // 3. Any other occurrence of fnName means it escapes as a value (e.g. passed as argument, assigned, returned, exported)
      hasEscapingReference = true;
      return;
    }

    for (const child of n.namedChildren()) {
      walk(child);
    }
  }

  walk(root);

  if (hasEscapingReference) {
    return {
      status: "escaping",
      fnName,
      paramIndex,
      paramName,
      resolvedCallsites: [],
      dynamicCallsites: []
    };
  }

  if (directCallsites.length === 0) {
    return {
      status: "no-callsites",
      fnName,
      paramIndex,
      paramName,
      resolvedCallsites: [],
      dynamicCallsites: []
    };
  }

  const resolvedCallsites: ResolvedHelperCallsite[] = [];
  const dynamicCallsites: DynamicHelperCallsite[] = [];

  for (const cs of directCallsites) {
    if (!cs.argNode) {
      dynamicCallsites.push({
        callNode: cs.callNode,
        callSpan: cs.callSpan,
        expressionText: "<missing>"
      });
      continue;
    }

    const arg = cs.argNode;
    let staticVal: string | undefined;

    // String literal e.g. 'register'
    if (arg.kind === "string") {
      staticVal = arg.text().slice(1, -1);
    } else if (arg.kind === "template_string" && !arg.text().includes("${")) {
      staticVal = arg.text().slice(1, -1);
    } else if (arg.kind === "identifier" && resolver) {
      const res = resolver.resolveConstant<string>(arg.text(), documentUri, arg.range);
      if (res.state === "resolved" && typeof res.value === "string") {
        staticVal = res.value;
      }
    }

    if (staticVal !== undefined) {
      resolvedCallsites.push({
        callNode: cs.callNode,
        callSpan: cs.callSpan,
        staticValue: staticVal,
        evidence: [
          {
            id: `ev-helper-call-${cs.callNode.range.start}`,
            kind: "local-declaration",
            strength: "resolved",
            source: cs.callSpan,
            description: `Helper call to '${fnName}' passing static route argument '${staticVal}'`
          }
        ]
      });
    } else {
      dynamicCallsites.push({
        callNode: cs.callNode,
        callSpan: cs.callSpan,
        expressionText: arg.text()
      });
    }
  }

  let status: RouteHelperCallsitesResult["status"];
  if (dynamicCallsites.length === 0 && resolvedCallsites.length > 0) {
    status = "resolved";
  } else if (resolvedCallsites.length > 0 && dynamicCallsites.length > 0) {
    status = "mixed";
  } else {
    status = "unresolved";
  }

  return {
    status,
    fnName,
    paramIndex,
    paramName,
    resolvedCallsites,
    dynamicCallsites
  };
}

export interface GenericTransportCheckResult {
  readonly isTransportHelper: boolean;
  readonly allResolved: boolean;
  readonly resolvedCount: number;
  readonly dynamicCount: number;
}

/**
 * Checks whether an exported generic transport function (such as `request(url, options)`)
 * forwards a dynamic URL parameter whose callers across the workspace provide concrete endpoints.
 */
export function isGenericTransportHelperResolved(
  fnName: string,
  paramIndex: number,
  declDocUri: DocumentUri,
  index?: LocalDeclarationIndex
): GenericTransportCheckResult {
  if (!index) {
    return { isTransportHelper: false, allResolved: false, resolvedCount: 0, dynamicCount: 0 };
  }

  const allDecls = index.lookupSymbols(fnName);
  const imports = allDecls.filter(
    (d) =>
      d.kind === "import" && matchesModuleSpecifier(d.documentUri, d.moduleSpecifier, declDocUri)
  );

  if (imports.length === 0) {
    return { isTransportHelper: false, allResolved: false, resolvedCount: 0, dynamicCount: 0 };
  }

  let totalCalls = 0;
  let dynamicCalls = 0;
  let resolvedCalls = 0;

  for (const imp of imports) {
    const parsed = index.getParsedDocument(imp.documentUri);
    if (!parsed) continue;

    const localIndex = index;
    function walk(n: SyntaxNode) {
      if (n.kind === "call_expression") {
        const callee = n.childForField("function");
        if (callee?.kind === "identifier" && callee.text() === imp.name) {
          totalCalls++;
          const args = n.childForField("arguments")?.namedChildren() ?? [];
          if (paramIndex < args.length) {
            const arg = args[paramIndex];
            let isStatic = false;
            if (arg.kind === "string") {
              isStatic = true;
            } else if (arg.kind === "binary_expression") {
              const left = arg.childForField("left");
              if (left?.kind === "string") {
                isStatic = true;
              }
            } else if (arg.kind === "template_string") {
              isStatic = true;
            } else if (arg.kind === "identifier") {
              const localDecls = localIndex.getDeclarationsForDocument(imp.documentUri);
              const varDecl = localDecls.find(
                (d): d is LocalVariableDeclaration => d.kind === "variable" && d.name === arg.text()
              );
              if (varDecl?.initializerText && /^['"`]\//.test(varDecl.initializerText.trim())) {
                isStatic = true;
              }
            }
            if (isStatic) {
              resolvedCalls++;
            } else {
              dynamicCalls++;
            }
          } else {
            dynamicCalls++;
          }
        }
      }
      for (const c of n.namedChildren()) walk(c);
    }
    walk(parsed.root);
  }

  if (totalCalls > 0 && dynamicCalls === 0) {
    return {
      isTransportHelper: true,
      allResolved: true,
      resolvedCount: resolvedCalls,
      dynamicCount: 0
    };
  }
  if (totalCalls > 0 && dynamicCalls > 0) {
    return {
      isTransportHelper: true,
      allResolved: false,
      resolvedCount: resolvedCalls,
      dynamicCount: dynamicCalls
    };
  }
  return { isTransportHelper: false, allResolved: false, resolvedCount: 0, dynamicCount: 0 };
}

export interface FetchWrapperDescriptor {
  readonly fnName: string;
  readonly documentUri: DocumentUri;
  readonly definitionSpan: SourceSpan;
  readonly fetchCallStart: number;
  readonly fetchCallEnd: number;
  readonly pathParamIndex: number;
  readonly pathParamName: string;
  readonly optionsParamIndex?: number;
  readonly optionsParamName?: string;
  readonly baseUrlPrefix: string;
  readonly baseUrlState: "known" | "resolved" | "inferred" | "dynamic" | "unknown";
  readonly baseUrlReason?: string;
  readonly baseUrlExpression?: string;
  readonly baseUrlEnvExpression?: string;
  readonly baseUrlUncertaintyReason?: string;
  readonly baseUrlReasonCode?: string;
  readonly baseUrlEvidence?: readonly EvidenceRef[];
  readonly wrapperFixedMethod?: HttpMethod;
  readonly wrapperMethodSpreadRisk?: boolean;
}

const VALID_WRAPPER_HTTP_METHODS = new Set<string>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "HEAD"
]);

const wrapperCache = new WeakMap<
  object,
  Map<DocumentUri, readonly FetchWrapperDescriptor[]>
>();

function isDirectFetchCallNode(node: SyntaxNode): boolean {
  if (node.kind !== "call_expression") return false;
  const fnNode = node.childForField("function") ?? node.namedChildren()[0];
  if (!fnNode) return false;
  if (fnNode.kind === "identifier" && fnNode.text() === "fetch") return true;
  if (fnNode.kind === "member_expression") {
    const obj = fnNode.childForField("object") ?? fnNode.namedChildren()[0];
    const prop = fnNode.childForField("property") ?? fnNode.namedChildren()[1];
    return (
      prop?.text() === "fetch" && (obj?.text() === "window" || obj?.text() === "globalThis")
    );
  }
  return false;
}

function findLocalConstInitializerInFunction(
  fnNode: SyntaxNode,
  varName: string
): SyntaxNode | undefined {
  let found: SyntaxNode | undefined;
  function search(n: SyntaxNode): void {
    if (found || n.kind === "ERROR" || n.isMissingToken?.()) return;
    if (n.kind === "lexical_declaration" && n.text().trimStart().startsWith("const ")) {
      for (const dec of n.namedChildren()) {
        if (dec.kind === "variable_declarator") {
          const nameN = dec.childForField("name") ?? dec.namedChildren()[0];
          const valN = dec.childForField("value") ?? dec.namedChildren()[1];
          if (nameN?.text() === varName && valN) {
            found = valN;
            return;
          }
        }
      }
    }
    for (const c of n.namedChildren()) {
      search(c);
    }
  }
  search(fnNode);
  return found;
}

function collectRestOptionAliases(
  fnNode: SyntaxNode,
  params: readonly EnclosingParameterInfo[]
): Map<string, number> {
  const aliasToParamIndex = new Map<string, number>();
  for (const p of params) {
    aliasToParamIndex.set(p.name, p.index);
  }

  function walkDecls(n: SyntaxNode): void {
    if (n.kind === "variable_declarator") {
      const nameNode = n.childForField("name") ?? n.namedChildren()[0];
      const valNode = n.childForField("value") ?? n.namedChildren()[1];
      if (nameNode?.kind === "object_pattern" && valNode?.kind === "identifier") {
        const paramIdx = aliasToParamIndex.get(valNode.text());
        if (paramIdx !== undefined) {
          for (const child of nameNode.namedChildren()) {
            if (child.kind === "rest_pattern") {
              const ident = child.namedChildren().find((c) => c.kind === "identifier");
              if (ident) {
                aliasToParamIndex.set(ident.text(), paramIdx);
              }
            }
          }
        }
      }
    }
    for (const c of n.namedChildren()) {
      walkDecls(c);
    }
  }
  walkDecls(fnNode);
  return aliasToParamIndex;
}

/**
 * Discovers exported module-scope functions that act as bounded 1-hop `fetch` wrappers
 * forwarding a URL/path parameter (and optional options parameter) into `fetch()`.
 */
export function discoverFetchWrappers(
  index: LocalDeclarationIndex,
  resolver?: LocalReferenceResolver
): ReadonlyMap<DocumentUri, readonly FetchWrapperDescriptor[]> {
  const cacheKey: object = resolver ?? index;
  const cached = wrapperCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const result = new Map<DocumentUri, FetchWrapperDescriptor[]>();

  for (const uri of index.getDocumentUris()) {
    const parsed = index.getParsedDocument(uri);
    const doc = index.getDocument(uri);
    if (!parsed || !doc) continue;

    const mapper = new PositionMapper(doc.text, uri);
    const descriptors: FetchWrapperDescriptor[] = [];

    function walk(node: SyntaxNode, isRoot = true): void {
      if (!isRoot && (node.kind === "ERROR" || node.isMissingToken?.())) {
        return;
      }

      if (isDirectFetchCallNode(node) && !node.containsSyntaxError?.()) {
        const enclosingFn = findEnclosingFunction(node, parsed!.root);
        if (enclosingFn?.isExported && enclosingFn.isModuleScope && enclosingFn.fnName) {
          const args = node.childForField("arguments")?.namedChildren() ?? [];
          if (args.length >= 1) {
            let urlArg = args[0];
            if (urlArg.kind === "identifier" && !enclosingFn.params.some((p) => p.name === urlArg.text())) {
              const localTargetInit = findLocalConstInitializerInFunction(enclosingFn.fnNode, urlArg.text());
              if (localTargetInit) {
                urlArg = localTargetInit;
              }
            }
            let matchedPathParam: EnclosingParameterInfo | undefined;
            let baseUrlPrefix = "";
            let baseUrlState: FetchWrapperDescriptor["baseUrlState"] = "known";
            let baseUrlReason: string | undefined;
            let baseUrlExpression: string | undefined;
            let baseUrlEnvExpression: string | undefined;
            let baseUrlUncertaintyReason: string | undefined;
            let baseUrlReasonCode: string | undefined;
            let baseUrlEvidence: readonly EvidenceRef[] | undefined;
            let pathSupported = false;

            if (urlArg.kind === "identifier") {
              matchedPathParam = enclosingFn.params.find((p) => p.name === urlArg.text());
              if (matchedPathParam) {
                pathSupported = true;
                baseUrlState = "known";
              }
            } else if (urlArg.kind === "template_string") {
              const subs = urlArg.namedChildren().filter((c) => c.kind === "template_substitution");
              if (subs.length === 1) {
                const subExpr = subs[0].childForField("expression") ?? subs[0].namedChildren()[0];
                if (subExpr?.kind === "identifier") {
                  const p = enclosingFn.params.find((pr) => pr.name === subExpr.text());
                  if (p) {
                    const rawBefore = urlArg
                      .text()
                      .slice(1, subs[0].range.start - urlArg.range.start);
                    const rawAfter = urlArg
                      .text()
                      .slice(subs[0].range.end - urlArg.range.start, -1);
                    if (!rawAfter || rawAfter.startsWith("?")) {
                      matchedPathParam = p;
                      baseUrlPrefix = rawBefore.replace(/\/+$/, "");
                      baseUrlState = "known";
                      pathSupported = true;
                    }
                  }
                }
              } else if (subs.length === 2) {
                const firstExpr = subs[0].childForField("expression") ?? subs[0].namedChildren()[0];
                const secondExpr = subs[1].childForField("expression") ?? subs[1].namedChildren()[0];
                if (firstExpr && secondExpr?.kind === "identifier") {
                  const p = enclosingFn.params.find((pr) => pr.name === secondExpr.text());
                  const rawAfter = urlArg
                    .text()
                    .slice(subs[1].range.end - urlArg.range.start, -1);
                  const rawBetween = urlArg
                    .text()
                    .slice(subs[0].range.end - urlArg.range.start, subs[1].range.start - urlArg.range.start);
                  if (p && (!rawAfter || rawAfter.startsWith("?")) && !rawBetween.includes("${")) {
                    const baseRes = resolveBaseUrlExpression(firstExpr, uri, resolver);
                    const betweenClean = rawBetween.replace(/\/+$/, "");
                    matchedPathParam = p;
                    pathSupported = true;

                    if (baseRes.state === "resolved") {
                      baseUrlPrefix = (baseRes.prefix + betweenClean).replace(/\/+$/, "");
                      baseUrlState =
                        baseRes.strength === "inferred"
                          ? "inferred"
                          : baseRes.strength === "direct"
                            ? "known"
                            : "resolved";
                      baseUrlEnvExpression = baseRes.envExpression;
                      baseUrlUncertaintyReason = baseRes.uncertaintyReason;
                      baseUrlReasonCode = baseRes.reasonCode;
                      baseUrlEvidence = baseRes.evidence;
                    } else {
                      baseUrlPrefix = "";
                      baseUrlState = baseRes.state;
                      baseUrlReason = baseRes.reason;
                      baseUrlExpression = baseRes.expression;
                      baseUrlReasonCode = baseRes.reasonCode;
                      baseUrlEvidence = baseRes.evidence;
                    }
                  }
                }
              }
            } else if (urlArg.kind === "binary_expression") {
              const left = urlArg.childForField("left");
              const right = urlArg.childForField("right");
              const op = urlArg.children().find((c) => c.text() === "+");
              if (op && left && right?.kind === "identifier") {
                const p = enclosingFn.params.find((pr) => pr.name === right.text());
                if (p) {
                  const baseRes = resolveBaseUrlExpression(left, uri, resolver);
                  matchedPathParam = p;
                  pathSupported = true;
                  if (baseRes.state === "resolved") {
                    baseUrlPrefix = baseRes.prefix;
                    baseUrlState =
                      baseRes.strength === "inferred"
                        ? "inferred"
                        : baseRes.strength === "direct"
                          ? "known"
                          : "resolved";
                    baseUrlEnvExpression = baseRes.envExpression;
                    baseUrlUncertaintyReason = baseRes.uncertaintyReason;
                    baseUrlReasonCode = baseRes.reasonCode;
                    baseUrlEvidence = baseRes.evidence;
                  } else {
                    baseUrlPrefix = "";
                    baseUrlState = baseRes.state;
                    baseUrlReason = baseRes.reason;
                    baseUrlExpression = baseRes.expression;
                    baseUrlReasonCode = baseRes.reasonCode;
                    baseUrlEvidence = baseRes.evidence;
                  }
                }
              }
            }

            if (pathSupported && matchedPathParam) {
              const optionAliases = collectRestOptionAliases(enclosingFn.fnNode, enclosingFn.params);
              let optionsParamIndex: number | undefined;
              let optionsParamName: string | undefined;
              let wrapperFixedMethod: HttpMethod | undefined;
              let wrapperMethodSpreadRisk = false;

              if (args.length > 1) {
                const optArg = args[1];
                if (optArg.kind === "identifier") {
                  const idx = optionAliases.get(optArg.text());
                  if (idx !== undefined && idx !== matchedPathParam.index) {
                    optionsParamIndex = idx;
                    optionsParamName = enclosingFn.params[idx]?.name;
                  }
                } else if (optArg.kind === "object") {
                  // Evaluate properties and spreads in source order
                  for (const child of optArg.namedChildren()) {
                    if (child.kind === "spread_element") {
                      const spreadExpr = child.namedChildren()[0];
                      const spreadIdent = spreadExpr?.kind === "identifier" ? spreadExpr.text() : undefined;
                      const idx = spreadIdent ? optionAliases.get(spreadIdent) : undefined;
                      if (idx !== undefined && idx !== matchedPathParam.index) {
                        optionsParamIndex = idx;
                        optionsParamName = enclosingFn.params[idx]?.name;
                      }
                      // Any dynamic spread overrides earlier wrapper-set method
                      wrapperFixedMethod = undefined;
                      wrapperMethodSpreadRisk = true;
                    } else if (child.kind === "pair") {
                      const keyNode = child.childForField("key") ?? child.namedChildren()[0];
                      const valNode = child.childForField("value") ?? child.namedChildren()[1];
                      let keyText = keyNode?.text() ?? "";
                      if (keyNode?.kind === "string") keyText = keyText.slice(1, -1);
                      if (keyText.toLowerCase() === "method" && valNode?.kind === "string") {
                        const rawM = valNode.text().slice(1, -1).toUpperCase();
                        if (VALID_WRAPPER_HTTP_METHODS.has(rawM)) {
                          wrapperFixedMethod = rawM as HttpMethod;
                          wrapperMethodSpreadRisk = false;
                        }
                      }
                    }
                  }
                }
              } else if (enclosingFn.params.length > matchedPathParam.index + 1) {
                // Wrapper only calls fetch(url) without options, or options handled internally
              }

              descriptors.push({
                fnName: enclosingFn.fnName,
                documentUri: uri,
                definitionSpan: mapper.toSourceSpanFromUtf16(
                  enclosingFn.fnNode.range.start,
                  enclosingFn.fnNode.range.end,
                  uri
                ),
                fetchCallStart: node.range.start,
                fetchCallEnd: node.range.end,
                pathParamIndex: matchedPathParam.index,
                pathParamName: matchedPathParam.name,
                optionsParamIndex,
                optionsParamName,
                baseUrlPrefix,
                baseUrlState,
                baseUrlReason,
                baseUrlExpression,
                baseUrlEnvExpression,
                baseUrlUncertaintyReason,
                baseUrlReasonCode,
                baseUrlEvidence,
                wrapperFixedMethod,
                wrapperMethodSpreadRisk
              });
            }
          }
        }
      }

      for (const child of node.namedChildren()) {
        walk(child, false);
      }
    }

    walk(parsed.root);
    if (descriptors.length > 0) {
      result.set(uri, descriptors);
    }
  }

  wrapperCache.set(cacheKey, result);
  return result;
}

/**
 * Checks whether an exported Fetch wrapper has at least one imported callsite in the indexed workspace.
 */
export function hasCrossModuleWrapperCallsites(
  wrapper: FetchWrapperDescriptor,
  index: LocalDeclarationIndex
): boolean {
  const importDecls = index.getDeclarationsByKind("import") as readonly LocalImportDeclaration[];
  for (const imp of importDecls) {
    const matchesSymbol =
      imp.importedName === wrapper.fnName ||
      (imp.importedName === "default" && imp.name === wrapper.fnName);
    if (!matchesSymbol) continue;
    if (!matchesModuleSpecifier(imp.documentUri, imp.moduleSpecifier, wrapper.documentUri)) {
      continue;
    }

    const parsed = index.getParsedDocument(imp.documentUri);
    if (!parsed) continue;

    let called = false;
    function scanCall(n: SyntaxNode): void {
      if (called) return;
      if (n.kind === "call_expression") {
        const fnNode = n.childForField("function") ?? n.namedChildren()[0];
        if (fnNode?.kind === "identifier" && fnNode.text() === imp.name) {
          called = true;
          return;
        }
      }
      for (const c of n.namedChildren()) scanCall(c);
    }
    scanCall(parsed.root);
    if (called) return true;
  }
  return false;
}

/**
 * Checks whether an exported Fetch wrapper has at least one call site inside its own defining module.
 */
export function hasSameModuleWrapperCallsites(
  wrapper: FetchWrapperDescriptor,
  index: LocalDeclarationIndex
): boolean {
  const parsed = index.getParsedDocument(wrapper.documentUri);
  if (!parsed) return false;

  const definitionStart = wrapper.definitionSpan.range.start;
  const definitionEnd = wrapper.definitionSpan.range.end;
  let called = false;
  function scanCall(n: SyntaxNode): void {
    if (called) return;
    if (n.kind === "call_expression") {
      const fnNode = n.childForField("function") ?? n.namedChildren()[0];
      const isInsideDefinition =
        n.range.start >= definitionStart && n.range.end <= definitionEnd;
      if (
        !isInsideDefinition &&
        fnNode?.kind === "identifier" &&
        fnNode.text() === wrapper.fnName
      ) {
        called = true;
        return;
      }
    }
    for (const c of n.namedChildren()) scanCall(c);
  }
  scanCall(parsed.root);
  return called;
}

/**
 * Builds a map of locally bound function names in `documentUri` that resolve to an
 * exported 1-hop Fetch wrapper in another module.
 */
export function resolveImportedFetchWrappers(
  documentUri: DocumentUri,
  index: LocalDeclarationIndex,
  resolver?: LocalReferenceResolver
): Map<string, FetchWrapperDescriptor> {
  const allWrappers = discoverFetchWrappers(index, resolver);
  const resolved = new Map<string, FetchWrapperDescriptor>();
  if (allWrappers.size === 0) {
    return resolved;
  }

  const imports = index.getDeclarationsByKind("import", documentUri) as readonly LocalImportDeclaration[];
  for (const imp of imports) {
    for (const [targetUri, descriptors] of allWrappers.entries()) {
      if (targetUri === documentUri) continue;
      if (!matchesModuleSpecifier(documentUri, imp.moduleSpecifier, targetUri)) {
        continue;
      }
      const match = descriptors.find(
        (d) =>
          imp.importedName === d.fnName ||
          (imp.importedName === "default" && descriptors.length === 1)
      );
      if (match) {
        resolved.set(imp.name, match);
      }
    }
  }

  return resolved;
}
