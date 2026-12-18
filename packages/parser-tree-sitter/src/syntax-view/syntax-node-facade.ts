// Binding-neutral SyntaxNode facade implementation wrapping web-tree-sitter SyntaxNode
// as specified in LLD.md Section 6.2 and the core SyntaxNode interface.

import type { ByteRange, SyntaxNode, TextRange } from "@undrift/core";
import type Parser from "web-tree-sitter";
import type { PositionMapper } from "../position-mapping";

export interface SyntaxErrorTracker {
  readonly unsuppressedNodeKeys: ReadonlySet<string>;
}

const errorTrackers = new WeakMap<PositionMapper, SyntaxErrorTracker>();

function buildSyntaxNodeKey(node: Parser.SyntaxNode): string {
  const maybeId = (node as { id?: unknown }).id;
  if (typeof maybeId === "number") {
    return `id:${maybeId}`;
  }
  const missingFlag = typeof node.isMissing === "function" ? node.isMissing() : false;
  return `${node.type}:${node.startIndex}:${node.endIndex}:${String(missingFlag)}`;
}

/**
 * Registers which `ERROR` / `MISSING` nodes represent genuine unsuppressed syntax errors
 * for a parsed document's {@link PositionMapper}, so suppressed grammar artifacts do not
 * poison ancestor `containsSyntaxError()` checks.
 */
export function registerSyntaxErrorTracker(mapper: PositionMapper, tracker: SyntaxErrorTracker): void {
  errorTrackers.set(mapper, tracker);
}

/**
 * Returns the canonical tracking key for a Tree-sitter syntax node.
 */
export function getSyntaxNodeTrackingKey(node: Parser.SyntaxNode): string {
  return buildSyntaxNodeKey(node);
}

/**
 * Binding-neutral syntax-node facade wrapping a concrete web-tree-sitter SyntaxNode.
 * Encapsulates Tree-sitter and WASM runtime details and exposes normalized UTF-16 coordinates.
 */
export class SyntaxNodeFacade implements SyntaxNode {
  readonly kind: string;
  readonly range: TextRange;
  readonly byteRange?: ByteRange;

  private readonly inner: Parser.SyntaxNode;
  private readonly mapper: PositionMapper;

  constructor(inner: Parser.SyntaxNode, mapper: PositionMapper) {
    this.inner = inner;
    this.mapper = mapper;
    this.kind = inner.type;

    // In web-tree-sitter, inner.startIndex and inner.endIndex represent UTF-16 code-unit
    // string indices because web-tree-sitter parses JavaScript strings via UTF-16 buffers.
    // In native C bindings or byte-based runtimes, they represent UTF-8 byte offsets.
    // We normalize both transparently:
    if (
      inner.endIndex <= mapper.utf16Length &&
      inner.text === mapper.text.slice(inner.startIndex, inner.endIndex)
    ) {
      // The inner node already carries normalized UTF-16 code-unit offsets
      this.range = {
        start: inner.startIndex,
        end: inner.endIndex
      };
      try {
        this.byteRange = mapper.toByteRange(inner.startIndex, inner.endIndex);
      } catch {
        this.byteRange = {
          start: inner.startIndex,
          end: inner.endIndex
        };
      }
    } else {
      // The inner node carries parser-native UTF-8 byte offsets
      this.byteRange = {
        start: inner.startIndex,
        end: inner.endIndex
      };
      this.range = mapper.toTextRange(inner.startIndex, inner.endIndex);
    }
  }

  /**
   * Retrieves the exact source text spanned by this syntax node.
   */
  text(): string {
    return this.mapper.text.slice(this.range.start, this.range.end);
  }

  /**
   * Returns all child syntax nodes, wrapped in SyntaxNodeFacade instances.
   */
  children(): readonly SyntaxNode[] {
    return this.inner.children.map((child) => new SyntaxNodeFacade(child, this.mapper));
  }

  /**
   * Returns only named child syntax nodes, omitting anonymous punctuation and tokens.
   */
  namedChildren(): readonly SyntaxNode[] {
    return this.inner.namedChildren.map((child) => new SyntaxNodeFacade(child, this.mapper));
  }

  /**
   * Looks up a child node corresponding to a specific grammar field name.
   */
  childForField(name: string): SyntaxNode | undefined {
    const child = this.inner.childForFieldName(name);
    return child ? new SyntaxNodeFacade(child, this.mapper) : undefined;
  }

  /**
   * Navigates to the parent syntax node, if available.
   */
  parent(): SyntaxNode | undefined {
    const p = this.inner.parent;
    return p ? new SyntaxNodeFacade(p, this.mapper) : undefined;
  }

  /**
   * Returns true if this syntax node or any descendant contains an unsuppressed syntax error or missing token.
   */
  containsSyntaxError(): boolean {
    const hasNativeError = typeof this.inner.hasError === "function" ? this.inner.hasError() : false;
    if (!hasNativeError) {
      return false;
    }

    const tracker = errorTrackers.get(this.mapper);
    if (!tracker) {
      return true;
    }
    if (tracker.unsuppressedNodeKeys.size === 0) {
      return false;
    }

    return hasTrackedErrorDescendant(this.inner, tracker.unsuppressedNodeKeys);
  }

  /**
   * Returns true if this syntax node represents an unsuppressed missing token inserted during parser recovery.
   */
  isMissingToken(): boolean {
    const isNativeMissing = typeof this.inner.isMissing === "function" ? this.inner.isMissing() : false;
    if (!isNativeMissing) {
      return false;
    }

    const tracker = errorTrackers.get(this.mapper);
    if (!tracker) {
      return true;
    }

    return tracker.unsuppressedNodeKeys.has(buildSyntaxNodeKey(this.inner));
  }
}

function hasTrackedErrorDescendant(node: Parser.SyntaxNode, unsuppressedKeys: ReadonlySet<string>): boolean {
  if (typeof node.hasError === "function" && !node.hasError()) {
    return false;
  }

  const isMissing = typeof node.isMissing === "function" && node.isMissing();
  if (isMissing || node.type === "ERROR") {
    return unsuppressedKeys.has(buildSyntaxNodeKey(node));
  }

  for (const child of node.children ?? []) {
    if (hasTrackedErrorDescendant(child, unsuppressedKeys)) {
      return true;
    }
  }

  return false;
}
