/** A sandbox snapshot layer as the store names it, and which ones to restore. */

export interface StoredLayer {
  name: string;
  /** The journal position the layer brings a sandbox to. */
  count: number;
  head: string;
  /** The position it was taken on top of; 0 is the image as it starts. */
  parent: number;
  size: number;
}

const LAYER_NAME = /^(\d+)-([0-9a-f]{64})-(\d+)\.layer$/;

/**
 * The layers that rebuild the longest prefix of a sandbox's log: each one's
 * position must be on the log, and each must build on the one before it (or
 * on the image). Of two ways to a position, the one with fewer bytes is kept.
 */
export function restorePlan(
  layers: StoredLayer[],
  chain: string[],
): StoredLayer[] {
  const onLog = layers
    .filter(
      (layer) =>
        layer.count > 0 &&
        layer.count <= chain.length &&
        chain[layer.count - 1] === layer.head &&
        layer.parent < layer.count,
    )
    .sort((a, b) => a.count - b.count || a.parent - b.parent);
  const best = new Map<number, { path: StoredLayer[]; bytes: number }>([
    [0, { path: [], bytes: 0 }],
  ]);
  for (const layer of onLog) {
    const from = best.get(layer.parent);
    if (!from) continue;
    const bytes = from.bytes + layer.size;
    const known = best.get(layer.count);
    if (!known || bytes < known.bytes) {
      best.set(layer.count, { path: [...from.path, layer], bytes });
    }
  }
  const furthest = Math.max(...best.keys());
  return best.get(furthest)?.path ?? [];
}

export function parseLayer(name: string, size: number): StoredLayer | null {
  const match = LAYER_NAME.exec(name);
  if (!match) return null;
  return {
    name,
    count: Number(match[1]),
    head: match[2],
    parent: Number(match[3]),
    size,
  };
}
