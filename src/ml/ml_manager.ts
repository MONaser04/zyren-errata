import { Worker } from "node:worker_threads";
import { fork, type ChildProcess } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EmbeddingProvider, ErratumRow, RerankerProvider } from "../ports.js";
import { buildEmbeddingProse, listPendingVectorIds, upsertErratumVector } from "../store.js";
import { sha256 } from "../utils.js";
import { DEFAULT_MODEL_MANIFEST, expectedHashesForSpec, verifyModelDir } from "./manifest.js";
import { InMemoryVectorIndex, quantizeInt8 } from "./quantize.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function resolveWorkerScript(name: string): string {
  const jsPath = join(__dirname, `${name}.js`);
  if (existsSync(jsPath)) return jsPath;
  // Support running via compiled dist/ during Vitest if src/ is executed directly
  const distPath = join(__dirname, "..", "..", "dist", "ml", `${name}.js`);
  if (existsSync(distPath)) return distPath;
  return jsPath;
}

export class NoopEmbeddingProvider implements EmbeddingProvider {
  readonly modelId = "noop";
  readonly dim = 0;
  readonly queryPrefix = "";
  isWarm(): boolean { return false; }
  async embedQuery(): Promise<Float32Array | null> { return null; }
  async embedDocument(): Promise<Float32Array | null> { return null; }
  async embedBatch(): Promise<Array<Float32Array | null>> { return []; }
  warmupAsync(): void {}
  async shutdown(): Promise<void> {}
}

export class NoopRerankerProvider implements RerankerProvider {
  readonly modelId = "noop";
  isWarm(): boolean { return false; }
  async scorePairs(): Promise<Map<string, number> | null> { return null; }
  async shutdown(): Promise<void> {}
}

export class WorkerEmbeddingProvider implements EmbeddingProvider {
  readonly modelId = DEFAULT_MODEL_MANIFEST.embed.id;
  readonly dim = DEFAULT_MODEL_MANIFEST.embed.dim || 384;
  readonly queryPrefix = DEFAULT_MODEL_MANIFEST.embed.queryPrefix || "";

  private worker: Worker | null = null;
  private warm = false;
  private warming = false;
  private broken = false;
  private lastRssMb = 0;
  private reqCounter = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private modelDir: string;
  private expectedHashes: Record<string, string>;

  constructor(private modelsRoot: string) {
    this.modelDir = join(modelsRoot, DEFAULT_MODEL_MANIFEST.embed.dirName);
    this.expectedHashes = expectedHashesForSpec(DEFAULT_MODEL_MANIFEST.embed);
  }

  get state(): string {
    if (this.broken) return "noop_error";
    if (this.warm) return "warm";
    if (this.warming) return "warming";
    return existsSync(join(this.modelDir, "model.onnx")) ? "cold_ready" : "not_installed";
  }

  get workerRssMb(): number {
    return this.lastRssMb;
  }

  isWarm(): boolean {
    return this.warm && !this.broken && Boolean(this.worker);
  }

  private ensureWorker(): Worker | null {
    if (this.broken) return null;
    if (this.worker) return this.worker;
    if (!existsSync(join(this.modelDir, "model.onnx"))) {
      this.broken = true;
      return null;
    }
    const script = resolveWorkerScript("embed_worker");
    if (!existsSync(script)) {
      this.broken = true;
      return null;
    }
    const w = new Worker(script, {
      execArgv: [],
      workerData: {
        modelDir: this.modelDir,
        modelId: this.modelId,
        queryPrefix: this.queryPrefix,
        expectedHashes: this.expectedHashes,
      },
    });
    w.on("message", (msg: any) => {
      const p = this.pending.get(msg.reqId);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(msg.reqId);
      if (typeof msg.rssMb === "number") this.lastRssMb = msg.rssMb;
      if (msg.ok) p.resolve(msg);
      else p.reject(new Error(msg.error || "EMBED_WORKER_ERROR"));
    });
    w.on("error", () => {
      this.broken = true;
      this.warm = false;
      this.rejectAll(new Error("EMBED_WORKER_CRASHED"));
    });
    w.on("exit", () => {
      this.worker = null;
      this.warm = false;
      this.rejectAll(new Error("EMBED_WORKER_EXITED"));
    });
    this.worker = w;
    return w;
  }

  private rejectAll(err: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private callWorker(payload: Record<string, unknown>, timeoutMs: number): Promise<any> {
    const w = this.ensureWorker();
    if (!w) return Promise.reject(new Error("EMBED_UNAVAILABLE"));
    const reqId = this.reqCounter++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error("EMBED_TIMEOUT"));
      }, timeoutMs);
      this.pending.set(reqId, { resolve, reject, timer });
      w.postMessage({ reqId, ...payload });
    });
  }

  /** Deferred warmup using setImmediate() so cold hooks return in <8ms without synchronous Worker spawn latency! */
  warmupAsync(): void {
    if (this.warm || this.warming || this.broken) return;
    if (!existsSync(join(this.modelDir, "model.onnx"))) return;
    this.warming = true;
    setImmediate(() => {
      this.callWorker({ op: "warmup" }, 15_000)
        .then(() => {
          this.warm = true;
        })
        .catch(() => {
          this.broken = true;
        })
        .finally(() => {
          this.warming = false;
        });
    });
  }

  async embedQuery(text: string, timeoutMs = 250): Promise<Float32Array | null> {
    if (this.broken || !text.trim()) return null;
    try {
      const effectiveTimeout = this.warm ? timeoutMs : Math.max(timeoutMs, 10_000);
      const res = await this.callWorker({ op: "embed", texts: [text], isQuery: true }, effectiveTimeout);
      this.warm = true;
      return res.vectors?.[0] ? Float32Array.from(res.vectors[0]) : null;
    } catch (err: any) {
      if (String(err?.message).includes("SHA256_MISMATCH") || String(err?.message).includes("MISSING_MODEL_FILE")) {
        this.broken = true;
      }
      return null;
    }
  }

  async embedDocument(text: string, timeoutMs = 2000): Promise<Float32Array | null> {
    if (this.broken || !text.trim()) return null;
    try {
      const effectiveTimeout = this.warm ? timeoutMs : Math.max(timeoutMs, 10_000);
      const res = await this.callWorker({ op: "embed", texts: [text], isQuery: false }, effectiveTimeout);
      this.warm = true;
      return res.vectors?.[0] ? Float32Array.from(res.vectors[0]) : null;
    } catch (err: any) {
      if (String(err?.message).includes("SHA256_MISMATCH") || String(err?.message).includes("MISSING_MODEL_FILE")) {
        this.broken = true;
      }
      return null;
    }
  }

  async embedBatch(texts: string[], timeoutMs = 10_000): Promise<Array<Float32Array | null>> {
    if (this.broken || texts.length === 0) return [];
    try {
      const res = await this.callWorker({ op: "embed", texts, isQuery: false }, timeoutMs);
      this.warm = true;
      return (res.vectors || []).map((v: number[]) => Float32Array.from(v));
    } catch {
      return texts.map(() => null);
    }
  }

  async shutdown(): Promise<void> {
    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      this.warm = false;
      this.rejectAll(new Error("SHUTDOWN"));
      await w.terminate().catch(() => {});
    }
  }
}

export class ChildProcessRerankerProvider implements RerankerProvider {
  readonly modelId = DEFAULT_MODEL_MANIFEST.rerank.id;
  private child: ChildProcess | null = null;
  private warm = false;
  private broken = false;
  private lastRssMb = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private reqCounter = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; softTimer: NodeJS.Timeout; hardTimer: NodeJS.Timeout }>();
  private modelDir: string;
  private expectedHashes: Record<string, string>;

  constructor(private modelsRoot: string, private idleUnloadMs = 10 * 60 * 1000) {
    this.modelDir = join(modelsRoot, DEFAULT_MODEL_MANIFEST.rerank.dirName);
    this.expectedHashes = expectedHashesForSpec(DEFAULT_MODEL_MANIFEST.rerank);
  }

  get state(): string {
    if (this.broken) return "noop_error";
    if (this.child && this.warm) return "warm";
    if (this.child) return "starting";
    return existsSync(join(this.modelDir, "model.onnx")) ? "idle_unloaded" : "not_installed";
  }

  get childRssMb(): number {
    return this.child ? this.lastRssMb : 0;
  }

  get childPid(): number | null {
    return this.child?.pid ?? null;
  }

  isWarm(): boolean {
    return Boolean(this.child) && this.warm && !this.broken;
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleUnloadMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.shutdown().catch(() => {});
    }, this.idleUnloadMs);
    this.idleTimer.unref();
  }

  private ensureChild(): ChildProcess | null {
    if (this.broken) return null;
    if (this.child && !this.child.killed) return this.child;
    if (!existsSync(join(this.modelDir, "model.onnx"))) {
      this.broken = true;
      return null;
    }
    const script = resolveWorkerScript("rerank_child");
    if (!existsSync(script)) {
      this.broken = true;
      return null;
    }

    const cp = fork(script, [], {
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: {
        ...process.env,
        ZYREN_RERANK_MODEL_DIR: this.modelDir,
        ZYREN_RERANK_HASHES: JSON.stringify(this.expectedHashes),
      },
      windowsHide: true,
    });
    cp.on("message", (msg: any) => {
      if (typeof msg.rssMb === "number") this.lastRssMb = msg.rssMb;
      const p = this.pending.get(msg.reqId);
      if (!p) return;
      clearTimeout(p.softTimer);
      clearTimeout(p.hardTimer);
      this.pending.delete(msg.reqId);
      if (msg.ok) p.resolve(msg);
      else p.reject(new Error(msg.error || "RERANK_ERROR"));
    });
    cp.on("exit", () => {
      this.child = null;
      this.warm = false;
      this.lastRssMb = 0;
      for (const p of this.pending.values()) {
        clearTimeout(p.softTimer);
        clearTimeout(p.hardTimer);
        p.reject(new Error("RERANK_CHILD_EXITED"));
      }
      this.pending.clear();
    });
    this.child = cp;
    return cp;
  }

  async scorePairs(
    query: string,
    docs: Array<{ id: string; text: string }>,
    softTimeoutMs = 150
  ): Promise<Map<string, number> | null> {
    if (this.broken || docs.length === 0) return null;
    const cp = this.ensureChild();
    if (!cp) return null;
    this.resetIdleTimer();

    const reqId = this.reqCounter++;
    const effectiveSoftMs = this.warm ? softTimeoutMs : Math.max(softTimeoutMs, 8000);
    // P0-9 EMPIRICAL TUNING LOCK #4: Separate soft RRF fallback from 1,500ms hard hung-process watchdog!
    const hardWatchdogMs = this.warm ? 1500 : 12_000;

    try {
      const res = await new Promise<any>((resolve, reject) => {
        const softTimer = setTimeout(() => {
          // Soft fallback returns null immediately without killing a healthy child!
          resolve(null);
        }, effectiveSoftMs);
        const hardTimer = setTimeout(() => {
          this.pending.delete(reqId);
          try { cp.kill("SIGKILL"); } catch {}
          reject(new Error("RERANK_HARD_WATCHDOG_KILL"));
        }, hardWatchdogMs);

        this.pending.set(reqId, {
          resolve: (val) => {
            clearTimeout(softTimer);
            clearTimeout(hardTimer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(softTimer);
            clearTimeout(hardTimer);
            reject(err);
          },
          softTimer,
          hardTimer,
        });
        cp.send({ reqId, op: "score", query, docs });
      });

      if (!res) return null;
      this.warm = true;
      const map = new Map<string, number>();
      for (const s of res.scores || []) map.set(s.id, s.logit);
      return map;
    } catch (err: any) {
      if (String(err?.message).includes("SHA256_MISMATCH") || String(err?.message).includes("MISSING_MODEL_FILE")) {
        this.broken = true;
      }
      return null;
    }
  }

  async shutdown(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.child) {
      const cp = this.child;
      this.child = null;
      this.warm = false;
      this.lastRssMb = 0;
      try { cp.kill("SIGKILL"); } catch {}
    }
  }
}

export class MlManager {
  readonly vectorIndex = new InMemoryVectorIndex();
  readonly embedder: EmbeddingProvider;
  readonly reranker: RerankerProvider;
  private embedQueue: string[] = [];
  private queuedSet = new Set<string>();
  private draining = false;
  private maxQueue = 1000;

  constructor(private db: DatabaseSync, private modelsRoot: string, opts?: { disableMl?: boolean; idleUnloadMs?: number }) {
    if (opts?.disableMl) {
      this.embedder = new NoopEmbeddingProvider();
      this.reranker = new NoopRerankerProvider();
    } else {
      const embOk = verifyModelDir(modelsRoot, DEFAULT_MODEL_MANIFEST.embed).ok;
      const rerOk = verifyModelDir(modelsRoot, DEFAULT_MODEL_MANIFEST.rerank).ok;
      this.embedder = embOk ? new WorkerEmbeddingProvider(modelsRoot) : new NoopEmbeddingProvider();
      this.reranker = rerOk
        ? new ChildProcessRerankerProvider(modelsRoot, opts?.idleUnloadMs ?? 10 * 60 * 1000)
        : new NoopRerankerProvider();
    }
    this.loadVectorsFromDb();
  }

  get queueDepth(): number {
    return this.embedQueue.length;
  }

  getHealth() {
    const embState =
      this.embedder instanceof WorkerEmbeddingProvider ? this.embedder.state : "noop";
    const rerState =
      this.reranker instanceof ChildProcessRerankerProvider ? this.reranker.state : "noop";
    const workerRssMb =
      (this.embedder instanceof WorkerEmbeddingProvider ? this.embedder.workerRssMb : 0) +
      (this.reranker instanceof ChildProcessRerankerProvider ? this.reranker.childRssMb : 0);
    return {
      embedderState: embState,
      rerankerState: rerState,
      embedModel: this.embedder.modelId,
      rerankModel: this.reranker.modelId,
      vectorCacheSize: this.vectorIndex.size,
      embedQueueDepth: this.embedQueue.length,
      workerRssMb: Number(workerRssMb.toFixed(2)),
    };
  }

  loadVectorsFromDb(): number {
    this.vectorIndex.clear();
    if (this.embedder.modelId === "noop") return 0;
    const rows = this.db
      .prepare(
        `SELECT v.erratum_id, v.vec_int8, e.scope_level, e.workspace_slug, e.predicates_json
         FROM errata_vectors v
         JOIN errata e ON e.id = v.erratum_id
         WHERE v.embed_model_id = ? AND e.status IN ('active', 'stale')`
      )
      .all(this.embedder.modelId) as unknown as Array<{
      erratum_id: string;
      vec_int8: Uint8Array;
      scope_level: string;
      workspace_slug: string;
      predicates_json: string;
    }>;

    for (const r of rows) {
      const int8 = new Int8Array(r.vec_int8.buffer, r.vec_int8.byteOffset, r.vec_int8.byteLength);
      this.vectorIndex.upsert({
        id: r.erratum_id,
        scope_level: r.scope_level,
        workspace_slug: r.workspace_slug,
        predicates_json: r.predicates_json,
        vec: int8,
      });
    }
    return rows.length;
  }

  evictIds(ids: string[]): void {
    for (const id of ids) {
      this.vectorIndex.evict(id);
      this.queuedSet.delete(id);
    }
  }

  enqueueEmbed(erratumId: string): void {
    if (this.embedder.modelId === "noop") return;
    if (this.queuedSet.has(erratumId)) return;
    if (this.embedQueue.length >= this.maxQueue) return;
    this.queuedSet.add(erratumId);
    this.embedQueue.push(erratumId);
    void this.drainQueue();
  }

  scheduleStartupCatchup(): void {
    if (this.embedder.modelId === "noop") return;
    const pending = listPendingVectorIds(this.db, this.embedder.modelId, this.maxQueue);
    for (const row of pending) {
      this.enqueueEmbed(row.id);
    }
  }

  async flushEmbedQueue(): Promise<number> {
    let processed = 0;
    while (this.embedQueue.length > 0) {
      const batchIds = this.embedQueue.splice(0, 16);
      for (const id of batchIds) this.queuedSet.delete(id);
      const placeholders = batchIds.map(() => "?").join(",");
      const rows = this.db
        .prepare(`SELECT * FROM errata WHERE id IN (${placeholders}) AND status IN ('active', 'stale')`)
        .all(...batchIds) as unknown as ErratumRow[];
      if (rows.length === 0) continue;
      const texts = rows.map((r) => buildEmbeddingProse(r));
      const vecs = await this.embedder.embedBatch(texts, 15_000);
      for (let i = 0; i < rows.length; i++) {
        const v = vecs[i];
        if (!v) continue;
        const q = quantizeInt8(v);
        const r = rows[i];
        upsertErratumVector(this.db, r.id, this.embedder.modelId, v.length, sha256(texts[i]), q);
        this.vectorIndex.upsert({
          id: r.id,
          scope_level: r.scope_level,
          workspace_slug: r.workspace_slug,
          predicates_json: r.predicates_json,
          vec: q,
        });
        processed++;
      }
    }
    return processed;
  }

  private async drainQueue(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      await this.flushEmbedQueue();
    } finally {
      this.draining = false;
    }
  }

  async shutdown(): Promise<void> {
    await Promise.all([this.embedder.shutdown(), this.reranker.shutdown()]);
  }
}
