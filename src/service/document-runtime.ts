import { Runtime } from "@elem-app/arc/runtime";
import type { Node } from "@elem-app/arc/types";

import type { ResolvedDocumentSnapshot } from "../types/host.js";

/** The structural name and authored description of an Arc node. */
export type NodeInfo = { name: string; description?: string };

/** Project a resolved node for host and recorder lookups. */
export function nodeInfo(node: Node): NodeInfo {
  return { name: node.identifier, description: node.description };
}

/** Initialize the captured definitions in registration order with their host declarations. */
export function createDocumentRuntime(
  snapshot: ResolvedDocumentSnapshot,
): Runtime {
  const runtime = new Runtime({ hostModules: snapshot.hostModules });
  for (const { source, document } of snapshot.documents)
    runtime.add(source, document);
  return runtime.init();
}
