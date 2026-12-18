import type { SourceLocationRole, SourceSpan } from "@undrift/core";

export type ResolvedLocationRoleKey =
  SourceLocationRole | "consumer-location" | "provider-location" | "location";

export interface ResolvedLocationRoleInfo {
  readonly key: ResolvedLocationRoleKey;
  readonly label: string;
  readonly icon: "server" | "file-code" | "link";
}

const EXPLICIT_ROLE_MAP: Record<SourceLocationRole, ResolvedLocationRoleInfo> = {
  consumer: { key: "consumer", label: "Consumer", icon: "file-code" },
  "consumer-wrapper": { key: "consumer-wrapper", label: "Consumer Wrapper", icon: "file-code" },
  "consumer-helper": { key: "consumer-helper", label: "Consumer Helper", icon: "file-code" },
  provider: { key: "provider", label: "Provider", icon: "server" },
  "provider-mount": { key: "provider-mount", label: "Provider Mount", icon: "server" },
  related: { key: "related", label: "Related", icon: "link" }
};

/**
 * Resolves display metadata for a finding source location using explicit `SourceSpan.role` metadata
 * first, falling back conservatively using `ruleId` only for legacy persisted snapshots.
 */
export function resolveLocationRole(
  span: SourceSpan,
  index: number,
  total: number,
  ruleId?: string
): ResolvedLocationRoleInfo {
  if (span.role && EXPLICIT_ROLE_MAP[span.role]) {
    return EXPLICIT_ROLE_MAP[span.role];
  }

  if (ruleId === "UND100") {
    return index === 0
      ? EXPLICIT_ROLE_MAP.consumer
      : { key: "consumer-location", label: "Consumer Location", icon: "file-code" };
  }

  if (ruleId === "UND110") {
    return index === 0
      ? EXPLICIT_ROLE_MAP.provider
      : { key: "provider-location", label: "Provider Location", icon: "server" };
  }

  if (total >= 2) {
    if (index === 0) {
      return EXPLICIT_ROLE_MAP.consumer;
    }
    if (index === 1) {
      return EXPLICIT_ROLE_MAP.provider;
    }
  }

  return { key: "location", label: "Location", icon: "file-code" };
}
