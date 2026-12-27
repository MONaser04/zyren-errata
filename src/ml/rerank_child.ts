import { cpus, setPriority, constants } from "node:os";
import { join } from "node:path";

try {
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
} catch {
  // Non-fatal
}

const modelDir = process.env.ZYREN_RERANK_MODEL_DIR || "";
const expectedHashesJson = process.env.ZYREN_RERANK_HASHES || "{}";

let session: any = null;
let tokenizer: any = null;
let ortModule: any = null;
let initError: string | null = null;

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
    const expected = JSON.parse(expectedHashesJson) as Record<string, string>;
    await verifyFilesSha256(modelDir, expected);

    ortModule = await import("onnxruntime-node");
    const transformers = await import("@huggingface/transformers");
    transformers.env.allowLocalModels = true;
    transformers.env.allowRemoteModels = false;

    tokenizer = await transformers.AutoTokenizer.from_pretrained(modelDir, {
      local_files_only: true,
    });

    const threads = Math.min(4, Math.max(1, cpus().length));
    session = await ortModule.InferenceSession.create(join(modelDir, "model.onnx"), {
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

async function scorePairs(query: string, docs: Array<{ id: string; text: string }>): Promise<Array<{ id: string; logit: number }>> {
  await ensureLoaded();
  if (docs.length === 0) return [];

  // Length-sort candidates before batching to minimize padding waste (PLAN v3.1 §4.2)
  const sorted = [...docs].sort((a, b) => a.text.length - b.text.length);
  const queries = sorted.map(() => query);
  const texts = sorted.map((d) => d.text.slice(0, 1200));

  const encoded = tokenizer(queries, {
    text_pair: texts,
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
  const logitsTensor = output.logits || output[session.outputNames[0]];
  const raw = logitsTensor.data as Float32Array;
  const stride = logitsTensor.dims.length === 2 ? Number(logitsTensor.dims[1]) : 1;

  return sorted.map((d, i) => ({
    id: d.id,
    logit: Number(raw[i * stride]),
  }));
}

process.on("message", async (msg: { reqId: number; op: string; query?: string; docs?: Array<{ id: string; text: string }> }) => {
  try {
    if (msg.op === "warmup") {
      await ensureLoaded();
      process.send?.({
        reqId: msg.reqId,
        ok: true,
        warm: true,
        pid: process.pid,
        rssMb: Number((process.memoryUsage().rss / 1048576).toFixed(2)),
      });
      return;
    }
    if (msg.op === "score") {
      const scores = await scorePairs(msg.query || "", msg.docs || []);
      process.send?.({
        reqId: msg.reqId,
        ok: true,
        scores,
        rssMb: Number((process.memoryUsage().rss / 1048576).toFixed(2)),
      });
      return;
    }
    if (msg.op === "health") {
      process.send?.({
        reqId: msg.reqId,
        ok: true,
        warm: Boolean(session && tokenizer),
        pid: process.pid,
        rssMb: Number((process.memoryUsage().rss / 1048576).toFixed(2)),
      });
      return;
    }
    if (msg.op === "shutdown") {
      process.exit(0);
    }
  } catch (err: any) {
    process.send?.({ reqId: msg.reqId, ok: false, error: String(err?.message || err) });
  }
});
