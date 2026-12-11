/** Remove the node-owned copy aliases that Arc now derives during initialization. */
export function removeNewcopyAliases(document: unknown): unknown {
  if (!isRecord(document) || !Array.isArray(document.roots)) return document;
  const visit = (node: unknown): void => {
    if (!isRecord(node)) return;
    delete node.newcopyAliases;
    if (Array.isArray(node.children)) node.children.forEach(visit);
  };
  document.roots.forEach(visit);
  return document;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
