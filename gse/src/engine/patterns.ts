export function matchesPattern(pattern: string, id: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) {
    return id.startsWith(pattern.slice(0, -1));
  }
  return pattern === id;
}

export function isCapabilityAllowed(
  capabilityId: string,
  allowlist: string[],
  denylist: string[],
): boolean {
  if (denylist.some((p) => matchesPattern(p, capabilityId))) return false;
  return allowlist.some((p) => matchesPattern(p, capabilityId));
}
