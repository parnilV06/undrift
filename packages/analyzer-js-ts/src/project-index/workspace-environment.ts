// Workspace-aware Vite environment file resolution.
// Resolves Vite project configuration (envDir, root, envPrefix, mode), parses active
// dotenv files without executing configuration code, and answers environment lookups
// with explicit present / absent / unknown semantics.
// Environment values are never included in diagnostics, messages, or summaries.

import type {
  DocumentUri,
  EvidenceRef,
  SourceDocument,
  WorkspaceEnvironmentProjectSummary,
  WorkspaceEnvironmentSummary
} from "@undrift/core";

export interface WorkspaceEnvironmentInput {
  readonly configurationFiles: readonly SourceDocument[];
  readonly workspaceRootUris?: readonly string[];
  readonly modeOverride?: string;
  readonly processEnvOverrides?: Readonly<Record<string, string>>;
  readonly configurationFilesIncomplete?: boolean;
}

export type EnvLookupResolution =
  | {
      readonly status: "present";
      readonly variable: string;
      readonly value: string;
      readonly evidence: readonly EvidenceRef[];
      readonly source?: string;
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

const VITE_CONFIG_FILENAME = /^vite\.config\.(?:[cm]?[jt]s)$/i;
const ENV_TEMPLATE_SUFFIXES = [".example", ".sample", ".template"] as const;

function toPosix(input: string): string {
  return input.replace(/\\/g, "/").replace(/\/+/g, "/");
}

export function uriToWorkspacePath(uri: string): string {
  let value = uri;
  if (/^file:\/\//i.test(value)) {
    value = value.replace(/^file:\/\//i, "");
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep the original URI-derived path when decoding fails.
    }
    if (/^\/[A-Za-z]:\//.test(value)) {
      value = value.slice(1);
    }
  }
  return normalizePosixPath(value);
}

function normalizePosixPath(input: string): string {
  const unified = input.replace(/\\/g, "/");
  const driveMatch = /^[A-Za-z]:\//.exec(unified);
  const isAbsoluteUnix = unified.startsWith("/");
  const prefix = driveMatch ? `${driveMatch[0].replace(/\/$/, "")}/` : isAbsoluteUnix ? "/" : "";
  const rest = driveMatch
    ? unified.slice(driveMatch[0].length)
    : isAbsoluteUnix
      ? unified.slice(1)
      : unified;
  const parts: string[] = [];
  for (const segment of rest.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!prefix) {
        parts.push("..");
      }
      continue;
    }
    parts.push(segment);
  }
  return prefix + parts.join("/");
}

function dirnamePosix(path: string): string {
  const normalized = normalizePosixPath(path);
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return normalized;
  if (idx === 0) return "/";
  const dir = normalized.slice(0, idx);
  return /^[A-Za-z]:$/.test(dir) ? `${dir}/` : dir;
}

function basenamePosix(path: string): string {
  const normalized = normalizePosixPath(path);
  const idx = normalized.lastIndexOf("/");
  return idx < 0 ? normalized : normalized.slice(idx + 1);
}

function joinPosix(baseDir: string, relative: string): string {
  return normalizePosixPath(`${baseDir.replace(/\/+$/, "")}/${relative}`);
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:\//.test(path);
}

function resolvePathAgainst(baseDir: string, target: string): string {
  if (isAbsolutePath(target)) {
    return normalizePosixPath(target);
  }
  return joinPosix(baseDir, target);
}

function isPathInside(path: string, parent: string): boolean {
  const normalizedPath = normalizePosixPath(path);
  const normalizedParent = normalizePosixPath(parent).replace(/\/+$/, "");
  if (normalizedPath === normalizedParent) return true;
  const caseInsensitive = /^[A-Za-z]:\//.test(normalizedPath) || /^[A-Za-z]:\//.test(normalizedParent);
  if (caseInsensitive) {
    const p = normalizedPath.toLowerCase();
    const parentLower = normalizedParent.toLowerCase();
    return p === parentLower || p.startsWith(`${parentLower}/`);
  }
  return normalizedPath.startsWith(`${normalizedParent}/`);
}

export function isViteConfigFileName(fileName: string): boolean {
  return VITE_CONFIG_FILENAME.test(fileName);
}

export function isActiveEnvFileName(fileName: string): boolean {
  if (!fileName.startsWith(".env")) return false;
  if (ENV_TEMPLATE_SUFFIXES.some((suffix) => fileName.toLowerCase().endsWith(suffix))) {
    return false;
  }
  if (fileName === ".env" || fileName === ".env.local") return true;
  const remainder = fileName.slice(4);
  if (!remainder.startsWith(".")) return false;
  const token = remainder.slice(1);
  return /^[A-Za-z0-9_-]+(?:\.local)?$/.test(token);
}

/**
 * Checks whether a path/URI names a configuration file relevant to UNDRIFT's
 * workspace environment resolution (Vite config, active `.env*`, `package.json`).
 */
export function isWorkspaceConfigurationFile(pathOrUri: string): boolean {
  const base = basenamePosix(pathOrUri);
  return isViteConfigFileName(base) || isActiveEnvFileName(base) || base === "package.json";
}

/**
 * Dotenv-compatible parser (state-machine based, not regex-only) supporting comments,
 * optional `export`, single/double/backtick quoted values, escapes, multiline quoted
 * values, inline comments, and whitespace trimming.
 */
export function parseDotenvContent(text: string): Map<string, string> {
  const result = new Map<string, string>();
  const len = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;

  while (i < len) {
    while (i < len && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) {
      i++;
    }
    if (i >= len) break;
    if (text[i] === "#") {
      while (i < len && text[i] !== "\n") i++;
      continue;
    }

    if (text.startsWith("export", i) && /\s/.test(text[i + 6] ?? "")) {
      let j = i + 6;
      while (j < len && (text[j] === " " || text[j] === "\t")) j++;
      if (j < len && text[j] !== "\n" && text[j] !== "\r" && text[j] !== "#") {
        i = j;
      }
    }

    const keyStart = i;
    while (
      i < len &&
      text[i] !== "=" &&
      text[i] !== "\n" &&
      text[i] !== "\r" &&
      text[i] !== "#"
    ) {
      i++;
    }
    if (i >= len || text[i] !== "=") {
      while (i < len && text[i] !== "\n") i++;
      continue;
    }
    const rawKey = text.slice(keyStart, i).trim();
    i++;
    while (i < len && (text[i] === " " || text[i] === "\t")) i++;
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(rawKey)) {
      while (i < len && text[i] !== "\n") i++;
      continue;
    }

    let value = "";
    const quote = text[i];
    if (quote === '"' || quote === "'" || quote === "`") {
      i++;
      while (i < len) {
        const ch = text[i];
        if (ch === "\\" && quote !== "'" && i + 1 < len) {
          const next = text[i + 1];
          switch (next) {
            case "n":
              value += "\n";
              break;
            case "r":
              value += "\r";
              break;
            case "t":
              value += "\t";
              break;
            case "\\":
              value += "\\";
              break;
            case '"':
              value += '"';
              break;
            case "'":
              value += "'";
              break;
            case "`":
              value += "`";
              break;
            default:
              value += `\\${next}`;
          }
          i += 2;
          continue;
        }
        if (ch === quote) {
          i++;
          break;
        }
        value += ch;
        i++;
      }
      while (i < len && text[i] !== "\n") i++;
    } else {
      let end = i;
      while (end < len && text[end] !== "\n" && text[end] !== "\r") end++;
      let raw = text.slice(i, end);
      let cut = -1;
      for (let k = 0; k < raw.length; k++) {
        if (raw[k] === "\\" && k + 1 < raw.length) {
          k++;
          continue;
        }
        if (raw[k] === "#") {
          cut = k;
          break;
        }
      }
      if (cut >= 0) raw = raw.slice(0, cut);
      value = raw.replace(/\\#/g, "#").trim();
      i = end;
    }

    result.set(rawKey, value);
  }

  return result;
}

/**
 * Expands dotenv variable references (`${VAR}`, `${VAR:-default}`, `$VAR`) using parsed
 * values and explicitly supplied process environment values. Missing references expand
 * to an empty string, matching dotenv-expand behavior. Cycles resolve to an empty string.
 */
export function expandEnvValues(
  raw: ReadonlyMap<string, string>,
  processEnv: Readonly<Record<string, string>> = {}
): Map<string, string> {
  const lookup = (key: string, stack: Set<string>): string | undefined => {
    if (Object.prototype.hasOwnProperty.call(processEnv, key)) {
      return processEnv[key];
    }
    if (!raw.has(key)) return undefined;
    if (stack.has(key)) return "";
    stack.add(key);
    const expanded = expandText(raw.get(key) ?? "", stack);
    stack.delete(key);
    return expanded;
  };

  const expandText = (input: string, stack: Set<string>): string => {
    let out = "";
    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (ch === "\\" && input[i + 1] === "$") {
        out += "$";
        i++;
        continue;
      }
      if (ch !== "$") {
        out += ch;
        continue;
      }
      if (input[i + 1] === "{") {
        const end = input.indexOf("}", i + 2);
        if (end < 0) {
          out += ch;
          continue;
        }
        const inner = input.slice(i + 2, end);
        const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-)([\s\S]*))?$/.exec(inner.trim());
        if (!match) {
          out += input.slice(i, end + 1);
          i = end;
          continue;
        }
        const key = match[1];
        const operator = match[2];
        const fallback = match[3] ?? "";
        const resolved = lookup(key, stack);
        if (resolved === undefined) {
          out += operator ? fallback : "";
        } else if (resolved === "" && operator === ":-") {
          out += fallback;
        } else {
          out += resolved;
        }
        i = end;
        continue;
      }
      const shorthand = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(input.slice(i));
      if (shorthand) {
        const resolved = lookup(shorthand[1], stack);
        out += resolved ?? "";
        i += shorthand[0].length - 1;
        continue;
      }
      out += ch;
    }
    return out;
  };

  const expanded = new Map<string, string>();
  for (const [key, value] of raw) {
    expanded.set(key, expandText(value, new Set([key])));
  }
  return expanded;
}

function stripCommentsPreserveStrings(text: string): string {
  let out = "";
  let quote: string | undefined;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && quote !== "'" && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = undefined;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      out += "  ";
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        out += text[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < text.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readObjectPropertyExpression(text: string, propertyName: string): string | undefined {
  const pattern = new RegExp(
    `(?:^|[,{\\s])["']?${escapeRegExp(propertyName)}["']?\\s*:`,
    "g"
  );
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    let idx = match.index + match[0].length;
    while (idx < text.length && /\s/.test(text[idx])) idx++;
    let depthParen = 0;
    let depthBracket = 0;
    let depthBrace = 0;
    let quote: string | undefined;
    let expression = "";
    while (idx < text.length) {
      const ch = text[idx];
      if (quote) {
        expression += ch;
        if (ch === "\\" && quote !== "'" && idx + 1 < text.length) {
          expression += text[idx + 1];
          idx += 2;
          continue;
        }
        if (ch === quote) quote = undefined;
        idx++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        expression += ch;
        idx++;
        continue;
      }
      if (ch === "(") depthParen++;
      else if (ch === ")") depthParen--;
      else if (ch === "[") depthBracket++;
      else if (ch === "]") depthBracket--;
      else if (ch === "{") depthBrace++;
      else if (ch === "}") {
        if (depthBrace === 0 && depthParen === 0 && depthBracket === 0) {
          break;
        }
        depthBrace--;
      }
      if (
        depthParen === 0 &&
        depthBracket === 0 &&
        depthBrace === 0 &&
        (ch === "," || ch === "\n" || ch === "\r")
      ) {
        break;
      }
      expression += ch;
      idx++;
    }
    const trimmed = expression.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function splitTopLevelArguments(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: string | undefined;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote !== "'" && i + 1 < input.length) {
        current += input[i + 1];
        i++;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen--;
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket--;
    else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace--;
    if (ch === "," && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      args.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) args.push(current.trim());
  return args;
}

function unquoteLiteral(expr: string): string | undefined {
  const trimmed = expr.trim();
  if (trimmed.length < 2) return undefined;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (first !== last || (first !== '"' && first !== "'" && first !== "`")) {
    return undefined;
  }
  const body = trimmed.slice(1, -1);
  if (first === "`" && body.includes("${")) return undefined;
  return body;
}

type StaticPathEvaluation =
  | { readonly state: "resolved"; readonly path: string }
  | { readonly state: "unresolvable"; readonly reason: string };

function evaluateStaticPathExpression(
  rawExpr: string | undefined,
  configDir: string,
  configFileName: string,
  propertyName: string
): StaticPathEvaluation {
  if (!rawExpr) {
    return { state: "resolved", path: configDir };
  }
  const expr = rawExpr.trim();
  const literal = unquoteLiteral(expr);
  if (literal !== undefined) {
    return { state: "resolved", path: resolvePathAgainst(configDir, literal) };
  }

  const urlMatch =
    /^(?:fileURLToPath\s*\(\s*)?new\s+URL\s*\(\s*(['"`])([\s\S]*?)\1\s*,\s*import\.meta\.url\s*\)\s*\)?$/.exec(
      expr
    );
  if (urlMatch) {
    const relative = urlMatch[2];
    if (relative.includes("${")) {
      return {
        state: "unresolvable",
        reason: `Vite ${propertyName} expression in ${configFileName} uses dynamic URL construction`
      };
    }
    return { state: "resolved", path: resolvePathAgainst(configDir, relative) };
  }

  const callMatch = /^(?:(?:node:)?path\.)?(resolve|join)\s*\(([\s\S]+)\)$/.exec(expr);
  if (callMatch) {
    const args = splitTopLevelArguments(callMatch[2]);
    if (args.length === 0) {
      return {
        state: "unresolvable",
        reason: `Vite ${propertyName} call in ${configFileName} has no arguments`
      };
    }
    let current = configDir;
    let started = false;
    for (const arg of args) {
      const trimmedArg = arg.trim();
      if (/^(?:__dirname|import\.meta\.dirname)$/.test(trimmedArg)) {
        current = configDir;
        started = true;
        continue;
      }
      if (/^(?:process\.cwd\s*\(\s*\)|import\.meta\.url|__filename)$/.test(trimmedArg)) {
        return {
          state: "unresolvable",
          reason: `Vite ${propertyName} expression in ${configFileName} depends on process/runtime location (${trimmedArg})`
        };
      }
      const argLiteral = unquoteLiteral(trimmedArg);
      if (argLiteral === undefined) {
        return {
          state: "unresolvable",
          reason: `Vite ${propertyName} expression in ${configFileName} is not statically resolvable`
        };
      }
      if (isAbsolutePath(argLiteral)) {
        current = normalizePosixPath(argLiteral);
      } else if (!started) {
        current = resolvePathAgainst(configDir, argLiteral);
      } else {
        current = joinPosix(current, argLiteral);
      }
      started = true;
    }
    return { state: "resolved", path: current };
  }

  return {
    state: "unresolvable",
    reason: `Vite ${propertyName} expression in ${configFileName} is not statically resolvable`
  };
}

function evaluateEnvPrefix(
  rawExpr: string | undefined,
  configFileName: string
):
  | { readonly state: "resolved"; readonly prefixes: string[] }
  | { readonly state: "unresolvable"; readonly reason: string } {
  if (!rawExpr) {
    return { state: "resolved", prefixes: ["VITE_"] };
  }
  const expr = rawExpr.trim();
  const literal = unquoteLiteral(expr);
  if (literal !== undefined) {
    return { state: "resolved", prefixes: [literal] };
  }
  if (expr.startsWith("[") && expr.endsWith("]")) {
    const inner = expr.slice(1, -1).trim();
    if (!inner) return { state: "resolved", prefixes: [] };
    const items = splitTopLevelArguments(inner);
    const prefixes: string[] = [];
    for (const item of items) {
      const itemLiteral = unquoteLiteral(item);
      if (itemLiteral === undefined) {
        return {
          state: "unresolvable",
          reason: `Vite envPrefix in ${configFileName} contains a non-static entry`
        };
      }
      prefixes.push(itemLiteral);
    }
    return { state: "resolved", prefixes };
  }
  return {
    state: "unresolvable",
    reason: `Vite envPrefix in ${configFileName} is not statically resolvable`
  };
}

interface ModeResolution {
  readonly state: "resolved" | "ambiguous";
  readonly mode?: string;
  readonly candidates?: readonly string[];
  readonly source: string;
  readonly reason?: string;
  readonly explicit: boolean;
}

function extractViteScriptInfo(command: string): { invokesVite: boolean; modes: string[] } {
  const invokesVite = /\bvite\b/.test(command);
  if (!invokesVite) return { invokesVite: false, modes: [] };
  const modes: string[] = [];
  const pattern = /--mode(?:=|\s+)(["']?)([A-Za-z0-9_-]+)\1/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(command)) !== null) {
    modes.push(match[2]);
  }
  return { invokesVite: true, modes };
}

function resolveModeFromScripts(
  packageJsonText: string | undefined,
  packageJsonName: string | undefined
): ModeResolution | undefined {
  if (!packageJsonText) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJsonText);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const scripts = (parsed as { scripts?: unknown }).scripts;
  if (!scripts || typeof scripts !== "object") return undefined;

  const entries = Object.entries(scripts as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string"
  );
  const devScripts: Array<{ name: string; modes: string[] }> = [];
  const buildScripts: Array<{ name: string; modes: string[] }> = [];

  for (const [name, command] of entries) {
    const info = extractViteScriptInfo(command);
    if (!info.invokesVite) continue;
    if (/^(?:dev|start|serve)(?:[:_-]|$)/i.test(name)) {
      devScripts.push({ name, modes: info.modes });
    } else if (/^(?:build|preview)(?:[:_-]|$)/i.test(name)) {
      buildScripts.push({ name, modes: info.modes });
    }
  }

  const evaluateSet = (
    scriptsList: Array<{ name: string; modes: string[] }>,
    implicitDefault: string
  ): ModeResolution | undefined => {
    if (scriptsList.length === 0) return undefined;
    const candidates = new Set<string>();
    let allImplicit = true;
    for (const script of scriptsList) {
      if (script.modes.length === 0) {
        candidates.add(implicitDefault);
      } else {
        allImplicit = false;
        for (const mode of script.modes) candidates.add(mode);
      }
    }
    const list = Array.from(candidates);
    if (list.length === 1) {
      return {
        state: "resolved",
        mode: list[0],
        source:
          list[0] === implicitDefault && allImplicit
            ? `${implicitDefault} (Vite ${scriptsList[0].name} script default in ${packageJsonName ?? "package.json"})`
            : `package script (${packageJsonName ?? "package.json"})`,
        explicit: !allImplicit
      };
    }
    return {
      state: "ambiguous",
      candidates: list,
      source: `package scripts in ${packageJsonName ?? "package.json"}`,
      reason: `Vite mode is ambiguous across package scripts (${list.join(", ")})`,
      explicit: true
    };
  };

  const devResolution = evaluateSet(devScripts, "development");
  if (devResolution) return devResolution;
  const buildResolution = evaluateSet(buildScripts, "production");
  if (buildResolution) return buildResolution;
  return undefined;
}

function parseEnvFileSources(
  files: ReadonlyArray<{ fileName: string; uri: DocumentUri; text: string }>
): Map<string, { value: string; source: string; uri: DocumentUri }> {
  const merged = new Map<string, { value: string; source: string; uri: DocumentUri }>();
  for (const file of files) {
    const parsed = parseDotenvContent(file.text);
    for (const [key, value] of parsed) {
      merged.set(key, { value, source: file.fileName, uri: file.uri });
    }
  }
  return merged;
}

interface ProjectEnvironmentRecord {
  readonly summary: WorkspaceEnvironmentProjectSummary;
  readonly configUri: DocumentUri;
  readonly configDir: string;
  readonly exposed: ReadonlyMap<string, { value: string; source: string; uri: DocumentUri }>;
  readonly prefixes: readonly string[];
  readonly mode?: string;
  readonly unavailableReason?: string;
}

function emptySpan(uri: DocumentUri): SourceSpanLike {
  return {
    uri,
    range: { start: 0, end: 0 },
    start: { line: 0, character: 0 },
    end: { line: 0, character: 0 }
  };
}

type SourceSpanLike = NonNullable<EvidenceRef["source"]>;

function makeConfigEvidence(
  idSuffix: string,
  uri: DocumentUri,
  description: string,
  strength: EvidenceRef["strength"] = "resolved"
): EvidenceRef {
  return {
    id: `ev-workspace-env-${idSuffix}`,
    kind: "project-configuration",
    strength,
    source: emptySpan(uri),
    description
  };
}

/**
 * Workspace-scoped resolver for Vite environment configurations.
 * Parses configuration files once per analysis request and caches project maps.
 */
export class WorkspaceEnvironmentResolver {
  private readonly projects: ProjectEnvironmentRecord[] = [];
  private readonly workspaceRootUris: readonly string[];
  private readonly configurationFilesIncomplete: boolean;
  private readonly processEnvOverrides: Readonly<Record<string, string>>;

  constructor(input: WorkspaceEnvironmentInput) {
    this.workspaceRootUris = input.workspaceRootUris ?? [];
    this.configurationFilesIncomplete = input.configurationFilesIncomplete === true;
    this.processEnvOverrides = input.processEnvOverrides ?? {};

    const byPath = new Map<string, SourceDocument>();
    const byLowerPath = new Map<string, SourceDocument>();
    for (const file of input.configurationFiles) {
      const path = uriToWorkspacePath(file.uri);
      byPath.set(path, file);
      byLowerPath.set(path.toLowerCase(), file);
    }
    const findConfigFile = (path: string): SourceDocument | undefined =>
      byPath.get(path) ?? byLowerPath.get(path.toLowerCase());

    const viteConfigFiles: Array<{ file: SourceDocument; path: string }> = [];
    for (const file of input.configurationFiles) {
      const path = uriToWorkspacePath(file.uri);
      if (isViteConfigFileName(basenamePosix(path))) {
        viteConfigFiles.push({ file, path });
      }
    }
    viteConfigFiles.sort((a, b) => a.path.localeCompare(b.path));

    const packageJsonFiles: Array<{ file: SourceDocument; path: string; dir: string }> = [];
    for (const file of input.configurationFiles) {
      const path = uriToWorkspacePath(file.uri);
      if (basenamePosix(path) === "package.json") {
        packageJsonFiles.push({ file, path, dir: dirnamePosix(path) });
      }
    }

    for (const { file: configFile, path: configPath } of viteConfigFiles) {
      const configDir = dirnamePosix(configPath);
      const configFileName = basenamePosix(configPath);
      const stripped = stripCommentsPreserveStrings(configFile.text);

      const rootExpr = readObjectPropertyExpression(stripped, "root");
      const rootEvaluation = evaluateStaticPathExpression(rootExpr, configDir, configFileName, "root");
      const projectRoot = rootEvaluation.state === "resolved" ? rootEvaluation.path : configDir;

      const envDirExpr = readObjectPropertyExpression(stripped, "envDir");
      let envDir: string | undefined;
      let envDirState: WorkspaceEnvironmentProjectSummary["envDirState"] = "resolved";
      let limitation: string | undefined;

      if (envDirExpr === undefined) {
        envDir = projectRoot;
      } else {
        const envDirEvaluation = evaluateStaticPathExpression(
          envDirExpr,
          projectRoot,
          configFileName,
          "envDir"
        );
        if (envDirEvaluation.state === "resolved") {
          envDir = envDirEvaluation.path;
        } else {
          envDirState = "unresolvable";
          limitation = envDirEvaluation.reason;
        }
      }

      if (envDirState === "resolved" && envDir && this.workspaceRootUris.length > 0) {
        const withinWorkspace = this.workspaceRootUris.some((rootUri) =>
          isPathInside(envDir as string, uriToWorkspacePath(rootUri))
        );
        if (!withinWorkspace) {
          envDirState = "outside-workspace";
          limitation = `Vite envDir for ${configFileName} resolves outside the workspace roots; environment files were not discovered`;
        }
      }

      const envPrefixExpr = readObjectPropertyExpression(stripped, "envPrefix");
      const envPrefixEvaluation = evaluateEnvPrefix(envPrefixExpr, configFileName);

      // Explicit mode selection (analysis request/config) takes precedence.
      let modeResolution: ModeResolution;
      if (input.modeOverride && typeof input.modeOverride === "string") {
        const normalizedMode = input.modeOverride.trim();
        if (/^[A-Za-z0-9_-]+$/.test(normalizedMode)) {
          modeResolution = {
            state: "resolved",
            mode: normalizedMode,
            source: "explicit analysis configuration",
            explicit: true
          };
        } else {
          modeResolution = {
            state: "ambiguous",
            candidates: [],
            source: "explicit analysis configuration",
            reason: "Explicit Vite analysis mode is not a valid mode identifier",
            explicit: true
          };
        }
      } else {
        const candidatePackages = packageJsonFiles
          .filter((pkg) => isPathInside(configDir, pkg.dir))
          .sort((a, b) => b.dir.length - a.dir.length);
        const nearestPackage = candidatePackages[0];
        const scriptResolution = resolveModeFromScripts(
          nearestPackage?.file.text,
          nearestPackage ? basenamePosix(nearestPackage.path) : undefined
        );
        modeResolution = scriptResolution ?? {
          state: "resolved",
          mode: "development",
          source: "default IDE analysis target",
          explicit: false
        };
      }

      if (envDirState !== "resolved" || envPrefixEvaluation.state !== "resolved") {
        const reason =
          limitation ??
          (envPrefixEvaluation.state === "unresolvable"
            ? envPrefixEvaluation.reason
            : `Vite environment configuration for ${configFileName} could not be resolved statically`);
        this.projects.push({
          summary: {
            configUri: configFile.uri,
            configDir,
            ...(envDir ? { envDir } : {}),
            envDirState,
            ...(envPrefixEvaluation.state === "resolved"
              ? { envPrefix: envPrefixEvaluation.prefixes, envPrefixState: "resolved" as const }
              : { envPrefixState: "unresolvable" as const }),
            ...(modeResolution.mode ? { mode: modeResolution.mode } : {}),
            modeState: modeResolution.state,
            modeSource: modeResolution.source,
            state: "unknown",
            loadedFiles: [],
            limitation: reason
          },
          configUri: configFile.uri,
          configDir,
          exposed: new Map(),
          prefixes: [],
          unavailableReason: reason
        });
        continue;
      }

      if (modeResolution.state !== "resolved" || !modeResolution.mode) {
        const reason =
          modeResolution.reason ??
          `Vite mode for ${configFileName} is ambiguous and cannot be combined`;
        this.projects.push({
          summary: {
            configUri: configFile.uri,
            configDir,
            envDir,
            envDirState,
            envPrefix: envPrefixEvaluation.prefixes,
            envPrefixState: "resolved",
            modeState: "ambiguous",
            modeSource: modeResolution.source,
            state: "unknown",
            loadedFiles: [],
            limitation: reason
          },
          configUri: configFile.uri,
          configDir,
          exposed: new Map(),
          prefixes: envPrefixEvaluation.prefixes,
          unavailableReason: reason
        });
        continue;
      }

      if (this.configurationFilesIncomplete) {
        const reason =
          "Workspace configuration files were not fully acquired; environment absence cannot be established";
        this.projects.push({
          summary: {
            configUri: configFile.uri,
            configDir,
            envDir,
            envDirState,
            envPrefix: envPrefixEvaluation.prefixes,
            envPrefixState: "resolved",
            mode: modeResolution.mode,
            modeState: "resolved",
            modeSource: modeResolution.source,
            state: "unknown",
            loadedFiles: [],
            limitation: reason
          },
          configUri: configFile.uri,
          configDir,
          exposed: new Map(),
          prefixes: envPrefixEvaluation.prefixes,
          mode: modeResolution.mode,
          unavailableReason: reason
        });
        continue;
      }

      const mode = modeResolution.mode;
      const envDirPath = envDir ?? projectRoot;
      const candidateNames = [".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`];
      const loadedFiles: Array<{ fileName: string; uri: DocumentUri; text: string }> = [];
      for (const fileName of candidateNames) {
        const expectedPath = joinPosix(envDirPath, fileName);
        const found = findConfigFile(expectedPath);
        if (found) {
          loadedFiles.push({ fileName, uri: found.uri, text: found.text });
        }
      }

      // Parse in Vite order: later entries override earlier ones.
      const merged = parseEnvFileSources(loadedFiles);
      const raw = new Map<string, string>();
      for (const [key, entry] of merged) raw.set(key, entry.value);

      const processEnv = input.processEnvOverrides ?? {};
      const expanded = expandEnvValues(raw, processEnv);
      const prefixes = envPrefixEvaluation.prefixes;
      const exposed = new Map<string, { value: string; source: string; uri: DocumentUri }>();

      for (const [key, value] of expanded) {
        if (!prefixes.some((prefix) => key.startsWith(prefix))) continue;
        const origin = merged.get(key);
        exposed.set(key, {
          value,
          source: origin?.source ?? basenamePosix(configPath),
          uri: origin?.uri ?? configFile.uri
        });
      }

      for (const [key, value] of Object.entries(processEnv)) {
        if (!prefixes.some((prefix) => key.startsWith(prefix))) continue;
        exposed.set(key, {
          value: String(value),
          source: "explicit process environment",
          uri: configFile.uri
        });
      }

      this.projects.push({
        summary: {
          configUri: configFile.uri,
          configDir,
          envDir,
          envDirState,
          envPrefix: prefixes,
          envPrefixState: "resolved",
          mode,
          modeState: "resolved",
          modeSource: modeResolution.source,
          state: "loaded",
          loadedFiles: loadedFiles.map((file) => file.fileName)
        },
        configUri: configFile.uri,
        configDir,
        exposed,
        prefixes,
        mode
      });
    }
  }

  /**
   * Finds the Vite project covering a source document URI. Chooses the nearest enclosing
   * Vite config directory; if the workspace has exactly one project, source files outside
   * that directory (for example shared modules) are attributed to it.
   */
  getProjectForDocument(documentUri: DocumentUri): ProjectEnvironmentRecord | undefined {
    if (this.projects.length === 0) return undefined;
    const docPath = uriToWorkspacePath(documentUri);
    const containing = this.projects
      .filter((project) => isPathInside(docPath, project.configDir))
      .sort((a, b) => b.configDir.length - a.configDir.length);
    if (containing.length > 0) return containing[0];
    if (this.projects.length === 1) {
      return this.projects[0];
    }
    return undefined;
  }

  private getProjectForLookup(
    documentUri: DocumentUri,
    variable?: string
  ): { project?: ProjectEnvironmentRecord; unknown?: { reason: string } } {
    if (this.projects.length === 0) {
      return {
        unknown: {
          reason:
            "No Vite project configuration is available in the workspace; environment files are not loaded"
        }
      };
    }
    const project = this.getProjectForDocument(documentUri);
    if (!project) {
      return {
        unknown: {
          reason: `Source document is not covered by a single Vite project configuration${variable ? ` for '${variable}'` : ""}`
        }
      };
    }
    if (project.unavailableReason) {
      return { project, unknown: { reason: project.unavailableReason } };
    }
    return { project };
  }

  resolveImportMetaEnv(variable: string, documentUri: DocumentUri): EnvLookupResolution {
    const { project, unknown } = this.getProjectForLookup(documentUri, variable);
    if (unknown || !project) {
      const configUri = project?.configUri ?? this.projects[0]?.configUri;
      return {
        status: "unknown",
        variable,
        reason: unknown?.reason ?? "Workspace Vite environment is unavailable",
        evidence: configUri
          ? [
              makeConfigEvidence(
                `unknown-${variable}`,
                configUri,
                `Vite environment lookup for '${variable}' is unresolved: ${unknown?.reason ?? "environment unavailable"}`,
                "unknown"
              )
            ]
          : []
      };
    }

    if (!project.prefixes.some((prefix) => variable.startsWith(prefix))) {
      return {
        status: "absent",
        variable,
        reason: `Variable '${variable}' does not match the configured Vite envPrefix and is not exposed through import.meta.env`,
        evidence: [
          makeConfigEvidence(
            `absent-prefix-${variable}`,
            project.configUri,
            `Variable '${variable}' is not exposed by Vite envPrefix in mode '${project.mode ?? "unknown"}'`
          )
        ]
      };
    }

    const entry = project.exposed.get(variable);
    if (entry) {
      return {
        status: "present",
        variable,
        value: entry.value,
        source: entry.source,
        evidence: [
          makeConfigEvidence(
            `present-${variable}-${project.mode ?? ""}`,
            entry.uri,
            `Resolved environment variable '${variable}' from ${entry.source} (Vite mode '${project.mode ?? "unknown"}')`
          )
        ]
      };
    }

    return {
      status: "absent",
      variable,
      reason: `Variable '${variable}' is not defined in the selected Vite environment (mode '${project.mode ?? "unknown"}', files: ${project.summary.loadedFiles.join(", ") || "none"})`,
      evidence: [
        makeConfigEvidence(
          `absent-${variable}-${project.mode ?? ""}`,
          project.configUri,
          `Variable '${variable}' is absent from the selected Vite environment (mode '${project.mode ?? "unknown"}', loaded files: ${project.summary.loadedFiles.join(", ") || "none"})`
        )
      ]
    };
  }

  resolveProcessEnv(variable: string, documentUri: DocumentUri): EnvLookupResolution {
    const { project } = this.getProjectForLookup(documentUri, variable);
    const override = Object.prototype.hasOwnProperty.call(this.processEnvOverrides, variable)
      ? this.processEnvOverrides[variable]
      : undefined;
    if (override !== undefined) {
      const configUri = project?.configUri ?? this.projects[0]?.configUri ?? documentUri;
      return {
        status: "present",
        variable,
        value: override,
        source: "explicit process environment",
        evidence: [
          makeConfigEvidence(
            `process-override-${variable}`,
            configUri,
            `Resolved process environment variable '${variable}' from explicit analysis environment input`
          )
        ]
      };
    }
    const configUri = project?.configUri ?? this.projects[0]?.configUri;
    return {
      status: "unknown",
      variable,
      reason: `Process environment variable '${variable}' belongs to the external Vite process environment, which is not available to analysis`,
      evidence: configUri
        ? [
            makeConfigEvidence(
              `process-unknown-${variable}`,
              configUri,
              `Process environment variable '${variable}' has no explicit value for the selected analysis target`,
              "unknown"
            )
          ]
        : []
    };
  }

  resolveRuntimeGlobal(variable: string | undefined, documentUri: DocumentUri): EnvLookupResolution {
    const configUri =
      this.getProjectForDocument(documentUri)?.configUri ?? this.projects[0]?.configUri;
    return {
      status: "unknown",
      ...(variable ? { variable } : {}),
      reason: `Runtime environment global${variable ? ` '${variable}'` : ""} is populated dynamically and is not available to static analysis`,
      evidence: configUri
        ? [
            makeConfigEvidence(
              `runtime-unknown-${variable ?? "global"}`,
              configUri,
              `Runtime environment value${variable ? ` '${variable}'` : ""} cannot be established statically`,
              "unknown"
            )
          ]
        : []
    };
  }

  /**
   * Returns a value-free summary suitable for analysis status and reporting.
   */
  getSummary(): WorkspaceEnvironmentSummary {
    const projects = this.projects.map((project) => project.summary);
    return {
      state: projects.length > 0 ? "configured" : "unconfigured",
      projects,
      externalProcessEnvironmentAvailable: false
    };
  }
}

export function createWorkspaceEnvironmentResolver(
  input: WorkspaceEnvironmentInput
): WorkspaceEnvironmentResolver {
  return new WorkspaceEnvironmentResolver(input);
}
