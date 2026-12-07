export const NAMESPACE_DELIMITER = "__";

export function sanitizeNamespaceSegment(raw: string): string {
  return raw.trim().replace(/[^a-zA-Z0-9_-]+/g, "_");
}

export function toNamespacedToolName(serverId: string, toolName: string): string {
  return `${sanitizeNamespaceSegment(serverId)}${NAMESPACE_DELIMITER}${toolName}`;
}

export function parseNamespacedToolName(
  namespacedName: string
): { serverId: string; toolName: string } | null {
  const idx = namespacedName.indexOf(NAMESPACE_DELIMITER);
  if (idx <= 0 || idx === namespacedName.length - NAMESPACE_DELIMITER.length) {
    return null;
  }
  return {
    serverId: namespacedName.slice(0, idx),
    toolName: namespacedName.slice(idx + NAMESPACE_DELIMITER.length),
  };
}

function wildcardMatches(pattern: string, candidate: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(candidate);
}

export function isToolAllowed(
  toolName: string,
  allowTools?: string[],
  denyTools?: string[]
): boolean {
  if (denyTools && denyTools.some((pattern) => wildcardMatches(pattern, toolName))) {
    return false;
  }
  if (!allowTools || allowTools.length === 0) {
    return true;
  }
  return allowTools.some((pattern) => wildcardMatches(pattern, toolName));
}
