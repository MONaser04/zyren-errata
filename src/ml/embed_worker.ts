import { parentPort, workerData } from "node:worker_threads";
import { cpus, setPriority, constants } from "node:os";
import { join } from "node:path";

try {
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
} catch {
  // Non-fatal if OS restricts priority adjustment
}

const config = (workerData || {}) as {
  modelDir: string;
  modelId: string;
  queryPrefix: string;
  expectedHashes?: Record<string, string>;
};

let session: any = null;
let tokenizer: any = null;
let initError: string | null = null;
let ortModule: any = null;

async function verifyFilesSha256(dir: string, expected: Record<string, string>) {
  const { createHash } = await import("node:crypto");
  const { readFileSync, existsSync } = await import("node:fs");
  for (const [rel, expHash] of Object.entries(expected)) {
    const full = join(dir, rel);
    if (!existsSync(full)) throw new Error(`MISSING_MODEL_FILE:${rel}`);
    if (!expHash) continue;
    const actual = createHash("sha256").update(readFileSync(full)).digest("hex");
    if (actual !== expHash.toLowerCase()) {
      throw new Error(`SHA256_MISMATCH:${rel}`);
    }
  }
}

async function ensureLoaded(): Promise<void> {
  if (session && tokenizer) return;
  if (initError) throw new Error(initError);
  try {
    if (config.expectedHashes) {
      await verifyFilesSha256(config.modelDir, config.expectedHashes);
    }
    ortModule = await import("onnxruntime-node");
    const transformers = await import("@huggingface/transformers");
    transformers.env.allowLocalModels = true;
    transformers.env.allowRemoteModels = false;

    tokenizer = await transformers.AutoTokenizer.from_pretrained(config.modelDir, {
      local_files_only: true,
    });

    const threads = Math.min(4, Math.max(1, cpus().length));
    session = await ortModule.InferenceSession.create(join(config.modelDir, "model.onnx"), {
      executionProviders: ["cpu"],
      enableCpuMemArena: false,
      enableMemPattern: false,
      intraOpNumThreads: threads,
      interOpNumThreads: 1,
    });
  } catch (err: any) {
    initError = String(err?.message || err);
    throw err;
  }
}

async function embedTexts(texts: string[], isQuery: boolean): Promise<Float32Array[]> {
  await ensureLoaded();
  if (texts.length === 0) return [];
  const prepared = isQuery && config.queryPrefix
    ? texts.map((t) => `${config.queryPrefix}${t}`)
    : texts;

  const encoded = tokenizer(prepared, {
    padding: true,
    truncation: true,
    max_length: 512,
  });

  const dims = encoded.input_ids.dims as number[];
  const batchSize = dims[0];
  const seqLen = dims[1];

  const toBigInt64 = (data: any) =>
    data instanceof BigInt64Array ? data : BigInt64Array.from(Array.from(data as ArrayLike<number | bigint>, (x) => BigInt(x)));

  const feeds: Record<string, any> = {
    input_ids: new ortModule.Tensor("int64", toBigInt64(encoded.input_ids.data), [batchSize, seqLen]),
    attention_mask: new ortModule.Tensor("int64", toBigInt64(encoded.attention_mask.data), [batchSize, seqLen]),
  };
  if (session.inputNames.includes("token_type_ids")) {
    const tti = encoded.token_type_ids
      ? toBigInt64(encoded.token_type_ids.data)
      : new BigInt64Array(batchSize * seqLen);
    feeds.token_type_ids = new ortModule.Tensor("int64", tti, [batchSize, seqLen]);
  }

  const output = await session.run(feeds);
  const tensor = output.last_hidden_state || output[session.outputNames[0]];
  const outDims = tensor.dims as number[];
  const hidden = outDims[outDims.length - 1];
  const raw = tensor.data as Float32Array;

  // BGE official pooling is CLS token (token 0 of each sequence) + L2 normalization!
  const vectors: Float32Array[] = [];
  for (let b = 0; b < batchSize; b++) {
    const base = outDims.length === 3 ? b * seqLen * hidden : b * hidden;
    const vec = new Float32Array(hidden);
    let normSq = 0;
    for (let d = 0; d < hidden; d++) {
      const val = raw[base + d];
      vec[d] = val;
      normSq += val * val;
    }
    const inv = normSq > 0 ? 1 / Math.sqrt(normSq) : 0;
    for (let d = 0; d < hidden; d++) vec[d] *= inv;
    vectors.push(vec);
  }
  return vectors;
}

parentPort?.on("message", async (msg: { reqId: number; op: string; texts?: string[]; isQuery?: boolean }) => {
  try {
    if (msg.op === "warmup") {
      await ensureLoaded();
      parentPort?.postMessage({ reqId: msg.reqId, ok: true, warm: true, rssMb: Number((process.memoryUsage().rss / 1048576).toFixed(2)) });
      return;
    }
    if (msg.op === "embed") {
      const vecs = await embedTexts(msg.texts || [], Boolean(msg.isQuery));
      parentPort?.postMessage({
        reqId: msg.reqId,
        ok: true,
        vectors: vecs.map((v) => Array.from(v)),
      });
      return;
    }
    if (msg.op === "health") {
      parentPort?.postMessage({
        reqId: msg.reqId,
        ok: true,
        warm: Boolean(session && tokenizer),
        initError,
        rssMb: Number((process.memoryUsage().rss / 1048576).toFixed(2)),
      });
      return;
    }
    parentPort?.postMessage({ reqId: msg.reqId, ok: false, error: `Unknown op: ${msg.op}` });
  } catch (err: any) {
    parentPort?.postMessage({ reqId: msg.reqId, ok: false, error: String(err?.message || err) });
  }
});
