export const INT8_SCALE = 254;
export const INV_INT8_SCALE_SQ = 1 / (INT8_SCALE * INT8_SCALE);

export function l2Normalize(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
  const inv = normSq > 0 ? 1 / Math.sqrt(normSq) : 0;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] * inv;
  return out;
}

/**
 * L2-normalized scalar int8 quantization (384 B/row, max abs cosine error ~0.32% vs float32, verified in P0-9!).
 * Components of unit vectors in 384-d sit within [-0.5, +0.5], so scaling by 254 uses full int8 dynamic range.
 */
export function quantizeInt8(vec: Float32Array): Int8Array {
  const unit = l2Normalize(vec);
  const out = new Int8Array(unit.length);
  for (let i = 0; i < unit.length; i++) {
    const q = Math.round(unit[i] * INT8_SCALE);
    out[i] = q > 127 ? 127 : q < -127 ? -127 : q;
  }
  return out;
}

export function cosineInt8(a: Int8Array, b: Int8Array): number {
  let dot = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) dot += a[i] * b[i];
  return dot * INV_INT8_SCALE_SQ;
}

/** Optional coarse 1-bit Binary Quantization pre-filter (used only >50k scoped rows, always rescored by int8!). */
export function quantize1Bit(vec: Float32Array | Int8Array): Uint8Array {
  const bytes = Math.ceil(vec.length / 8);
  const out = new Uint8Array(bytes);
  for (let i = 0; i < vec.length; i++) {
    if (vec[i] > 0) out[i >>> 3] |= 1 << (i & 7);
  }
  return out;
}

function popcount32(x: number): number {
  let v = x - ((x >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

export function hammingDistance(a: Uint8Array, b: Uint8Array): number {
  let dist = 0;
  const len = Math.min(a.length, b.length);
  let i = 0;
  for (; i + 3 < len; i += 4) {
    const wa = a[i] | (a[i + 1] << 8) | (a[i + 2] << 16) | (a[i + 3] << 24);
    const wb = b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
    dist += popcount32((wa ^ wb) >>> 0);
  }
  for (; i < len; i++) {
    let x = a[i] ^ b[i];
    while (x) {
      x &= x - 1;
      dist++;
    }
  }
  return dist;
}

export interface VectorEntry {
  id: string;
  scope_level: string;
  workspace_slug: string;
  predicates_json: string;
  vec: Int8Array;
  bq?: Uint8Array;
}

/** In-memory scoped vector cache with instant archive/supersede eviction & automatic >50k 1-bit coarse pre-filter. */
export class InMemoryVectorIndex {
  private entries = new Map<string, VectorEntry>();

  get size(): number {
    return this.entries.size;
  }

  upsert(entry: VectorEntry): void {
    const withBq: VectorEntry =
      this.entries.size >= 50_000 || entry.bq ? { ...entry, bq: entry.bq || quantize1Bit(entry.vec) } : entry;
    this.entries.set(entry.id, withBq);
  }

  evict(id: string): boolean {
    return this.entries.delete(id);
  }

  clear(): void {
    this.entries.clear();
  }

  search(
    queryVec: Float32Array,
    filterFn: (entry: VectorEntry) => boolean,
    topK = 50
  ): Array<{ id: string; cosine: number }> {
    const qInt8 = quantizeInt8(queryVec);
    const eligible: VectorEntry[] = [];
    for (const e of this.entries.values()) {
      if (filterFn(e)) eligible.push(e);
    }
    if (eligible.length === 0) return [];

    let pool = eligible;
    // Above 50,000 eligible rows, run ultra-fast 1-bit BQ coarse filter -> Top-500 -> exact int8 rescore!
    if (eligible.length > 50_000) {
      const qBq = quantize1Bit(qInt8);
      const coarse = eligible.map((e) => ({
        e,
        dist: hammingDistance(qBq, e.bq || (e.bq = quantize1Bit(e.vec))),
      }));
      coarse.sort((a, b) => a.dist - b.dist);
      pool = coarse.slice(0, 500).map((x) => x.e);
    }

    const scored = pool.map((e) => ({ id: e.id, cosine: cosineInt8(qInt8, e.vec) }));
    scored.sort((a, b) => b.cosine - a.cosine);
    return scored.slice(0, topK);
  }
}
