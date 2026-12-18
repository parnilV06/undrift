// Bounded lexical-scope-aware alias and mutation tracker for Axios configuration spreads.
// Enforces the soundness invariant: if UNDRIFT cannot establish that a spread-derived
// configuration object remains unchanged, its original baseURL must not be reported as known.

import type { DocumentUri, SyntaxNode } from "@undrift/core";
import type { LocalDeclaration } from "../project-index/local-declaration-index";
import type { LocalReferenceResolver } from "../project-index/local-reference-resolver";
import { matchesModuleSpecifier } from "../shapes/cross-module-flow-resolver";
import {
  resolveImportedTargetDeclaration,
  resolveModuleMemberTarget,
  unwrapTransparentExpression
} from "../project-index/base-url-resolver";

export interface LexicalBinding {
  readonly id: string;
  readonly name: string;
  readonly isConst: boolean;
  readonly isImport: boolean;
  readonly declarationKind:
    | "const"
    | "let"
    | "var"
    | "param"
    | "function"
    | "import"
    | "catch"
    | "ambient"
    | "other";
  readonly scopeKey: string;
  readonly nameNode: SyntaxNode;
  readonly initializerNode?: SyntaxNode;
  readonly declaratorNode?: SyntaxNode;
  readonly functionNode?: SyntaxNode;
  readonly exported: boolean;
}

export interface DocumentScopeIndex {
  readonly rootNode: SyntaxNode;
  readonly rootScopeKey: string;
  readonly scopeBindings: ReadonlyMap<string, ReadonlyMap<string, LexicalBinding | "ambiguous">>;
  readonly scopeParents: ReadonlyMap<string, string>;
  readonly bindingById: ReadonlyMap<string, LexicalBinding>;
  readonly bindingByNameNodeKey: ReadonlyMap<string, LexicalBinding>;
}

type PathStep =
  | { readonly kind: "prop"; readonly key: string }
  | { readonly kind: "index"; readonly index: number };

interface PatternBindingEntry {
  readonly name: string;
  readonly nameNode: SyntaxNode;
  readonly path?: readonly PathStep[];
}

type ArgAliasTransfer =
  | { readonly kind: "direct" }
  | { readonly kind: "object-props"; readonly keys: ReadonlySet<string> }
  | { readonly kind: "array-indices"; readonly indices: ReadonlySet<number> }
  | { readonly kind: "opaque" };

const FUNCTION_SCOPE_KINDS = new Set([
  "program",
  "function_declaration",
  "generator_function_declaration",
  "function",
  "function_expression",
  "generator_function",
  "arrow_function",
  "method_definition"
]);

const CALLABLE_FN_KINDS = new Set([
  "function_declaration",
  "generator_function_declaration",
  "function",
  "function_expression",
  "generator_function",
  "arrow_function"
]);

const BLOCK_SCOPE_KINDS = new Set([
  "statement_block",
  "for_statement",
  "for_in_statement",
  "catch_clause",
  "switch_body",
  "class_static_block"
]);

const MUTATING_OBJECT_METHODS = new Set([
  "Object.assign",
  "Object.defineProperty",
  "Object.defineProperties",
  "Object.setPrototypeOf",
  "Reflect.set",
  "Reflect.defineProperty",
  "Reflect.deleteProperty",
  "Reflect.setPrototypeOf"
]);

const READONLY_OBJECT_METHODS = new Set([
  "Object.keys",
  "Object.values",
  "Object.entries",
  "Object.getOwnPropertyNames",
  "Object.getOwnPropertySymbols",
  "Object.getOwnPropertyDescriptor",
  "Object.getOwnPropertyDescriptors",
  "Object.getPrototypeOf",
  "Object.hasOwn",
  "Object.is",
  "Object.isFrozen",
  "Object.isSealed",
  "Object.isExtensible",
  "Object.freeze",
  "Object.seal",
  "Object.preventExtensions",
  "Object.fromEntries",
  "Reflect.get",
  "Reflect.has",
  "Reflect.ownKeys",
  "Reflect.getOwnPropertyDescriptor",
  "Reflect.getPrototypeOf",
  "Reflect.isExtensible",
  "Array.isArray"
]);

const READONLY_GLOBAL_CALLS = new Set([
  "JSON.stringify",
  "structuredClone",
  "console.log",
  "console.info",
  "console.debug",
  "console.warn",
  "console.error",
  "console.dir",
  "console.table"
]);

const READONLY_OBJECT_PROTO_METHODS = new Set([
  "hasOwnProperty",
  "toString",
  "valueOf",
  "propertyIsEnumerable",
  "isPrototypeOf"
]);

const MAX_ALIAS_PASSES = 5;
const MAX_CALL_DEPTH = 3;
const MAX_RESOLVE_DEPTH = 4;

const scopeIndexCache = new WeakMap<SyntaxNode, DocumentScopeIndex>();

function nodeKey(node: SyntaxNode): string {
  return `${node.kind}:${node.range.start}:${node.range.end}`;
}

function walkTree(node: SyntaxNode, visitor: (node: SyntaxNode) => void): void {
  visitor(node);
  for (const child of node.namedChildren()) {
    walkTree(child, visitor);
  }
}

function getArrayElementsWithIndices(
  arrayOrPatternNode: SyntaxNode
): Array<{ index: number; node: SyntaxNode }> {
  let index = 0;
  let expectElement = true;
  const result: Array<{ index: number; node: SyntaxNode }> = [];

  for (const ch of arrayOrPatternNode.children()) {
    if (ch.kind === "[" || ch.kind === "]") continue;
    if (ch.kind === ",") {
      if (expectElement) {
        index++;
      }
      expectElement = true;
      continue;
    }
    if (ch.kind === "comment") continue;
    result.push({ index, node: ch });
    index++;
    expectElement = false;
  }

  return result;
}

function extractStaticKeyText(keyNode: SyntaxNode | undefined): string | undefined {
  if (!keyNode) return undefined;
  const unwrapped = unwrapTransparentExpression(keyNode);
  if (
    unwrapped.kind === "property_identifier" ||
    unwrapped.kind === "identifier" ||
    unwrapped.kind === "shorthand_property_identifier"
  ) {
    return unwrapped.text();
  }
  if (unwrapped.kind === "string") {
    return unwrapped.text().slice(1, -1);
  }
  if (unwrapped.kind === "template_string") {
    const hasSub = unwrapped.namedChildren().some((c) => c.kind === "template_substitution");
    if (!hasSub) {
      return unwrapped.text().slice(1, -1);
    }
    return undefined;
  }
  if (unwrapped.kind === "number") {
    return unwrapped.text();
  }
  if (unwrapped.kind === "computed_property_name") {
    const inner = unwrapped.namedChildren()[0];
    return inner ? extractStaticKeyText(inner) : undefined;
  }
  return undefined;
}

function extractPatternPaths(
  patNode: SyntaxNode,
  prefix: readonly PathStep[] = []
): PatternBindingEntry[] {
  if (patNode.kind === "identifier" || patNode.kind === "shorthand_property_identifier_pattern") {
    return [{ name: patNode.text(), nameNode: patNode, path: prefix }];
  }

  if (patNode.kind === "assignment_pattern" || patNode.kind === "object_assignment_pattern") {
    const left = patNode.childForField("left") ?? patNode.namedChildren()[0];
    if (!left) return [];
    return extractPatternPaths(left, prefix);
  }

  if (patNode.kind === "rest_pattern") {
    const arg = patNode.namedChildren()[0];
    if (!arg) return [];
    // Rest creates a binding for lexical shadowing without asserting direct same-ref alias on base object
    return extractPatternPaths(arg, []).map((entry) => ({
      name: entry.name,
      nameNode: entry.nameNode,
      path: undefined
    }));
  }

  if (patNode.kind === "object_pattern") {
    const entries: PatternBindingEntry[] = [];
    for (const child of patNode.namedChildren()) {
      if (child.kind === "shorthand_property_identifier_pattern") {
        const key = child.text();
        entries.push({
          name: key,
          nameNode: child,
          path: [...prefix, { kind: "prop", key }]
        });
      } else if (child.kind === "object_assignment_pattern") {
        const left = child.childForField("left") ?? child.namedChildren()[0];
        if (left && (left.kind === "shorthand_property_identifier_pattern" || left.kind === "identifier")) {
          const key = left.text();
          entries.push({
            name: key,
            nameNode: left,
            path: [...prefix, { kind: "prop", key }]
          });
        }
      } else if (child.kind === "pair_pattern") {
        const keyNode = child.childForField("key") ?? child.namedChildren()[0];
        const valPat = child.childForField("value") ?? child.namedChildren()[1];
        if (valPat) {
          const propKey = extractStaticKeyText(keyNode) ?? "*";
          entries.push(...extractPatternPaths(valPat, [...prefix, { kind: "prop", key: propKey }]));
        }
      } else if (child.kind === "rest_pattern") {
        entries.push(...extractPatternPaths(child, prefix));
      }
    }
    return entries;
  }

  if (patNode.kind === "array_pattern") {
    const entries: PatternBindingEntry[] = [];
    for (const elem of getArrayElementsWithIndices(patNode)) {
      if (elem.node.kind === "rest_pattern") {
        entries.push(...extractPatternPaths(elem.node, prefix));
      } else {
        entries.push(
          ...extractPatternPaths(elem.node, [...prefix, { kind: "index", index: elem.index }])
        );
      }
    }
    return entries;
  }

  if (patNode.kind === "required_parameter" || patNode.kind === "optional_parameter") {
    const pat =
      patNode.childForField("pattern") ??
      patNode.namedChildren().find(
        (c) =>
          c.kind !== "type_annotation" &&
          c.kind !== "accessibility_modifier" &&
          c.kind !== "override_modifier"
      );
    if (!pat) return [];
    return extractPatternPaths(pat, prefix);
  }

  return [];
}

function isRequireInitializer(valNode: SyntaxNode | undefined): boolean {
  if (!valNode) return false;
  const unwrapped = unwrapTransparentExpression(valNode);
  if (unwrapped.kind === "call_expression") {
    const callee = unwrapped.childForField("function") ?? unwrapped.namedChildren()[0];
    return callee?.kind === "identifier" && callee.text() === "require";
  }
  if (unwrapped.kind === "member_expression") {
    const obj = unwrapped.childForField("object") ?? unwrapped.namedChildren()[0];
    return obj ? isRequireInitializer(obj) : false;
  }
  return false;
}

/**
 * Builds a lexical scope and binding index for a parsed TypeScript/JavaScript AST.
 */
export function buildDocumentScopeIndex(rootNode: SyntaxNode): DocumentScopeIndex {
  const cached = scopeIndexCache.get(rootNode);
  if (cached) {
    return cached;
  }

  const rootScopeKey = nodeKey(rootNode);
  const scopeBindings = new Map<string, Map<string, LexicalBinding | "ambiguous">>();
  const scopeParents = new Map<string, string>();
  const bindingById = new Map<string, LexicalBinding>();
  const bindingByNameNodeKey = new Map<string, LexicalBinding>();

  function ensureScope(key: string, parentKey?: string): Map<string, LexicalBinding | "ambiguous"> {
    let map = scopeBindings.get(key);
    if (!map) {
      map = new Map();
      scopeBindings.set(key, map);
    }
    if (parentKey && !scopeParents.has(key)) {
      scopeParents.set(key, parentKey);
    }
    return map;
  }

  function registerBinding(binding: LexicalBinding): void {
    const map = ensureScope(binding.scopeKey);
    const existing = map.get(binding.name);
    if (existing) {
      map.set(binding.name, "ambiguous");
    } else {
      map.set(binding.name, binding);
      bindingById.set(binding.id, binding);
    }
    bindingByNameNodeKey.set(nodeKey(binding.nameNode), binding);
  }

  ensureScope(rootScopeKey);

  function collectNode(
    node: SyntaxNode,
    currentScopeKey: string,
    currentFnScopeKey: string,
    exported: boolean
  ): void {
    if (node.kind === "export_statement") {
      for (const child of node.namedChildren()) {
        collectNode(child, currentScopeKey, currentFnScopeKey, true);
      }
      return;
    }

    if (node.kind === "import_statement") {
      const clauseNode = node.namedChildren().find((c) => c.kind === "import_clause");
      if (clauseNode) {
        for (const ch of clauseNode.namedChildren()) {
          if (ch.kind === "identifier") {
            const name = ch.text();
            registerBinding({
              id: `${nodeKey(ch)}:${name}`,
              name,
              isConst: true,
              isImport: true,
              declarationKind: "import",
              scopeKey: currentScopeKey,
              nameNode: ch,
              exported: false
            });
          } else if (ch.kind === "named_imports") {
            for (const spec of ch.namedChildren()) {
              if (spec.kind !== "import_specifier") continue;
              const nameCh = spec.childForField("name") ?? spec.namedChildren()[0];
              const aliasCh = spec.childForField("alias") ?? spec.namedChildren()[1];
              const targetCh = aliasCh ?? nameCh;
              if (targetCh?.kind === "identifier") {
                const name = targetCh.text();
                registerBinding({
                  id: `${nodeKey(targetCh)}:${name}`,
                  name,
                  isConst: true,
                  isImport: true,
                  declarationKind: "import",
                  scopeKey: currentScopeKey,
                  nameNode: targetCh,
                  exported: false
                });
              }
            }
          } else if (ch.kind === "namespace_import") {
            const idCh = ch.namedChildren().find((c) => c.kind === "identifier");
            if (idCh) {
              const name = idCh.text();
              registerBinding({
                id: `${nodeKey(idCh)}:${name}`,
                name,
                isConst: true,
                isImport: true,
                declarationKind: "import",
                scopeKey: currentScopeKey,
                nameNode: idCh,
                exported: false
              });
            }
          }
        }
      }
      return;
    }

    if (node.kind === "ambient_declaration") {
      for (const child of node.namedChildren()) {
        if (child.kind === "function_signature") {
          const nameNode = child.childForField("name");
          if (nameNode?.kind === "identifier") {
            const name = nameNode.text();
            registerBinding({
              id: `${nodeKey(nameNode)}:${name}`,
              name,
              isConst: true,
              isImport: false,
              declarationKind: "ambient",
              scopeKey: currentScopeKey,
              nameNode,
              exported
            });
          }
        }
      }
      return;
    }

    // TypeScript overload signature (body-less): skip unless ambient
    if (node.kind === "function_signature") {
      return;
    }

    if (node.kind === "lexical_declaration" || node.kind === "variable_declaration") {
      const isVar = node.kind === "variable_declaration";
      const isConst = !isVar && node.text().trimStart().startsWith("const");
      const targetScope = isVar ? currentFnScopeKey : currentScopeKey;
      const declKind = isVar ? "var" : isConst ? "const" : "let";

      for (const child of node.namedChildren()) {
        if (child.kind !== "variable_declarator") continue;
        const nameNode = child.childForField("name") ?? child.namedChildren()[0];
        const valNode = child.childForField("value") ?? child.namedChildren()[1];
        if (!nameNode) continue;

        const requireImport = isRequireInitializer(valNode);
        if (nameNode.kind === "identifier") {
          const name = nameNode.text();
          registerBinding({
            id: `${nodeKey(nameNode)}:${name}`,
            name,
            isConst,
            isImport: requireImport,
            declarationKind: requireImport ? "import" : declKind,
            scopeKey: targetScope,
            nameNode,
            initializerNode: requireImport ? undefined : valNode,
            declaratorNode: child,
            exported
          });
        } else {
          for (const entry of extractPatternPaths(nameNode)) {
            registerBinding({
              id: `${nodeKey(entry.nameNode)}:${entry.name}`,
              name: entry.name,
              isConst,
              isImport: requireImport,
              declarationKind: requireImport ? "import" : declKind,
              scopeKey: targetScope,
              nameNode: entry.nameNode,
              declaratorNode: child,
              exported
            });
          }
        }

        if (valNode) {
          collectNode(valNode, currentScopeKey, currentFnScopeKey, false);
        }
      }
      return;
    }

    if (node.kind === "function_declaration" || node.kind === "generator_function_declaration") {
      const nameNode = node.childForField("name");
      if (nameNode?.kind === "identifier") {
        const name = nameNode.text();
        registerBinding({
          id: `${nodeKey(nameNode)}:${name}`,
          name,
          isConst: true,
          isImport: false,
          declarationKind: "function",
          scopeKey: currentScopeKey,
          nameNode,
          functionNode: node,
          exported
        });
      }

      const fnScopeKey = nodeKey(node);
      ensureScope(fnScopeKey, currentScopeKey);
      const paramsNode = node.childForField("parameters");
      if (paramsNode) {
        for (const p of paramsNode.namedChildren()) {
          for (const entry of extractPatternPaths(p)) {
            registerBinding({
              id: `${nodeKey(entry.nameNode)}:${entry.name}`,
              name: entry.name,
              isConst: false,
              isImport: false,
              declarationKind: "param",
              scopeKey: fnScopeKey,
              nameNode: entry.nameNode,
              exported: false
            });
          }
        }
      }

      const bodyNode = node.childForField("body");
      if (bodyNode) {
        collectNode(bodyNode, fnScopeKey, fnScopeKey, false);
      }
      return;
    }

    if (
      node.kind === "function" ||
      node.kind === "function_expression" ||
      node.kind === "generator_function" ||
      node.kind === "arrow_function" ||
      node.kind === "method_definition"
    ) {
      const fnScopeKey = nodeKey(node);
      ensureScope(fnScopeKey, currentScopeKey);

      if (
        node.kind === "function" ||
        node.kind === "function_expression" ||
        node.kind === "generator_function"
      ) {
        const selfName = node.childForField("name");
        if (selfName?.kind === "identifier") {
          const name = selfName.text();
          registerBinding({
            id: `${nodeKey(selfName)}:${name}`,
            name,
            isConst: true,
            isImport: false,
            declarationKind: "function",
            scopeKey: fnScopeKey,
            nameNode: selfName,
            functionNode: node,
            exported: false
          });
        }
      }

      const singleParam = node.childForField("parameter");
      if (singleParam) {
        for (const entry of extractPatternPaths(singleParam)) {
          registerBinding({
            id: `${nodeKey(entry.nameNode)}:${entry.name}`,
            name: entry.name,
            isConst: false,
            isImport: false,
            declarationKind: "param",
            scopeKey: fnScopeKey,
            nameNode: entry.nameNode,
            exported: false
          });
        }
      }

      const paramsNode = node.childForField("parameters");
      if (paramsNode) {
        for (const p of paramsNode.namedChildren()) {
          for (const entry of extractPatternPaths(p)) {
            registerBinding({
              id: `${nodeKey(entry.nameNode)}:${entry.name}`,
              name: entry.name,
              isConst: false,
              isImport: false,
              declarationKind: "param",
              scopeKey: fnScopeKey,
              nameNode: entry.nameNode,
              exported: false
            });
          }
        }
      }

      const bodyNode = node.childForField("body");
      if (bodyNode) {
        collectNode(bodyNode, fnScopeKey, fnScopeKey, false);
      }
      return;
    }

    if (node.kind === "class_declaration") {
      const nameNode = node.childForField("name");
      if (nameNode?.kind === "identifier") {
        const name = nameNode.text();
        registerBinding({
          id: `${nodeKey(nameNode)}:${name}`,
          name,
          isConst: true,
          isImport: false,
          declarationKind: "other",
          scopeKey: currentScopeKey,
          nameNode,
          exported
        });
      }
    }

    if (node.kind === "catch_clause") {
      const catchScopeKey = nodeKey(node);
      ensureScope(catchScopeKey, currentScopeKey);
      const paramNode = node.childForField("parameter");
      if (paramNode) {
        for (const entry of extractPatternPaths(paramNode)) {
          registerBinding({
            id: `${nodeKey(entry.nameNode)}:${entry.name}`,
            name: entry.name,
            isConst: false,
            isImport: false,
            declarationKind: "catch",
            scopeKey: catchScopeKey,
            nameNode: entry.nameNode,
            exported: false
          });
        }
      }
      const bodyNode = node.childForField("body");
      if (bodyNode) {
        collectNode(bodyNode, catchScopeKey, currentFnScopeKey, false);
      }
      return;
    }

    if (node.kind === "for_in_statement") {
      const forScopeKey = nodeKey(node);
      ensureScope(forScopeKey, currentScopeKey);
      const isVar = /\bvar\b/.test(node.children().map((c) => c.text()).slice(0, 3).join(" "));
      const leftNode = node.childForField("left");
      if (leftNode) {
        for (const entry of extractPatternPaths(leftNode)) {
          registerBinding({
            id: `${nodeKey(entry.nameNode)}:${entry.name}`,
            name: entry.name,
            isConst: !isVar,
            isImport: false,
            declarationKind: isVar ? "var" : "let",
            scopeKey: isVar ? currentFnScopeKey : forScopeKey,
            nameNode: entry.nameNode,
            exported: false
          });
        }
      }
      const rightNode = node.childForField("right");
      if (rightNode) collectNode(rightNode, forScopeKey, currentFnScopeKey, false);
      const bodyNode = node.childForField("body");
      if (bodyNode) collectNode(bodyNode, forScopeKey, currentFnScopeKey, false);
      return;
    }

    if (BLOCK_SCOPE_KINDS.has(node.kind)) {
      const blockScopeKey = nodeKey(node);
      ensureScope(blockScopeKey, currentScopeKey);
      for (const child of node.namedChildren()) {
        collectNode(child, blockScopeKey, currentFnScopeKey, false);
      }
      return;
    }

    for (const child of node.namedChildren()) {
      collectNode(child, currentScopeKey, currentFnScopeKey, false);
    }
  }

  for (const child of rootNode.namedChildren()) {
    collectNode(child, rootScopeKey, rootScopeKey, false);
  }

  const index: DocumentScopeIndex = {
    rootNode,
    rootScopeKey,
    scopeBindings,
    scopeParents,
    bindingById,
    bindingByNameNodeKey
  };
  scopeIndexCache.set(rootNode, index);
  return index;
}

function findEnclosingScopeKey(node: SyntaxNode, scopeIndex: DocumentScopeIndex): string {
  let curr: SyntaxNode | undefined = node;
  while (curr) {
    const key = nodeKey(curr);
    if (scopeIndex.scopeBindings.has(key)) {
      return key;
    }
    curr = curr.parent();
  }
  return scopeIndex.rootScopeKey;
}

function resolveIdentifierBinding(
  identNode: SyntaxNode,
  scopeIndex: DocumentScopeIndex
): LexicalBinding | "ambiguous" | undefined {
  const byNameDecl = scopeIndex.bindingByNameNodeKey.get(nodeKey(identNode));
  if (byNameDecl) {
    return byNameDecl;
  }

  const name = identNode.text();
  let scopeKey: string | undefined = findEnclosingScopeKey(identNode, scopeIndex);
  while (scopeKey) {
    const found = scopeIndex.scopeBindings.get(scopeKey)?.get(name);
    if (found) {
      return found;
    }
    scopeKey = scopeIndex.scopeParents.get(scopeKey);
  }
  return undefined;
}

export function resolveSpreadBindingInScope(
  identName: string,
  spreadIdentNode: SyntaxNode | undefined,
  scopeIndex: DocumentScopeIndex
): { binding?: LexicalBinding; ambiguous: boolean } {
  if (spreadIdentNode) {
    const resolved = resolveIdentifierBinding(spreadIdentNode, scopeIndex);
    if (resolved === "ambiguous") {
      return { ambiguous: true };
    }
    return { binding: resolved, ambiguous: false };
  }

  // Fallback when AST reference node wasn't supplied: only safe if unambiguous across file
  const matches: LexicalBinding[] = [];
  for (const map of scopeIndex.scopeBindings.values()) {
    const entry = map.get(identName);
    if (entry === "ambiguous") {
      return { ambiguous: true };
    }
    if (entry) {
      matches.push(entry);
    }
  }
  if (matches.length > 1) {
    return { ambiguous: true };
  }
  return { binding: matches[0], ambiguous: false };
}

function extractCalleeDescriptor(
  calleeNode: SyntaxNode,
  scopeIndex: DocumentScopeIndex
):
  | { readonly kind: "mutating-first-arg" }
  | { readonly kind: "readonly-all-args" }
  | { readonly kind: "dynamic-object-reflect" }
  | { readonly kind: "axios-create" }
  | { readonly kind: "other"; readonly unwrapped: SyntaxNode } {
  const unwrapped = unwrapTransparentExpression(calleeNode);

  if (unwrapped.kind === "member_expression" || unwrapped.kind === "subscript_expression") {
    const rawObj = unwrapped.childForField("object") ?? unwrapped.namedChildren()[0];
    if (rawObj) {
      const objUnwrapped = unwrapTransparentExpression(rawObj);
      let baseName: string | undefined;
      if (objUnwrapped.kind === "identifier") {
        baseName = objUnwrapped.text();
      } else if (objUnwrapped.kind === "member_expression") {
        const gObj = objUnwrapped.childForField("object") ?? objUnwrapped.namedChildren()[0];
        const gProp = objUnwrapped.childForField("property") ?? objUnwrapped.namedChildren()[1];
        if (
          (gObj?.text() === "window" || gObj?.text() === "globalThis") &&
          (gProp?.text() === "Object" || gProp?.text() === "Reflect" || gProp?.text() === "JSON")
        ) {
          baseName = gProp.text();
        }
      }

      if (baseName) {
        let propName: string | undefined;
        if (unwrapped.kind === "member_expression") {
          const propNode = unwrapped.childForField("property") ?? unwrapped.namedChildren()[1];
          propName = propNode?.text();
        } else {
          const idxNode = unwrapped.childForField("index") ?? unwrapped.namedChildren()[1];
          propName = extractStaticKeyText(idxNode);
          if (!propName && idxNode) {
            const idxUnwrapped = unwrapTransparentExpression(idxNode);
            if (idxUnwrapped.kind === "identifier") {
              const idxBinding = resolveIdentifierBinding(idxUnwrapped, scopeIndex);
              if (
                idxBinding &&
                idxBinding !== "ambiguous" &&
                idxBinding.isConst &&
                idxBinding.initializerNode
              ) {
                propName = extractStaticKeyText(idxBinding.initializerNode);
              }
            }
          }
        }

        if (baseName === "axios" && propName === "create") {
          return { kind: "axios-create" };
        }

        if (propName) {
          const fq = `${baseName}.${propName}`;
          if (MUTATING_OBJECT_METHODS.has(fq)) {
            return { kind: "mutating-first-arg" };
          }
          if (READONLY_OBJECT_METHODS.has(fq) || READONLY_GLOBAL_CALLS.has(fq)) {
            return { kind: "readonly-all-args" };
          }
        } else if (baseName === "Object" || baseName === "Reflect") {
          return { kind: "dynamic-object-reflect" };
        }
      }
    }
  }

  if (unwrapped.kind === "identifier") {
    const name = unwrapped.text();
    if (name === "structuredClone") {
      return { kind: "readonly-all-args" };
    }
    const b = resolveIdentifierBinding(unwrapped, scopeIndex);
    if (b && b !== "ambiguous" && b.isConst && b.initializerNode) {
      // Handle `const assign = Object.assign` / `const assign = Object["assign"]`
      const initUnwrapped = unwrapTransparentExpression(b.initializerNode);
      if (initUnwrapped.kind === "member_expression" || initUnwrapped.kind === "subscript_expression") {
        return extractCalleeDescriptor(initUnwrapped, scopeIndex);
      }
    }
    if (b && b !== "ambiguous" && b.isConst && b.declaratorNode) {
      // Handle `const { assign } = Object`
      const namePat = b.declaratorNode.childForField("name") ?? b.declaratorNode.namedChildren()[0];
      const valExpr = b.declaratorNode.childForField("value") ?? b.declaratorNode.namedChildren()[1];
      if (namePat?.kind === "object_pattern" && valExpr) {
        const valUnwrapped = unwrapTransparentExpression(valExpr);
        if (
          valUnwrapped.kind === "identifier" &&
          (valUnwrapped.text() === "Object" || valUnwrapped.text() === "Reflect")
        ) {
          const entry = extractPatternPaths(namePat).find((e) => e.name === name);
          const firstStep = entry?.path?.[0];
          if (firstStep?.kind === "prop") {
            const fq = `${valUnwrapped.text()}.${firstStep.key}`;
            if (MUTATING_OBJECT_METHODS.has(fq)) return { kind: "mutating-first-arg" };
            if (READONLY_OBJECT_METHODS.has(fq)) return { kind: "readonly-all-args" };
          }
        }
      }
    }
  }

  return { kind: "other", unwrapped };
}

function addContainerKey(
  containerKeys: Map<string, Set<string>>,
  bindingId: string,
  key: string
): boolean {
  let set = containerKeys.get(bindingId);
  if (!set) {
    set = new Set<string>();
    containerKeys.set(bindingId, set);
  }
  if (set.has(key)) {
    return false;
  }
  set.add(key);
  return true;
}

function resolveExprToTrackedAlias(
  exprNode: SyntaxNode,
  scopeIndex: DocumentScopeIndex,
  aliasBindings: ReadonlySet<string>,
  containerKeys: ReadonlyMap<string, ReadonlySet<string>>,
  depth = 0
): boolean {
  if (depth > MAX_RESOLVE_DEPTH) {
    return false;
  }

  const expr = unwrapTransparentExpression(exprNode);
  if (expr.kind === "identifier" || expr.kind === "shorthand_property_identifier") {
    const b = resolveIdentifierBinding(expr, scopeIndex);
    return Boolean(b && b !== "ambiguous" && aliasBindings.has(b.id));
  }

  if (expr.kind === "ternary_expression") {
    const conseq = expr.childForField("consequence") ?? expr.namedChildren()[1];
    const alt = expr.childForField("alternative") ?? expr.namedChildren()[2];
    return Boolean(
      (conseq &&
        resolveExprToTrackedAlias(conseq, scopeIndex, aliasBindings, containerKeys, depth + 1)) ||
        (alt && resolveExprToTrackedAlias(alt, scopeIndex, aliasBindings, containerKeys, depth + 1))
    );
  }

  if (expr.kind === "binary_expression") {
    const op = expr.children().find((c) => !c.kind.includes("expression") && c.text().length <= 3)?.text();
    if (op === "||" || op === "??" || op === "&&") {
      const left = expr.childForField("left") ?? expr.namedChildren()[0];
      const right = expr.childForField("right") ?? expr.namedChildren()[1];
      return Boolean(
        (left &&
          resolveExprToTrackedAlias(left, scopeIndex, aliasBindings, containerKeys, depth + 1)) ||
          (right &&
            resolveExprToTrackedAlias(right, scopeIndex, aliasBindings, containerKeys, depth + 1))
      );
    }
  }

  if (expr.kind === "member_expression" || expr.kind === "subscript_expression") {
    const obj = expr.childForField("object") ?? expr.namedChildren()[0];
    if (!obj) return false;
    const objUnwrapped = unwrapTransparentExpression(obj);
    if (objUnwrapped.kind !== "identifier") return false;
    const objBinding = resolveIdentifierBinding(objUnwrapped, scopeIndex);
    if (!objBinding || objBinding === "ambiguous") return false;
    const keys = containerKeys.get(objBinding.id);
    if (!keys) return false;

    const propKey =
      expr.kind === "member_expression"
        ? (expr.childForField("property") ?? expr.namedChildren()[1])?.text()
        : extractStaticKeyText(expr.childForField("index") ?? expr.namedChildren()[1]);
    if (!propKey) {
      return keys.size > 0;
    }
    return keys.has(propKey) || keys.has("*");
  }

  return false;
}

function resolveExprAtPath(
  exprNode: SyntaxNode,
  path: readonly PathStep[],
  stepIdx: number,
  scopeIndex: DocumentScopeIndex,
  aliasBindings: ReadonlySet<string>,
  containerKeys: ReadonlyMap<string, ReadonlySet<string>>,
  depth = 0
): boolean {
  if (depth > MAX_RESOLVE_DEPTH) {
    return false;
  }

  if (stepIdx >= path.length) {
    return resolveExprToTrackedAlias(exprNode, scopeIndex, aliasBindings, containerKeys, depth);
  }

  const step = path[stepIdx];
  const expr = unwrapTransparentExpression(exprNode);

  if (expr.kind === "object" && step.kind === "prop") {
    for (const child of expr.namedChildren()) {
      if (child.kind === "shorthand_property_identifier") {
        if (step.key === "*" || child.text() === step.key) {
          if (
            resolveExprAtPath(
              child,
              path,
              stepIdx + 1,
              scopeIndex,
              aliasBindings,
              containerKeys,
              depth + 1
            )
          ) {
            return true;
          }
        }
      } else if (child.kind === "pair") {
        const keyNode = child.childForField("key") ?? child.namedChildren()[0];
        const valNode = child.childForField("value") ?? child.namedChildren()[1];
        const k = extractStaticKeyText(keyNode) ?? "*";
        if (valNode && (step.key === "*" || k === "*" || k === step.key)) {
          if (
            resolveExprAtPath(
              valNode,
              path,
              stepIdx + 1,
              scopeIndex,
              aliasBindings,
              containerKeys,
              depth + 1
            )
          ) {
            return true;
          }
        }
      } else if (child.kind === "spread_element") {
        const target = child.namedChildren()[0];
        if (
          target &&
          resolveExprAtPath(target, path, stepIdx, scopeIndex, aliasBindings, containerKeys, depth + 1)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  if (expr.kind === "array" && step.kind === "index") {
    const elems = getArrayElementsWithIndices(expr);
    let sawEarlierSpread = false;
    for (const elem of elems) {
      if (elem.node.kind === "spread_element" && elem.index <= step.index) {
        sawEarlierSpread = true;
      }
      if (elem.index === step.index || (sawEarlierSpread && elem.node.kind !== "spread_element")) {
        if (
          resolveExprAtPath(
            elem.node,
            path,
            stepIdx + 1,
            scopeIndex,
            aliasBindings,
            containerKeys,
            depth + 1
          )
        ) {
          return true;
        }
      }
    }
    return false;
  }

  if (expr.kind === "identifier" || expr.kind === "shorthand_property_identifier") {
    const b = resolveIdentifierBinding(expr, scopeIndex);
    if (!b || b === "ambiguous") return false;
    if (stepIdx + 1 === path.length) {
      const keys = containerKeys.get(b.id);
      if (keys) {
        const wanted = step.kind === "prop" ? step.key : String(step.index);
        if (wanted === "*" ? keys.size > 0 : keys.has(wanted) || keys.has("*")) {
          return true;
        }
      }
    }
    if (b.isConst && b.initializerNode) {
      return resolveExprAtPath(
        b.initializerNode,
        path,
        stepIdx,
        scopeIndex,
        aliasBindings,
        containerKeys,
        depth + 1
      );
    }
  }

  if (expr.kind === "ternary_expression") {
    const conseq = expr.childForField("consequence") ?? expr.namedChildren()[1];
    const alt = expr.childForField("alternative") ?? expr.namedChildren()[2];
    return Boolean(
      (conseq &&
        resolveExprAtPath(conseq, path, stepIdx, scopeIndex, aliasBindings, containerKeys, depth + 1)) ||
        (alt &&
          resolveExprAtPath(alt, path, stepIdx, scopeIndex, aliasBindings, containerKeys, depth + 1))
    );
  }

  return false;
}

function classifyArgumentAliasTransfer(
  argNode: SyntaxNode,
  scopeIndex: DocumentScopeIndex,
  aliasBindings: ReadonlySet<string>,
  containerKeys: ReadonlyMap<string, ReadonlySet<string>>
): ArgAliasTransfer | undefined {
  if (argNode.kind === "spread_element") {
    const inner = argNode.namedChildren()[0];
    if (!inner) return undefined;
    const unwrapped = unwrapTransparentExpression(inner);
    if (unwrapped.kind === "identifier") {
      const b = resolveIdentifierBinding(unwrapped, scopeIndex);
      if (b && b !== "ambiguous" && (aliasBindings.has(b.id) || containerKeys.has(b.id))) {
        return { kind: "opaque" };
      }
    }
    return undefined;
  }

  if (resolveExprToTrackedAlias(argNode, scopeIndex, aliasBindings, containerKeys)) {
    return { kind: "direct" };
  }

  const unwrapped = unwrapTransparentExpression(argNode);
  if (unwrapped.kind === "identifier") {
    const b = resolveIdentifierBinding(unwrapped, scopeIndex);
    if (b && b !== "ambiguous") {
      const cKeys = containerKeys.get(b.id);
      if (cKeys && cKeys.size > 0) {
        return { kind: "object-props", keys: cKeys };
      }
    }
  }

  if (unwrapped.kind === "object") {
    const keys = new Set<string>();
    for (const child of unwrapped.namedChildren()) {
      if (child.kind === "shorthand_property_identifier") {
        if (resolveExprToTrackedAlias(child, scopeIndex, aliasBindings, containerKeys)) {
          keys.add(child.text());
        }
      } else if (child.kind === "pair") {
        const keyNode = child.childForField("key") ?? child.namedChildren()[0];
        const valNode = child.childForField("value") ?? child.namedChildren()[1];
        if (valNode && resolveExprToTrackedAlias(valNode, scopeIndex, aliasBindings, containerKeys)) {
          keys.add(extractStaticKeyText(keyNode) ?? "*");
        }
      }
    }
    if (keys.size > 0) {
      return { kind: "object-props", keys };
    }
  }

  if (unwrapped.kind === "array") {
    const indices = new Set<number>();
    for (const elem of getArrayElementsWithIndices(unwrapped)) {
      if (resolveExprToTrackedAlias(elem.node, scopeIndex, aliasBindings, containerKeys)) {
        indices.add(elem.index);
      }
    }
    if (indices.size > 0) {
      return { kind: "array-indices", indices };
    }
  }

  return undefined;
}

function hasArgumentsKeywordInBody(fnNode: SyntaxNode): boolean {
  let found = false;
  function scan(n: SyntaxNode, isRootFn: boolean): void {
    if (found) return;
    if (!isRootFn && CALLABLE_FN_KINDS.has(n.kind) && n.kind !== "arrow_function") {
      return;
    }
    if (n.kind === "identifier" && n.text() === "arguments") {
      found = true;
      return;
    }
    for (const c of n.namedChildren()) {
      scan(c, false);
    }
  }
  scan(fnNode, true);
  return found;
}

function findExportedFunctionNodeInDoc(
  rootNode: SyntaxNode,
  symbolName: string
): SyntaxNode | undefined {
  const idx = buildDocumentScopeIndex(rootNode);
  const rootBindings = idx.scopeBindings.get(idx.rootScopeKey);
  const binding = rootBindings?.get(symbolName);
  if (binding && binding !== "ambiguous") {
    if (binding.functionNode) return binding.functionNode;
    if (binding.isConst && binding.initializerNode) {
      const init = unwrapTransparentExpression(binding.initializerNode);
      if (CALLABLE_FN_KINDS.has(init.kind)) return init;
    }
  }
  return undefined;
}

function resolveCalleeFunction(
  callee: SyntaxNode,
  scopeIndex: DocumentScopeIndex,
  documentUri: DocumentUri,
  resolver: LocalReferenceResolver | undefined
):
  | {
      readonly status: "resolved";
      readonly fnNode: SyntaxNode;
      readonly targetRoot: SyntaxNode;
      readonly targetScopeIndex: DocumentScopeIndex;
      readonly targetUri: DocumentUri;
    }
  | { readonly status: "unresolved" } {
  const unwrapped = unwrapTransparentExpression(callee);

  if (CALLABLE_FN_KINDS.has(unwrapped.kind)) {
    return {
      status: "resolved",
      fnNode: unwrapped,
      targetRoot: scopeIndex.rootNode,
      targetScopeIndex: scopeIndex,
      targetUri: documentUri
    };
  }

  if (unwrapped.kind === "identifier") {
    const binding = resolveIdentifierBinding(unwrapped, scopeIndex);
    if (!binding || binding === "ambiguous") {
      return { status: "unresolved" };
    }

    if (binding.declarationKind === "function" && binding.functionNode) {
      return {
        status: "resolved",
        fnNode: binding.functionNode,
        targetRoot: scopeIndex.rootNode,
        targetScopeIndex: scopeIndex,
        targetUri: documentUri
      };
    }

    if (binding.isConst && binding.initializerNode) {
      const init = unwrapTransparentExpression(binding.initializerNode);
      if (CALLABLE_FN_KINDS.has(init.kind)) {
        return {
          status: "resolved",
          fnNode: init,
          targetRoot: scopeIndex.rootNode,
          targetScopeIndex: scopeIndex,
          targetUri: documentUri
        };
      }
    }

    if (binding.isImport && resolver?.index) {
      const imported = resolveImportedTargetDeclaration(
        binding.name,
        documentUri,
        resolver.index
      );
      if (imported) {
        const targetParsed = resolver.index.getParsedDocument(imported.documentUri);
        if (targetParsed) {
          const targetScopeIndex = buildDocumentScopeIndex(targetParsed.root);
          if (imported.variableDecl?.initializerNode) {
            const init = unwrapTransparentExpression(imported.variableDecl.initializerNode);
            if (CALLABLE_FN_KINDS.has(init.kind)) {
              return {
                status: "resolved",
                fnNode: init,
                targetRoot: targetParsed.root,
                targetScopeIndex,
                targetUri: imported.documentUri
              };
            }
          }
          if (imported.inlineExprNode) {
            const init = unwrapTransparentExpression(imported.inlineExprNode);
            if (CALLABLE_FN_KINDS.has(init.kind)) {
              return {
                status: "resolved",
                fnNode: init,
                targetRoot: targetParsed.root,
                targetScopeIndex,
                targetUri: imported.documentUri
              };
            }
          }
        }
      }

      // Check exported `function name(...)` declarations via verified module specifier match
      const imports = resolver.index.getDeclarationsByKind("import", documentUri);
      const impDecl = imports.find((d) => d.kind === "import" && d.name === binding.name);
      if (impDecl && impDecl.kind === "import") {
        for (const candUri of resolver.index.getDocumentUris()) {
          if (candUri === documentUri) continue;
          if (!matchesModuleSpecifier(documentUri, impDecl.moduleSpecifier, candUri)) {
            continue;
          }
          const exportedFnName =
            impDecl.importKind === "default"
              ? (
                  resolver.index
                    .getDeclarationsByKind("export", candUri)
                    .find((e) => e.kind === "export" && e.isDefault) as
                    | { targetSymbolName?: string }
                    | undefined
                )?.targetSymbolName
              : impDecl.importedName;
          if (!exportedFnName) continue;
          const targetParsed = resolver.index.getParsedDocument(candUri);
          if (targetParsed) {
            const fnNode = findExportedFunctionNodeInDoc(targetParsed.root, exportedFnName);
            if (fnNode) {
              return {
                status: "resolved",
                fnNode,
                targetRoot: targetParsed.root,
                targetScopeIndex: buildDocumentScopeIndex(targetParsed.root),
                targetUri: candUri
              };
            }
          }
        }
      }
    }
  }

  return { status: "unresolved" };
}

function collectSeedBindingsAndMutationsInScope(
  scanRoot: SyntaxNode,
  scopeIndex: DocumentScopeIndex,
  documentUri: DocumentUri,
  seedAliasIds: ReadonlySet<string>,
  seedContainerKeys: ReadonlyMap<string, ReadonlySet<string>>,
  resolver: LocalReferenceResolver | undefined,
  callDepth: number,
  visitedFns: ReadonlySet<string>
): boolean {
  const aliasBindings = new Set<string>(seedAliasIds);
  const containerKeys = new Map<string, Set<string>>();
  for (const [k, v] of seedContainerKeys.entries()) {
    containerKeys.set(k, new Set(v));
  }

  if (aliasBindings.size === 0 && containerKeys.size === 0) {
    return false;
  }

  // Bounded fixed-point expansion of local aliases (identifiers, assignments, destructuring, containers)
  for (let pass = 0; pass < MAX_ALIAS_PASSES; pass++) {
    let changed = false;

    walkTree(scanRoot, (n) => {
      if (n.kind === "variable_declarator") {
        const nameNode = n.childForField("name") ?? n.namedChildren()[0];
        const valNode = n.childForField("value") ?? n.namedChildren()[1];
        if (!nameNode || !valNode) return;

        if (nameNode.kind === "identifier") {
          const lhsBinding = resolveIdentifierBinding(nameNode, scopeIndex);
          if (!lhsBinding || lhsBinding === "ambiguous") return;

          if (resolveExprToTrackedAlias(valNode, scopeIndex, aliasBindings, containerKeys)) {
            if (!aliasBindings.has(lhsBinding.id)) {
              aliasBindings.add(lhsBinding.id);
              changed = true;
            }
            return;
          }

          const valUnwrapped = unwrapTransparentExpression(valNode);
          if (valUnwrapped.kind === "object") {
            for (const ch of valUnwrapped.namedChildren()) {
              if (ch.kind === "shorthand_property_identifier") {
                if (resolveExprToTrackedAlias(ch, scopeIndex, aliasBindings, containerKeys)) {
                  if (addContainerKey(containerKeys, lhsBinding.id, ch.text())) {
                    changed = true;
                  }
                }
              } else if (ch.kind === "pair") {
                const kNode = ch.childForField("key") ?? ch.namedChildren()[0];
                const vNode = ch.childForField("value") ?? ch.namedChildren()[1];
                if (vNode && resolveExprToTrackedAlias(vNode, scopeIndex, aliasBindings, containerKeys)) {
                  const k = extractStaticKeyText(kNode) ?? "*";
                  if (addContainerKey(containerKeys, lhsBinding.id, k)) {
                    changed = true;
                  }
                }
              }
            }
          } else if (valUnwrapped.kind === "array") {
            for (const elem of getArrayElementsWithIndices(valUnwrapped)) {
              if (
                resolveExprToTrackedAlias(elem.node, scopeIndex, aliasBindings, containerKeys)
              ) {
                if (addContainerKey(containerKeys, lhsBinding.id, String(elem.index))) {
                  changed = true;
                }
              }
            }
          }
          return;
        }

        // Destructuring variable declaration (`const { config: alias } = { config }`, `const [alias] = [config]`, etc.)
        for (const entry of extractPatternPaths(nameNode)) {
          if (!entry.path || entry.path.length === 0) continue;
          const lhsBinding = resolveIdentifierBinding(entry.nameNode, scopeIndex);
          if (!lhsBinding || lhsBinding === "ambiguous") continue;
          if (resolveExprAtPath(valNode, entry.path, 0, scopeIndex, aliasBindings, containerKeys)) {
            if (!aliasBindings.has(lhsBinding.id)) {
              aliasBindings.add(lhsBinding.id);
              changed = true;
            }
          }
        }
      } else if (n.kind === "assignment_expression") {
        const leftNode = n.childForField("left") ?? n.namedChildren()[0];
        const rightNode = n.childForField("right") ?? n.namedChildren()[1];
        if (!leftNode || !rightNode) return;

        if (leftNode.kind === "identifier") {
          const lhsBinding = resolveIdentifierBinding(leftNode, scopeIndex);
          if (!lhsBinding || lhsBinding === "ambiguous") return;
          if (resolveExprToTrackedAlias(rightNode, scopeIndex, aliasBindings, containerKeys)) {
            if (!aliasBindings.has(lhsBinding.id)) {
              aliasBindings.add(lhsBinding.id);
              changed = true;
            }
          }
        } else if (leftNode.kind === "object_pattern" || leftNode.kind === "array_pattern") {
          for (const entry of extractPatternPaths(leftNode)) {
            if (!entry.path || entry.path.length === 0) continue;
            const lhsBinding = resolveIdentifierBinding(entry.nameNode, scopeIndex);
            if (!lhsBinding || lhsBinding === "ambiguous") continue;
            if (
              resolveExprAtPath(rightNode, entry.path, 0, scopeIndex, aliasBindings, containerKeys)
            ) {
              if (!aliasBindings.has(lhsBinding.id)) {
                aliasBindings.add(lhsBinding.id);
                changed = true;
              }
            }
          }
        } else if (leftNode.kind === "member_expression" || leftNode.kind === "subscript_expression") {
          if (resolveExprToTrackedAlias(rightNode, scopeIndex, aliasBindings, containerKeys)) {
            const obj = leftNode.childForField("object") ?? leftNode.namedChildren()[0];
            const objUnwrapped = obj ? unwrapTransparentExpression(obj) : undefined;
            if (objUnwrapped?.kind === "identifier") {
              const objBinding = resolveIdentifierBinding(objUnwrapped, scopeIndex);
              if (objBinding && objBinding !== "ambiguous") {
                const k =
                  leftNode.kind === "member_expression"
                    ? (leftNode.childForField("property") ?? leftNode.namedChildren()[1])?.text() ?? "*"
                    : extractStaticKeyText(leftNode.childForField("index") ?? leftNode.namedChildren()[1]) ??
                      "*";
                if (addContainerKey(containerKeys, objBinding.id, k)) {
                  changed = true;
                }
              }
            }
          }
        }
      }
    });

    if (!changed) {
      break;
    }
  }

  let mutated = false;
  walkTree(scanRoot, (n) => {
    if (mutated) return;

    if (n.kind === "assignment_expression" || n.kind === "augmented_assignment_expression") {
      const left = n.childForField("left") ?? n.namedChildren()[0];
      if (!left) return;
      const leftUnwrapped = unwrapTransparentExpression(left);
      if (leftUnwrapped.kind === "member_expression" || leftUnwrapped.kind === "subscript_expression") {
        const targetObj = leftUnwrapped.childForField("object") ?? leftUnwrapped.namedChildren()[0];
        if (targetObj && resolveExprToTrackedAlias(targetObj, scopeIndex, aliasBindings, containerKeys)) {
          mutated = true;
        }
      }
      return;
    }

    if (n.kind === "update_expression") {
      const arg = n.childForField("argument") ?? n.namedChildren()[0];
      const argUnwrapped = arg ? unwrapTransparentExpression(arg) : undefined;
      if (
        argUnwrapped &&
        (argUnwrapped.kind === "member_expression" || argUnwrapped.kind === "subscript_expression")
      ) {
        const targetObj = argUnwrapped.childForField("object") ?? argUnwrapped.namedChildren()[0];
        if (targetObj && resolveExprToTrackedAlias(targetObj, scopeIndex, aliasBindings, containerKeys)) {
          mutated = true;
        }
      }
      return;
    }

    if (n.kind === "unary_expression" && n.text().trimStart().startsWith("delete")) {
      const arg = n.childForField("argument") ?? n.namedChildren()[0];
      const argUnwrapped = arg ? unwrapTransparentExpression(arg) : undefined;
      if (
        argUnwrapped &&
        (argUnwrapped.kind === "member_expression" || argUnwrapped.kind === "subscript_expression")
      ) {
        const targetObj = argUnwrapped.childForField("object") ?? argUnwrapped.namedChildren()[0];
        if (targetObj && resolveExprToTrackedAlias(targetObj, scopeIndex, aliasBindings, containerKeys)) {
          mutated = true;
        }
      }
      return;
    }

    if (n.kind === "call_expression" || n.kind === "new_expression") {
      const callee =
        n.childForField("function") ??
        n.childForField("constructor") ??
        n.namedChildren()[0];
      const args = n.childForField("arguments")?.namedChildren() ?? [];
      if (!callee) return;

      const descriptor = extractCalleeDescriptor(callee, scopeIndex);
      if (descriptor.kind === "axios-create" || descriptor.kind === "readonly-all-args") {
        return;
      }

      if (descriptor.kind === "mutating-first-arg" || descriptor.kind === "dynamic-object-reflect") {
        const firstArg = args[0];
        if (!firstArg) return;
        if (firstArg.kind === "spread_element") {
          const inner = firstArg.namedChildren()[0];
          const innerUnwrapped = inner ? unwrapTransparentExpression(inner) : undefined;
          if (!innerUnwrapped) return;
          if (innerUnwrapped.kind === "array") {
            const elems = getArrayElementsWithIndices(innerUnwrapped);
            if (
              elems[0] &&
              classifyArgumentAliasTransfer(elems[0].node, scopeIndex, aliasBindings, containerKeys)
            ) {
              mutated = true;
            }
          } else if (
            resolveExprToTrackedAlias(innerUnwrapped, scopeIndex, aliasBindings, containerKeys) ||
            classifyArgumentAliasTransfer(firstArg, scopeIndex, aliasBindings, containerKeys)
          ) {
            mutated = true;
          }
          return;
        }

        if (resolveExprToTrackedAlias(firstArg, scopeIndex, aliasBindings, containerKeys)) {
          mutated = true;
        }
        return;
      }

      // Check method call directly on alias (e.g., `alias.toString()` vs unknown mutator method on alias)
      if (
        n.kind === "call_expression" &&
        (descriptor.unwrapped.kind === "member_expression" ||
          descriptor.unwrapped.kind === "subscript_expression")
      ) {
        const recvObj =
          descriptor.unwrapped.childForField("object") ?? descriptor.unwrapped.namedChildren()[0];
        if (recvObj && resolveExprToTrackedAlias(recvObj, scopeIndex, aliasBindings, containerKeys)) {
          const methodName =
            descriptor.unwrapped.kind === "member_expression"
              ? (descriptor.unwrapped.childForField("property") ?? descriptor.unwrapped.namedChildren()[1])?.text()
              : extractStaticKeyText(
                  descriptor.unwrapped.childForField("index") ?? descriptor.unwrapped.namedChildren()[1]
                );
          if (!methodName || !READONLY_OBJECT_PROTO_METHODS.has(methodName)) {
            mutated = true;
            return;
          }
        }
      }

      // Inspect arguments passing tracked alias or container into a function/constructor call
      let sawEarlierSpread = false;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        const transfer = classifyArgumentAliasTransfer(arg, scopeIndex, aliasBindings, containerKeys);
        if (arg.kind === "spread_element") {
          if (transfer) {
            mutated = true;
            return;
          }
          sawEarlierSpread = true;
          continue;
        }
        if (!transfer) continue;

        if (sawEarlierSpread || n.kind === "new_expression") {
          mutated = true;
          return;
        }

        const resolvedCallee = resolveCalleeFunction(callee, scopeIndex, documentUri, resolver);
        if (resolvedCallee.status === "unresolved") {
          mutated = true;
          return;
        }

        if (
          inspectFunctionCallParamMutation(
            resolvedCallee.fnNode,
            resolvedCallee.targetScopeIndex,
            resolvedCallee.targetUri,
            i,
            transfer,
            resolver,
            callDepth + 1,
            visitedFns
          )
        ) {
          mutated = true;
          return;
        }
      }
    }
  });

  return mutated;
}

function inspectFunctionCallParamMutation(
  fnNode: SyntaxNode,
  scopeIndex: DocumentScopeIndex,
  documentUri: DocumentUri,
  paramIdx: number,
  transfer: ArgAliasTransfer,
  resolver: LocalReferenceResolver | undefined,
  callDepth: number,
  visitedFns: ReadonlySet<string>
): boolean {
  if (callDepth > MAX_CALL_DEPTH) {
    return true;
  }

  const visitKey = `${documentUri}#${nodeKey(fnNode)}#${paramIdx}`;
  if (visitedFns.has(visitKey)) {
    return true;
  }
  const nextVisited = new Set(visitedFns);
  nextVisited.add(visitKey);

  const bodyNode = fnNode.childForField("body");
  if (!bodyNode) {
    return true;
  }

  if (hasArgumentsKeywordInBody(fnNode)) {
    return true;
  }

  // Extract formal parameter list (skipping TS explicit `this` parameter)
  let rawParams: SyntaxNode[] = [];
  const singleParam = fnNode.childForField("parameter");
  if (singleParam) {
    rawParams = [singleParam];
  } else {
    const paramsNode = fnNode.childForField("parameters");
    if (paramsNode) {
      rawParams = paramsNode
        .namedChildren()
        .filter((p) => {
          const pat = p.childForField("pattern") ?? p;
          return pat.text() !== "this";
        });
    }
  }

  const fnSeedAliases = new Set<string>();
  const fnSeedContainers = new Map<string, Set<string>>();

  // Locate parameter matching paramIdx (accounting for earlier rest_pattern)
  let matchedParam: SyntaxNode | undefined;
  let isRestMatch = false;
  for (let pIdx = 0; pIdx < rawParams.length; pIdx++) {
    const p = rawParams[pIdx];
    const pat = p.childForField("pattern") ?? p;
    if (pat.kind === "rest_pattern") {
      if (paramIdx >= pIdx) {
        matchedParam = pat;
        isRestMatch = true;
      }
      break;
    }
    if (pIdx === paramIdx) {
      matchedParam = p;
      break;
    }
  }

  if (!matchedParam) {
    // Formal parameters do not accept this positional argument and `arguments` is not referenced
    return false;
  }

  if (isRestMatch) {
    const entries = extractPatternPaths(matchedParam);
    for (const entry of entries) {
      const b = resolveIdentifierBinding(entry.nameNode, scopeIndex);
      if (b && b !== "ambiguous") {
        addContainerKey(fnSeedContainers, b.id, "*");
      }
    }
  } else {
    let unwrappedPat = matchedParam.childForField("pattern") ?? matchedParam;
    while (unwrappedPat.kind === "assignment_pattern") {
      const left = unwrappedPat.childForField("left") ?? unwrappedPat.namedChildren()[0];
      if (!left) break;
      unwrappedPat = left;
    }
    if (unwrappedPat.kind === "identifier") {
      const b = resolveIdentifierBinding(unwrappedPat, scopeIndex);
      if (b && b !== "ambiguous") {
        if (transfer.kind === "direct") {
          fnSeedAliases.add(b.id);
        } else if (transfer.kind === "object-props") {
          for (const k of transfer.keys) addContainerKey(fnSeedContainers, b.id, k);
        } else if (transfer.kind === "array-indices") {
          for (const idx of transfer.indices) addContainerKey(fnSeedContainers, b.id, String(idx));
        } else {
          fnSeedAliases.add(b.id);
          addContainerKey(fnSeedContainers, b.id, "*");
        }
      }
    } else if (transfer.kind === "object-props") {
      for (const entry of extractPatternPaths(unwrappedPat)) {
        if (!entry.path || entry.path.length === 0) continue;
        const firstStep = entry.path[0];
        if (firstStep.kind !== "prop") continue;
        if (
          transfer.keys.has(firstStep.key) ||
          transfer.keys.has("*") ||
          firstStep.key === "*"
        ) {
          const b = resolveIdentifierBinding(entry.nameNode, scopeIndex);
          if (b && b !== "ambiguous") {
            fnSeedAliases.add(b.id);
          }
        }
      }
    } else if (transfer.kind === "array-indices") {
      for (const entry of extractPatternPaths(unwrappedPat)) {
        if (!entry.path || entry.path.length === 0) continue;
        const firstStep = entry.path[0];
        if (firstStep.kind !== "index") continue;
        if (transfer.indices.has(firstStep.index)) {
          const b = resolveIdentifierBinding(entry.nameNode, scopeIndex);
          if (b && b !== "ambiguous") {
            fnSeedAliases.add(b.id);
          }
        }
      }
    } else if (transfer.kind === "opaque") {
      for (const entry of extractPatternPaths(unwrappedPat)) {
        const b = resolveIdentifierBinding(entry.nameNode, scopeIndex);
        if (b && b !== "ambiguous") {
          fnSeedAliases.add(b.id);
          addContainerKey(fnSeedContainers, b.id, "*");
        }
      }
    }
    // Note: if `transfer.kind === "direct"` and param destructures properties directly (e.g. `({ baseURL }) => ...`),
    // `baseURL` is a primitive string property read rather than an object alias of `config`, unless `{ cfg }` nested.
  }

  if (fnSeedAliases.size === 0 && fnSeedContainers.size === 0) {
    return false;
  }

  return collectSeedBindingsAndMutationsInScope(
    bodyNode,
    scopeIndex,
    documentUri,
    fnSeedAliases,
    fnSeedContainers,
    resolver,
    callDepth,
    nextVisited
  );
}

/**
 * Checks whether a resolved configuration binding in `documentUri` (or its verified importers)
 * is mutated directly, via aliases/destructuring, via Object/Reflect mutation helpers,
 * or escapes into an unresolved/mutating function call.
 */
export function isConfigBindingMutatedOrUncertain(params: {
  readonly rootNode: SyntaxNode;
  readonly scopeIndex: DocumentScopeIndex;
  readonly documentUri: DocumentUri;
  readonly targetBinding: LexicalBinding;
  readonly resolver?: LocalReferenceResolver;
  readonly importedSource?: {
    readonly documentUri: DocumentUri;
    readonly exportedName: string;
    readonly declStart: number;
  };
}): boolean {
  const { rootNode, scopeIndex, documentUri, targetBinding, resolver, importedSource } = params;

  const localMutated = collectSeedBindingsAndMutationsInScope(
    rootNode,
    scopeIndex,
    documentUri,
    new Set([targetBinding.id]),
    new Map(),
    resolver,
    0,
    new Set()
  );
  if (localMutated) {
    return true;
  }

  // If this binding is imported from or exported to other indexed modules, check ONLY verified importers
  // of that exact declaration (never unrelated modules sharing the same identifier name).
  if (resolver?.index && importedSource) {
    for (const otherUri of resolver.index.getAllTrackedUris()) {
      if (otherUri === documentUri) continue;
      const otherRoot = resolver.index.getParsedDocument(otherUri)?.root;
      if (!otherRoot) continue;

      const imports = resolver.index.getDeclarationsByKind(
        "import",
        otherUri
      ) as readonly LocalDeclaration[];
      const matchingAliases = new Set<string>();
      const matchingContainers = new Map<string, Set<string>>();
      let otherScopeIndex: DocumentScopeIndex | undefined;

      for (const imp of imports) {
        if (imp.kind !== "import") continue;
        if (imp.importKind === "namespace") {
          const nsPropTarget = resolveModuleMemberTarget(
            imp.moduleSpecifier,
            importedSource.exportedName,
            "named",
            otherUri,
            resolver.index,
            imp.evidence
          );
          if (
            nsPropTarget &&
            nsPropTarget.documentUri === importedSource.documentUri &&
            nsPropTarget.variableDecl?.source.range.start === importedSource.declStart
          ) {
            otherScopeIndex ??= buildDocumentScopeIndex(otherRoot);
            const rootNs = otherScopeIndex.scopeBindings.get(otherScopeIndex.rootScopeKey)?.get(imp.name);
            if (rootNs && rootNs !== "ambiguous") {
              addContainerKey(matchingContainers, rootNs.id, importedSource.exportedName);
            }
          }
          continue;
        }

        const resolvedTarget = resolveImportedTargetDeclaration(imp.name, otherUri, resolver.index);
        if (
          resolvedTarget &&
          resolvedTarget.documentUri === importedSource.documentUri &&
          resolvedTarget.variableDecl?.source.range.start === importedSource.declStart
        ) {
          otherScopeIndex ??= buildDocumentScopeIndex(otherRoot);
          const rootImp = otherScopeIndex.scopeBindings.get(otherScopeIndex.rootScopeKey)?.get(imp.name);
          if (rootImp && rootImp !== "ambiguous") {
            matchingAliases.add(rootImp.id);
          }
        }
      }

      if (matchingAliases.size > 0 || matchingContainers.size > 0) {
        const otherIdx = otherScopeIndex ?? buildDocumentScopeIndex(otherRoot);
        if (
          collectSeedBindingsAndMutationsInScope(
            otherRoot,
            otherIdx,
            otherUri,
            matchingAliases,
            matchingContainers,
            resolver,
            0,
            new Set()
          )
        ) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Locates the exact `LexicalBinding` in `targetRoot` matching an indexed variable declaration.
 */
export function findBindingForVariableDeclaration(
  scopeIndex: DocumentScopeIndex,
  name: string,
  declStartOffset: number
): LexicalBinding | undefined {
  for (const binding of scopeIndex.bindingById.values()) {
    if (
      binding.name === name &&
      (binding.declaratorNode?.range.start === declStartOffset ||
        binding.nameNode.range.start === declStartOffset)
    ) {
      return binding;
    }
  }
  const rootBinding = scopeIndex.scopeBindings.get(scopeIndex.rootScopeKey)?.get(name);
  return rootBinding && rootBinding !== "ambiguous" ? rootBinding : undefined;
}
