// Workspace source-snapshot provider for discovering supported source files
// and creating immutable SourceDocument snapshots as specified in LLD.md Section 4.4 and Section 14.

import * as crypto from "crypto";
import * as path from "path";
import type { DocumentUri, SourceDocument } from "@undrift/core";

/**
 * File extensions supported by UNDRIFT's JavaScript/TypeScript parser and analyzer.
 */
export const SUPPORTED_EXTENSIONS = [".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx"] as const;

export type SupportedFileExtension = (typeof SUPPORTED_EXTENSIONS)[number];

export const DEFAULT_TEST_FILE_EXCLUDE_GLOBS = [
  "**/tests/**",
  "**/__tests__/**",
  "**/*.test.js",
  "**/*.test.mjs",
  "**/*.test.cjs",
  "**/*.test.jsx",
  "**/*.test.ts",
  "**/*.test.tsx",
  "**/*.spec.js",
  "**/*.spec.mjs",
  "**/*.spec.cjs",
  "**/*.spec.jsx",
  "**/*.spec.ts",
  "**/*.spec.tsx"
] as const;

/**
 * Checks whether a supported source file path or URI belongs to a recognized test file
 * (inside a `tests/` or `__tests__/` directory, or named `*.test.*` / `*.spec.*`).
 * Non-source files always return false.
 */
export function isTestSourceFile(pathOrUri: string): boolean {
  if (!isSupportedSourceFile(pathOrUri)) {
    return false;
  }
  return isPathExcluded(pathOrUri, DEFAULT_TEST_FILE_EXCLUDE_GLOBS);
}

/**
 * Checks whether a finding originates from recognized test files or carries `sourceScope === "test"`.
 */
export function isTestOriginFinding(finding: {
  sourceScope?: "production" | "test";
  sourceLocations?: readonly { uri: string }[];
}): boolean {
  if (finding.sourceScope === "test") {
    return true;
  }
  if (finding.sourceScope === "production") {
    return false;
  }
  return Array.isArray(finding.sourceLocations)
    ? finding.sourceLocations.some((loc) => isTestSourceFile(loc.uri))
    : false;
}

/**
 * Filters out test-origin findings from active presentation/diagnostics when `includeTests` is false,
 * leaving persisted snapshot records unmutated.
 */
export function filterPresentedFindings<
  T extends { sourceScope?: "production" | "test"; sourceLocations?: readonly { uri: string }[] }
>(findings: readonly T[], includeTests: boolean): readonly T[] {
  if (includeTests) {
    return findings;
  }
  return findings.filter((f) => !isTestOriginFinding(f));
}

/**
 * Default directory and file patterns excluded from workspace discovery
 * as mandated by TRD.md and LLD.md.
 */
export const DEFAULT_EXCLUDE_GLOBS = [
  "**/node_modules/**",
  "**/.git/**",
  "**/dist/**",
  "**/build/**",
  "**/out/**",
  "**/coverage/**",
  "**/.turbo/**",
  "**/.next/**",
  "**/.nuxt/**",
  "**/.cache/**",
  "**/.prisma/**",
  "**/prisma/generated/**",
  "**/prisma/client/**",
  "**/generated/prisma/**",
  "**/prisma/**/generated/**",
  "**/.generated/**",
  "**/*.d.ts",
  "**/*.d.cts",
  "**/*.d.mts",
  "**/*.min.js",
  "**/*.min.cjs",
  "**/*.min.mjs"
] as const;

/**
 * Computes deterministic SHA-256 fingerprint for the exact source text snapshot.
 *
 * Line endings and whitespace are strictly preserved without alteration.
 */
export function computeContentHash(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Maps a file extension or path to its canonical language ID.
 */
export function extensionToLanguageId(pathOrUri: string): string {
  const ext = path.extname(pathOrUri).toLowerCase();
  switch (ext) {
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "javascriptreact";
    case ".ts":
      return "typescript";
    case ".tsx":
      return "typescriptreact";
    default:
      return "plaintext";
  }
}

/**
 * Checks whether the given file path or URI ends with a supported extension.
 */
export function isSupportedSourceFile(pathOrUri: string): boolean {
  const lower = pathOrUri.toLowerCase();
  if (lower.endsWith(".d.ts") || lower.endsWith(".d.cts") || lower.endsWith(".d.mts")) {
    return false;
  }
  return SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * Converts a glob pattern into a regular expression for in-memory exclusion checks.
 */
function globToRegex(glob: string): RegExp {
  let normalized = glob.replace(/\\/g, "/");
  let regexStr = "^";

  if (normalized.startsWith("**/")) {
    regexStr += "(?:.*/)?";
    normalized = normalized.slice(3);
  } else if (!normalized.startsWith("/")) {
    regexStr += "(?:.*/)?";
  }

  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i];
    if (c === "*" && normalized[i + 1] === "*") {
      if (normalized[i + 2] === "/") {
        regexStr += "(?:.*/)?";
        i += 2;
      } else {
        regexStr += ".*";
        i += 1;
      }
    } else if (c === "*") {
      regexStr += "[^/]*";
    } else if (c === "?") {
      regexStr += "[^/]";
    } else if (["[", "]", "(", ")", "{", "}", "+", ".", "^", "$", "|"].includes(c)) {
      regexStr += "\\" + c;
    } else {
      regexStr += c;
    }
  }

  if (!regexStr.endsWith(".*") && !regexStr.endsWith("/")) {
    regexStr += "(?:/.*)?$";
  } else {
    regexStr += "$";
  }

  return new RegExp(regexStr, "i");
}

/**
 * Checks whether a file path or URI matches any of the provided exclusion patterns.
 */
export function isPathExcluded(filePathOrUri: string, excludePatterns: readonly string[]): boolean {
  const normalized = filePathOrUri.replace(/\\/g, "/");
  return excludePatterns.some((pattern) => {
    try {
      return globToRegex(pattern).test(normalized);
    } catch {
      return false;
    }
  });
}

/**
 * Lightweight URI abstraction avoiding direct coupling to VS Code runtime in test seams.
 */
export interface UriLike {
  toString(): string;
  readonly scheme?: string;
  readonly path?: string;
  readonly fsPath?: string;
}

/**
 * Lightweight WorkspaceFolder abstraction.
 */
export interface WorkspaceFolderLike {
  readonly uri: UriLike;
  readonly name?: string;
  readonly index?: number;
}

/**
 * Abstraction for an active editor text document buffer.
 */
export interface OpenDocumentAccessor {
  readonly uri: UriLike;
  readonly languageId: string;
  readonly version: number;
  readonly isDirty: boolean;
  getText(): string;
}

/**
 * Workspace accessor seam decoupling discovery logic from the concrete vscode module.
 * Enables deterministic testing in Node.js/Vitest without full extension host mocks.
 */
export interface WorkspaceAccessor {
  getWorkspaceFolders(): readonly WorkspaceFolderLike[] | undefined;
  findFiles(
    includePattern: string,
    excludePattern?: string,
    maxResults?: number,
    token?: unknown
  ): Promise<readonly UriLike[]>;
  readFile(uri: UriLike): Promise<Uint8Array>;
  getOpenDocuments(): readonly OpenDocumentAccessor[];
  getConfiguration?(section: string): { get<T>(key: string): T | undefined };
}

/**
 * Discovery execution outcome status.
 */
export type WorkspaceSnapshotStatus = "success" | "partial" | "empty" | "failed" | "no-workspace";

/**
 * Structured record of an unreadable or inaccessible file encountered during snapshot creation.
 */
export interface WorkspaceSnapshotFailure {
  uri: DocumentUri;
  error: string;
}

/**
 * Result of a workspace source-snapshot operation.
 */
export interface WorkspaceSnapshotResult {
  status: WorkspaceSnapshotStatus;
  workspaceRootUris: DocumentUri[];
  documents: SourceDocument[];
  /** Configuration file snapshots (Vite config, active .env files, package.json). */
  configurationFiles?: SourceDocument[];
  /** True when one or more configuration files could not be read. */
  configurationFilesIncomplete?: boolean;
  failures: WorkspaceSnapshotFailure[];
  totalDiscovered: number;
  totalAcquired: number;
}

/**
 * Checks whether a path/URI names a workspace configuration file relevant to
 * Vite environment resolution (active `.env*` files, `vite.config.*`, `package.json`).
 */
export function isWorkspaceConfigFile(pathOrUri: string): boolean {
  const normalized = pathOrUri.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (base === "package.json") return true;
  if (/^vite\.config\.(?:[cm]?[jt]s)$/i.test(base)) return true;
  if (!base.startsWith(".env")) return false;
  const lower = base.toLowerCase();
  if (lower.endsWith(".example") || lower.endsWith(".sample") || lower.endsWith(".template")) {
    return false;
  }
  if (base === ".env" || base === ".env.local") return true;
  const remainder = base.slice(4);
  if (!remainder.startsWith(".")) return false;
  return /^[A-Za-z0-9_-]+(?:\.local)?$/.test(remainder.slice(1));
}

/**
 * Configuration options for workspace source-snapshot creation.
 */
export interface WorkspaceSnapshotOptions {
  /** Additional glob exclusion patterns beyond the defaults. */
  additionalExcludeGlobs?: string[];
  /** Whether to respect VS Code files.exclude and search.exclude settings (default true). */
  useVsCodeExcludes?: boolean;
  /** Whether to include recognized test files (overrides undrift.analysis.includeTests when provided). */
  includeTests?: boolean;
  /** Maximum number of files to discover. */
  maxResults?: number;
}

/**
 * Creates the default accessor delegating to the live vscode extension API.
 */
function createDefaultVsCodeAccessor(): WorkspaceAccessor {
  let vscode: typeof import("vscode") | undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    vscode = require("vscode");
  } catch {
    // Not running inside live VS Code extension host
  }

  return {
    getWorkspaceFolders: () => vscode?.workspace?.workspaceFolders,
    findFiles: async (include, exclude, maxResults, token) =>
      vscode
        ? vscode.workspace.findFiles(
            include,
            exclude,
            maxResults,
            token as import("vscode").CancellationToken
          )
        : [],
    readFile: async (uri) => {
      if (!vscode?.workspace?.fs) {
        throw new Error("VS Code workspace filesystem is not available.");
      }
      return vscode.workspace.fs.readFile(
        typeof uri === "string" ? vscode.Uri.parse(uri) : (uri as import("vscode").Uri)
      );
    },
    getOpenDocuments: () => vscode?.workspace?.textDocuments ?? [],
    getConfiguration: (section) =>
      vscode ? vscode.workspace.getConfiguration(section) : { get: () => undefined }
  };
}

/**
 * Provider responsible for discovering supported workspace source files and creating
 * consistent, immutable SourceDocument snapshots for downstream UNDRIFT analysis.
 */
export class WorkspaceSourceSnapshotProvider {
  private readonly accessor: WorkspaceAccessor;
  private readonly options: WorkspaceSnapshotOptions;

  constructor(accessor?: WorkspaceAccessor, options?: WorkspaceSnapshotOptions) {
    this.accessor = accessor ?? createDefaultVsCodeAccessor();
    this.options = options ?? {};
  }

  /**
   * Discovers all supported source files in the active workspace and creates an immutable snapshot.
   */
  async createSnapshot(cancellationToken?: {
    isCancellationRequested: boolean;
  }): Promise<WorkspaceSnapshotResult> {
    const folders = this.accessor.getWorkspaceFolders();

    if (!folders || folders.length === 0) {
      return {
        status: "no-workspace",
        workspaceRootUris: [],
        documents: [],
        failures: [],
        totalDiscovered: 0,
        totalAcquired: 0
      };
    }

    const workspaceRootUris = folders.map((f) => f.uri.toString());

    // Build exclusion list
    const excludePatterns = this.resolveExclusions();
    const excludeGlobString =
      excludePatterns.length === 0
        ? undefined
        : excludePatterns.length === 1
          ? excludePatterns[0]
          : `{${excludePatterns.join(",")}}`;
    const includePattern = `**/*{${SUPPORTED_EXTENSIONS.join(",")}}`;
    const configurationPatterns = ["**/.env*", "**/vite.config.*", "**/package.json"] as const;

    // 1. Discover on-disk files via workspace findFiles
    let discoveredUris: readonly UriLike[] = [];
    try {
      discoveredUris = await this.accessor.findFiles(
        includePattern,
        excludeGlobString,
        this.options.maxResults,
        cancellationToken
      );
    } catch (err) {
      return {
        status: "failed",
        workspaceRootUris,
        documents: [],
        failures: [
          {
            uri: workspaceRootUris[0] ?? "",
            error: `Workspace file discovery failed: ${err instanceof Error ? err.message : String(err)}`
          }
        ],
        totalDiscovered: 0,
        totalAcquired: 0
      };
    }

    // 1b. Discover workspace configuration files relevant to Vite environment resolution
    const configurationUris: UriLike[] = [];
    for (const pattern of configurationPatterns) {
      try {
        const found = await this.accessor.findFiles(
          pattern,
          excludeGlobString,
          undefined,
          cancellationToken
        );
        configurationUris.push(...found);
      } catch {
        // Configuration discovery failures preserve environment uncertainty elsewhere.
      }
    }

    // 2. Map open documents for buffer precedence and untracked buffer discovery
    const openDocsMap = new Map<string, OpenDocumentAccessor>();
    for (const openDoc of this.accessor.getOpenDocuments()) {
      openDocsMap.set(openDoc.uri.toString(), openDoc);
    }

    // Combine discovered URIs with any open documents inside the workspace folders
    const allCandidateUriMap = new Map<string, UriLike>();
    for (const uri of discoveredUris) {
      const uriStr = uri.toString();
      if (
        !isPathExcluded(uriStr, excludePatterns) &&
        isSupportedSourceFile(uriStr) &&
        this.isUriInWorkspaceFolders(uriStr, workspaceRootUris)
      ) {
        allCandidateUriMap.set(uriStr, uri);
      }
    }

    for (const [uriStr, openDoc] of openDocsMap.entries()) {
      if (
        isSupportedSourceFile(uriStr) &&
        !isPathExcluded(uriStr, excludePatterns) &&
        this.isUriInWorkspaceFolders(uriStr, workspaceRootUris)
      ) {
        allCandidateUriMap.set(uriStr, openDoc.uri);
      }
    }

    const totalDiscovered = allCandidateUriMap.size;
    if (totalDiscovered === 0) {
      return {
        status: "empty",
        workspaceRootUris,
        documents: [],
        configurationFiles: [],
        configurationFilesIncomplete: false,
        failures: [],
        totalDiscovered: 0,
        totalAcquired: 0
      };
    }

    // 2b. Collect configuration file candidates (deduplicated, workspace-scoped)
    const configurationUriMap = new Map<string, UriLike>();
    for (const uri of configurationUris) {
      const uriStr = uri.toString();
      if (
        isWorkspaceConfigFile(uriStr) &&
        !isPathExcluded(uriStr, excludePatterns) &&
        this.isUriInWorkspaceFolders(uriStr, workspaceRootUris)
      ) {
        configurationUriMap.set(uriStr, uri);
      }
    }
    for (const [uriStr, openDoc] of openDocsMap.entries()) {
      if (
        isWorkspaceConfigFile(uriStr) &&
        !isPathExcluded(uriStr, excludePatterns) &&
        this.isUriInWorkspaceFolders(uriStr, workspaceRootUris)
      ) {
        configurationUriMap.set(uriStr, openDoc.uri);
      }
    }

    // 3. Acquire source snapshot for each discovered file
    const documents: SourceDocument[] = [];
    const failures: WorkspaceSnapshotFailure[] = [];

    for (const [uriStr, uri] of allCandidateUriMap.entries()) {
      if (cancellationToken?.isCancellationRequested) {
        break;
      }

      const openDoc = openDocsMap.get(uriStr);

      if (openDoc) {
        // Open document buffer takes precedence over disk
        try {
          const snapshot = this.captureOpenDocument(openDoc);
          documents.push(snapshot);
        } catch (err) {
          failures.push({
            uri: uriStr,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      } else {
        // Read from workspace storage / filesystem
        try {
          const snapshot = await this.readDiskDocument(uri);
          documents.push(snapshot);
        } catch (err) {
          failures.push({
            uri: uriStr,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
    }

    // 3b. Acquire configuration file snapshots (failure preserves environment uncertainty)
    const configurationFiles: SourceDocument[] = [];
    let configurationFilesIncomplete = false;
    for (const [uriStr, uri] of configurationUriMap.entries()) {
      if (cancellationToken?.isCancellationRequested) {
        configurationFilesIncomplete = true;
        break;
      }
      try {
        const openDoc = openDocsMap.get(uriStr);
        if (openDoc) {
          configurationFiles.push(this.captureConfigurationOpenDocument(openDoc));
        } else {
          configurationFiles.push(await this.readDiskConfigurationDocument(uri));
        }
      } catch {
        configurationFilesIncomplete = true;
      }
    }

    // Determine status
    let status: WorkspaceSnapshotStatus;
    if (failures.length === 0) {
      status = "success";
    } else if (documents.length > 0) {
      status = "partial";
    } else {
      status = "failed";
    }

    return {
      status,
      workspaceRootUris,
      documents,
      configurationFiles,
      configurationFilesIncomplete,
      failures,
      totalDiscovered,
      totalAcquired: documents.length
    };
  }

  /**
   * Captures a single source-document snapshot for a specific file URI.
   */
  async captureDocument(uri: DocumentUri | UriLike): Promise<SourceDocument> {
    const uriStr = typeof uri === "string" ? uri : uri.toString();
    const uriObj: UriLike = typeof uri === "string" ? { toString: () => uriStr } : uri;

    if (!isSupportedSourceFile(uriStr)) {
      throw new Error(`File '${uriStr}' is not a supported JavaScript/TypeScript source file.`);
    }

    // Check open documents first
    for (const openDoc of this.accessor.getOpenDocuments()) {
      if (openDoc.uri.toString() === uriStr) {
        return this.captureOpenDocument(openDoc);
      }
    }

    return this.readDiskDocument(uriObj);
  }

  /**
   * Captures an open editor document snapshot with version-consistency verification.
   */
  private captureOpenDocument(openDoc: OpenDocumentAccessor): SourceDocument {
    const initialVersion = openDoc.version;
    const text = openDoc.getText();
    const finalVersion = openDoc.version;

    // Detect if document was mutated during reading
    if (initialVersion !== finalVersion) {
      throw new Error(
        `Document revision changed during snapshot creation for '${openDoc.uri.toString()}'.`
      );
    }

    const uriStr = openDoc.uri.toString();
    const languageId = openDoc.languageId || extensionToLanguageId(uriStr);
    const contentHash = computeContentHash(text);

    return {
      uri: uriStr,
      languageId,
      text,
      contentHash,
      documentVersion: initialVersion,
      isDirty: openDoc.isDirty,
      isTestFile: isTestSourceFile(uriStr)
    };
  }

  /**
   * Captures an open configuration document buffer with version-consistency verification.
   */
  private captureConfigurationOpenDocument(openDoc: OpenDocumentAccessor): SourceDocument {
    const initialVersion = openDoc.version;
    const text = openDoc.getText();
    if (initialVersion !== openDoc.version) {
      throw new Error(
        `Configuration document revision changed during snapshot creation for '${openDoc.uri.toString()}'.`
      );
    }
    const uriStr = openDoc.uri.toString();
    return {
      uri: uriStr,
      languageId: "plaintext",
      text,
      contentHash: computeContentHash(text),
      documentVersion: initialVersion,
      isDirty: openDoc.isDirty,
      isTestFile: false
    };
  }

  /**
   * Reads a configuration file from workspace storage and builds an immutable snapshot.
   */
  private async readDiskConfigurationDocument(uri: UriLike): Promise<SourceDocument> {
    const uriStr = uri.toString();
    const bytes = await this.accessor.readFile(uri);
    const text = Buffer.from(bytes).toString("utf8");
    return {
      uri: uriStr,
      languageId: "plaintext",
      text,
      contentHash: computeContentHash(text),
      documentVersion: undefined,
      isDirty: false,
      isTestFile: false
    };
  }

  /**
   * Reads a file from workspace storage and builds an immutable SourceDocument snapshot.
   */
  private async readDiskDocument(uri: UriLike): Promise<SourceDocument> {
    const uriStr = uri.toString();
    const bytes = await this.accessor.readFile(uri);
    const text = Buffer.from(bytes).toString("utf8");
    const languageId = extensionToLanguageId(uriStr);
    const contentHash = computeContentHash(text);

    return {
      uri: uriStr,
      languageId,
      text,
      contentHash,
      documentVersion: undefined,
      isDirty: false,
      isTestFile: isTestSourceFile(uriStr)
    };
  }

  /**
   * Resolves whether recognized test files should be included in workspace analysis.
   */
  private resolveIncludeTests(): boolean {
    if (typeof this.options.includeTests === "boolean") {
      return this.options.includeTests;
    }
    if (this.accessor.getConfiguration) {
      try {
        const analysisConfig = this.accessor.getConfiguration("undrift.analysis");
        const configured = analysisConfig.get<boolean>("includeTests");
        if (typeof configured === "boolean") {
          return configured;
        }
      } catch {
        // Fall back safely to default false
      }
    }
    return false;
  }

  /**
   * Combines default exclusions, options, and VS Code user settings.
   */
  private resolveExclusions(): string[] {
    const exclusions = new Set<string>(DEFAULT_EXCLUDE_GLOBS);

    if (!this.resolveIncludeTests()) {
      for (const pattern of DEFAULT_TEST_FILE_EXCLUDE_GLOBS) {
        exclusions.add(pattern);
      }
    }

    if (this.options.additionalExcludeGlobs) {
      for (const pattern of this.options.additionalExcludeGlobs) {
        exclusions.add(pattern);
      }
    }

    if (this.options.useVsCodeExcludes !== false && this.accessor.getConfiguration) {
      try {
        const filesConfig = this.accessor.getConfiguration("files");
        const filesExclude = filesConfig.get<Record<string, boolean>>("exclude");
        if (filesExclude) {
          for (const [pattern, enabled] of Object.entries(filesExclude)) {
            if (enabled) {
              exclusions.add(pattern);
            }
          }
        }

        const searchConfig = this.accessor.getConfiguration("search");
        const searchExclude = searchConfig.get<Record<string, boolean>>("exclude");
        if (searchExclude) {
          for (const [pattern, enabled] of Object.entries(searchExclude)) {
            if (enabled) {
              exclusions.add(pattern);
            }
          }
        }
      } catch {
        // Fall back gracefully if configuration cannot be inspected
      }
    }

    return Array.from(exclusions);
  }

  /**
   * Checks whether a URI belongs to one of the opened workspace folders.
   */
  private isUriInWorkspaceFolders(uriStr: string, rootUris: readonly string[]): boolean {
    return rootUris.some((root) => {
      const normalizedRoot = root.endsWith("/") ? root : root + "/";
      return uriStr.startsWith(normalizedRoot) || uriStr === root;
    });
  }
}
