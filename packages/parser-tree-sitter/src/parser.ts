// Concrete Tree-sitter ParserPort adapter connecting web-tree-sitter runtime,
// GrammarRegistry, PositionMapper, and SyntaxNodeFacade as specified in LLD.md Section 6.

import type {
  DocumentUri,
  ParsedDocument,
  ParseIssue,
  ParseRequest,
  ParserPort,
  SourceSpan
} from "@undrift/core";
import type Parser from "web-tree-sitter";
import { TreeSitterRuntimeError, UnsupportedLanguageError } from "./errors";
import { GrammarRegistry, type GrammarRegistryOptions } from "./grammar-registry/grammar-registry";
import { PositionMapper } from "./position-mapping";
import { ParserRuntime, type ParserRuntimeOptions } from "./runtime/parser-runtime";
import {
  getSyntaxNodeTrackingKey,
  registerSyntaxErrorTracker,
  SyntaxNodeFacade
} from "./syntax-view/syntax-node-facade";

/**
 * Configuration options for TreeSitterParserAdapter.
 */
export interface TreeSitterParserAdapterOptions {
  /** Optional existing ParserRuntime instance. If omitted, an internal runtime is managed. */
  runtime?: ParserRuntime;
  /** Optional existing GrammarRegistry instance. If omitted, an internal registry is managed. */
  registry?: GrammarRegistry;
  /** Options passed to the internal ParserRuntime if created automatically. */
  parserRuntimeOptions?: ParserRuntimeOptions;
  /** Options passed to the internal GrammarRegistry if created automatically. */
  grammarRegistryOptions?: GrammarRegistryOptions;
}

/**
 * Detects whether an ERROR node produced by Tree-sitter is an artifact of its JSX scanner
 * expecting XML entities (e.g. '&amp;') when encountering plain ampersands in valid JSX text
 * or quoted attribute strings (e.g. query strings like '?auto=format&fit=crop').
 *
 * Per the JSX specification, raw '&' is valid in JSXText (only '<', '>', '{', '}' are forbidden)
 * and inside quoted attribute string literals.
 */
function isJsxAmpersandArtifact(node: Parser.SyntaxNode): boolean {
  if (node.type !== "ERROR") {
    return false;
  }
  const text = node.text ?? "";
  if (!text.startsWith("&")) {
    return false;
  }

  const parent = node.parent;
  // Case 1: Quoted attribute string containing '&' (e.g. <img src="https://example.com?a=1&b=2" />)
  if (
    parent?.type === "string" &&
    (parent.parent?.type === "jsx_attribute" || parent.parent?.type === "jsx_expression")
  ) {
    return true;
  }

  // Case 2: JSX element or fragment child text containing '&' (e.g. <p>Effective & Last Updated</p>)
  if (parent?.type === "jsx_element" || parent?.type === "jsx_fragment") {
    if (!/[<>{}]/.test(text)) {
      return true;
    }
  }

  return false;
}

/**
 * Checks whether an ERROR node produced by the bundled Tree-sitter TypeScript/TSX
 * grammar is an artifact of treating the contextual keyword `abstract` as a modifier
 * instead of a valid property name inside an interface or object type literal.
 */
function isTsAbstractPropertyArtifact(node: Parser.SyntaxNode, sourceText: string): boolean {
  if (node.type !== "ERROR") {
    return false;
  }

  const parent = node.parent;
  if (parent?.type !== "interface_body" && parent?.type !== "object_type") {
    return false;
  }

  // Strip an optional leading `;` and whitespace that Tree-sitter sometimes attaches from the prior member
  let candidate = (node.text ?? "").trim();
  if (candidate.startsWith(";")) {
    candidate = candidate.slice(1).trimStart();
  }

  // Must match a property signature starting with optional `readonly` and property name `abstract`
  const headerMatch = /^(?:readonly\s+)?abstract\s*(\?)?\s*:\s*([\s\S]*)$/.exec(candidate);
  if (!headerMatch) {
    return false;
  }

  const rhsInError = headerMatch[2].replace(/;\s*$/, "").trim();

  // Case 1: Full `abstract[?]: <type>` inside the ERROR node (e.g. `abstract: string | null`)
  if (rhsInError.length > 0) {
    // Reject dangling operators or missing type expressions (e.g. `abstract: string | ;` or `abstract?: ;`)
    if (/[|&:=,<(]$/.test(rhsInError)) {
      return false;
    }
    return true;
  }

  // Case 2: Optional `abstract?:` where Tree-sitter ended the ERROR node at `:` and parsed the type as nextSibling
  // Ensure there is a non-empty type expression immediately following `:` before `;` / newline / `}`.
  const restOfSource = sourceText.slice(node.endIndex);
  const restMatch = /^\s*([^;\n}]+)/.exec(restOfSource);
  if (!restMatch) {
    return false;
  }
  const trailingType = restMatch[1].trim();
  if (trailingType.length === 0 || /[|&:=,<(]$/.test(trailingType)) {
    return false;
  }

  return (
    node.nextSibling?.type === "property_signature" &&
    !node.nextSibling.childForFieldName("type")
  );
}

/**
 * Checks whether an ERROR node is caused by Tree-sitter misparsing a generic call's
 * `<...>` type argument (such as `<typeof import("...")>`) as a comparison chain, leaving a
 * valid trailing comma inside the resulting `parenthesized_expression` argument list.
 */
function isGenericCallTrailingCommaArtifact(
  node: Parser.SyntaxNode,
  sourceText: string
): boolean {
  if (node.type !== "ERROR" || (node.text ?? "").trim() !== ",") {
    return false;
  }

  const paren = node.parent;
  if (paren?.type !== "parenthesized_expression" || !node.previousSibling) {
    return false;
  }

  // Reject genuine double-comma mistakes like `(arg, ,)`
  const afterComma = sourceText.slice(node.endIndex);
  if (!/^\s*\)/.test(afterComma)) {
    return false;
  }

  // Must sit on the right-hand side of a misparsed `<...>(...,)` chain containing `<` ... `>`
  const outerBinary = paren.parent;
  if (outerBinary?.type !== "binary_expression") {
    return false;
  }

  const leftText = outerBinary.childForFieldName("left")?.text ?? "";
  return outerBinary.text.includes("<") && outerBinary.text.includes(">") && leftText.includes("<");
}

/**
 * Checks whether an ERROR node represents a TypeScript 4.9+ auto-accessor field (`accessor foo = ...`)
 * which is valid TypeScript syntax unsupported by tree-sitter-wasms@0.1.13.
 */
function isTsAccessorFieldUnsupportedSyntax(
  node: Parser.SyntaxNode,
  sourceText: string
): boolean {
  if (
    node.type !== "ERROR" ||
    (node.parent?.type !== "class_body" && node.parent?.type !== "public_field_definition")
  ) {
    return false;
  }
  const text = (node.text ?? "").trim();
  const prevText = (node.previousSibling?.text ?? "").trim();
  // Tree-sitter often splits `accessor` as previousSibling identifier/field and `count` as ERROR
  if (/^(?:(?:public|private|protected|override|static)\s+)*accessor$/.test(prevText) && /^[A-Za-z_$][\w$]*$/.test(text)) {
    const rest = sourceText.slice(node.endIndex);
    return /^\s*(?::[^=;]+)?(?:\s*=\s*[^;}\n]+)?\s*[;\n}]/.test(rest);
  }
  return /^(?:(?:public|private|protected|override|static)\s+)*accessor\s+[A-Za-z_$][\w$]*/.test(text);
}

/**
 * Checks whether a parse issue inside TSX is caused by nested generic JSX type arguments closed with `>>`
 * (e.g., `<Select<Option<string>> value={v} />`), which tree-sitter-wasms@0.1.13 splits as bit-shift `>>`.
 */
function isTsxNestedGenericUnsupportedSyntax(node: Parser.SyntaxNode, sourceText: string): boolean {
  const windowStart = Math.max(0, node.startIndex - 80);
  const windowEnd = Math.min(sourceText.length, node.endIndex + 40);
  const snippet = sourceText.slice(windowStart, windowEnd);
  return /<[A-Z][\w$]*<[^>]*>>/.test(snippet) && (node.isMissing() || (node.type === "ERROR" && (node.text ?? "").trim() === "/>"));
}

/**
 * When Tree-sitter error recovery bundles an unrelated semicolon + newline from the
 * preceding line into an ERROR node (e.g. `;\n  offendingToken`), trims the leading
 * `;` and whitespace/indentation so the reported span starts on the offending token.
 * Preserves the original span whenever `;` is genuinely on the same line or the entire token.
 */
function adjustErrorNodeForSpan(
  node: Parser.SyntaxNode,
  sourceText: string
): { startIndex: number; endIndex: number; text: string } {
  const rawText = node.text ?? "";
  const leadMatch = /^;[ \t]*\r?\n[ \t]*/.exec(rawText);
  if (!leadMatch || leadMatch[0].length >= rawText.length) {
    return {
      startIndex: node.startIndex,
      endIndex: node.endIndex,
      text: rawText
    };
  }

  const trimmedText = rawText.slice(leadMatch[0].length);
  if (!trimmedText.trim()) {
    return {
      startIndex: node.startIndex,
      endIndex: node.endIndex,
      text: rawText
    };
  }

  const isUtf16Indexed =
    node.endIndex <= sourceText.length &&
    rawText === sourceText.slice(node.startIndex, node.endIndex);
  const delta = isUtf16Indexed ? leadMatch[0].length : Buffer.byteLength(leadMatch[0], "utf8");

  return {
    startIndex: node.startIndex + delta,
    endIndex: node.endIndex,
    text: trimmedText
  };
}

/**
 * Concrete implementation of UNDRIFT's core ParserPort backed by web-tree-sitter.
 *
 * Responsibilities:
 * 1. Checks language support via GrammarRegistry.
 * 2. Lazily initializes WebAssembly runtime and language grammars.
 * 3. Parses source snapshots into SyntaxNodeFacade trees without leaking native objects.
 * 4. Collects parse error and missing nodes into normalized ParseIssue records.
 * 5. Returns disposable ParsedDocument instances tied to the exact source snapshot.
 * 6. Respects AbortSignal cancellation at execution boundaries.
 */
export class TreeSitterParserAdapter implements ParserPort {
  readonly id = "tree-sitter";

  private readonly runtime: ParserRuntime;
  private readonly registry: GrammarRegistry;
  private readonly ownsRuntime: boolean;
  private readonly ownsRegistry: boolean;
  private isDisposed = false;

  constructor(options?: TreeSitterParserAdapterOptions) {
    this.ownsRuntime = !options?.runtime;
    this.ownsRegistry = !options?.registry;

    this.runtime = options?.runtime ?? new ParserRuntime();
    this.registry =
      options?.registry ??
      new GrammarRegistry({
        ...options?.grammarRegistryOptions,
        runtime: this.runtime
      });
  }

  /**
   * Determines if this parser adapter supports the given language and document URI.
   */
  supports(languageId: string, uri: DocumentUri): boolean {
    if (this.isDisposed) {
      return false;
    }
    return this.registry.supports(languageId, uri);
  }

  /**
   * Asynchronously parses the requested source document snapshot into a ParsedDocument.
   *
   * Note on incremental parsing: The `request.previous` tree is part of the core contract
   * but is not utilized for edit-based incremental reparsing in this technical chunk.
   * Full document parsing is performed safely without mutating or disposing `request.previous`.
   */
  async parse(request: ParseRequest, signal?: AbortSignal): Promise<ParsedDocument> {
    if (this.isDisposed) {
      throw new TreeSitterRuntimeError("TreeSitterParserAdapter has been disposed.");
    }

    signal?.throwIfAborted();

    const { document } = request;
    const resolvedLanguage = this.registry.resolveLanguage(document.languageId, document.uri);

    if (!resolvedLanguage) {
      throw new UnsupportedLanguageError(document.languageId || document.uri);
    }

    signal?.throwIfAborted();

    // Ensure runtime is initialized
    if (!this.runtime.isInitialized()) {
      await this.runtime.init();
    }

    signal?.throwIfAborted();

    // Load language grammar (cached after first compilation)
    const language = await this.registry.getLanguage(resolvedLanguage);

    signal?.throwIfAborted();

    // Create parser instance tracked by runtime
    const parser = this.runtime.createParser(language);

    let tree: Parser.Tree;
    try {
      tree = parser.parse(document.text);
    } catch (err) {
      this.runtime.disposeParser(parser);
      throw new TreeSitterRuntimeError(
        `Failed to parse document '${document.uri}': ${
          err instanceof Error ? err.message : String(err)
        }`,
        err
      );
    }

    // Cancellation boundary: if aborted after tree creation, release tree and parser immediately
    if (signal?.aborted) {
      try {
        tree.delete();
      } finally {
        this.runtime.disposeParser(parser);
      }
      signal.throwIfAborted();
    }

    const mapper = new PositionMapper(document.text, document.uri);
    const { issues, unsuppressedNodeKeys } = this.collectParseIssues(
      tree.rootNode,
      mapper,
      document.uri,
      document.text
    );
    registerSyntaxErrorTracker(mapper, { unsuppressedNodeKeys });
    const root = new SyntaxNodeFacade(tree.rootNode, mapper);

    let docDisposed = false;
    return {
      source: document,
      root,
      issues,
      dispose: () => {
        if (docDisposed) {
          return;
        }
        docDisposed = true;
        try {
          tree.delete();
        } finally {
          this.runtime.disposeParser(parser);
        }
      }
    };
  }

  /**
   * Disposes the parser adapter and releases any owned runtime or grammar registry resources.
   */
  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;

    if (this.ownsRegistry) {
      this.registry.dispose();
    }
    if (this.ownsRuntime) {
      this.runtime.dispose();
    }
  }

  /**
   * Recursively traverses nodes with errors to collect ParseIssue records without redundant inner error reporting.
   */
  private collectParseIssues(
    rootNode: Parser.SyntaxNode,
    mapper: PositionMapper,
    uri: DocumentUri,
    sourceText: string
  ): { issues: ParseIssue[]; unsuppressedNodeKeys: Set<string> } {
    const issues: ParseIssue[] = [];
    const unsuppressedNodeKeys = new Set<string>();

    const traverse = (node: Parser.SyntaxNode): void => {
      if (!node.hasError()) {
        return;
      }

      if (node.isMissing()) {
        let source: SourceSpan | undefined;
        try {
          source = mapper.toSourceSpanForNode(node, uri);
        } catch {
          // Fall back gracefully if offset cannot be mapped
        }
        if (isTsxNestedGenericUnsupportedSyntax(node, sourceText)) {
          issues.push({
            message: `Unsupported parser syntax: nested TSX generic closing '>>' near missing '${node.type}'`,
            source,
            isError: false,
            issueKind: "unsupported-syntax"
          });
          return;
        }
        unsuppressedNodeKeys.add(getSyntaxNodeTrackingKey(node));
        issues.push({
          message: `Syntax error: missing '${node.type}'`,
          source,
          isError: true,
          issueKind: "invalid-syntax"
        });
        return;
      }

      if (node.type === "ERROR") {
        if (
          isJsxAmpersandArtifact(node) ||
          isTsAbstractPropertyArtifact(node, sourceText) ||
          isGenericCallTrailingCommaArtifact(node, sourceText)
        ) {
          return;
        }

        const adjusted = adjustErrorNodeForSpan(node, sourceText);
        let source: SourceSpan | undefined;
        try {
          source = mapper.toSourceSpanForNode(adjusted, uri);
        } catch {
          // Fall back gracefully if offset cannot be mapped
        }

        if (
          isTsAccessorFieldUnsupportedSyntax(node, sourceText) ||
          isTsxNestedGenericUnsupportedSyntax(node, sourceText)
        ) {
          const snippet = adjusted.text ? `: '${adjusted.text.slice(0, 30)}'` : "";
          issues.push({
            message: `Unsupported parser syntax${snippet} (beyond bundled grammar support)`,
            source,
            isError: false,
            issueKind: "unsupported-syntax"
          });
          return;
        }

        unsuppressedNodeKeys.add(getSyntaxNodeTrackingKey(node));
        const snippet = adjusted.text ? `: '${adjusted.text.slice(0, 30)}'` : "";
        issues.push({
          message: `Syntax error: unexpected token${snippet}`,
          source,
          isError: true,
          issueKind: "invalid-syntax"
        });
        return; // Do not recurse into children of ERROR node to avoid duplicates
      }

      for (const child of node.children) {
        if (child.hasError()) {
          traverse(child);
        }
      }
    };

    traverse(rootNode);
    return { issues, unsuppressedNodeKeys };
  }
}
