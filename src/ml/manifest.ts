import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ModelSpec {
  id: string;
  dirName: string;
  dim?: number;
  queryPrefix?: string;
  baseUrl: string;
  files: Record<string, { remotePath: string; sha256: string }>;
}

/**
 * Default local INT8 ONNX reference models (hot-swappable via ports; SHA-256 verified on every cold load).
 */
export const DEFAULT_MODEL_MANIFEST: Record<"embed" | "rerank", ModelSpec> = {
  embed: {
    id: "bge-small-en-v1.5-int8",
    dirName: "bge-small-en-v1.5",
    dim: 384,
    queryPrefix: "Represent this sentence for searching relevant passages: ",
    baseUrl: "https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/main",
    files: {
      "model.onnx": {
        remotePath: "onnx/model_int8.onnx",
        sha256: "bf64d05457cb391fa88d045faf5927a15ea36d96228ddf23ea970087afdc1197",
      },
      "tokenizer.json": {
        remotePath: "tokenizer.json",
        sha256: "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
      },
      "tokenizer_config.json": {
        remotePath: "tokenizer_config.json",
        sha256: "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
      },
      "config.json": {
        remotePath: "config.json",
        sha256: "fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350",
      },
      "special_tokens_map.json": {
        remotePath: "special_tokens_map.json",
        sha256: "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3",
      },
    },
  },
  rerank: {
    id: "ms-marco-MiniLM-L-6-v2-int8",
    dirName: "ms-marco-MiniLM-L-6-v2",
    baseUrl: "https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2/resolve/main",
    files: {
      "model.onnx": {
        remotePath: "onnx/model_int8.onnx",
        sha256: "a13ec391ca99f49886694e12d3e800521f36d4267d7d448c34421c541a2baf50",
      },
      "tokenizer.json": {
        remotePath: "tokenizer.json",
        sha256: "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
      },
      "tokenizer_config.json": {
        remotePath: "tokenizer_config.json",
        sha256: "0b29c7bfc889e53b36d9dd3e686dd4300f6525110eaa98c76a5dafceb2029f53",
      },
      "config.json": {
        remotePath: "config.json",
        sha256: "d827779a72d27ae68cf878a6fc2e954542663fe21ca515d9f4783fc96be2d37e",
      },
      "special_tokens_map.json": {
        remotePath: "special_tokens_map.json",
        sha256: "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3",
      },
    },
  },
};

export function expectedHashesForSpec(spec: ModelSpec): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(spec.files)) out[k] = v.sha256;
  return out;
}

export function verifyModelDir(modelsRoot: string, spec: ModelSpec): { ok: boolean; reason?: string } {
  const dir = join(modelsRoot, spec.dirName);
  if (!existsSync(dir)) return { ok: false, reason: "MODEL_DIR_MISSING" };
  for (const [fileName, meta] of Object.entries(spec.files)) {
    const full = join(dir, fileName);
    if (!existsSync(full)) return { ok: false, reason: `MISSING:${fileName}` };
    const actual = createHash("sha256").update(readFileSync(full)).digest("hex");
    if (actual !== meta.sha256) return { ok: false, reason: `SHA256_MISMATCH:${fileName}` };
  }
  return { ok: true };
}

export async function installModels(
  modelsRoot: string,
  opts?: { localSeedDir?: string; onProgress?: (msg: string) => void }
): Promise<{ ok: boolean; installed: string[] }> {
  mkdirSync(modelsRoot, { recursive: true });
  const installed: string[] = [];

  for (const spec of [DEFAULT_MODEL_MANIFEST.embed, DEFAULT_MODEL_MANIFEST.rerank]) {
    const destDir = join(modelsRoot, spec.dirName);
    mkdirSync(destDir, { recursive: true });

    for (const [fileName, meta] of Object.entries(spec.files)) {
      const destFile = join(destDir, fileName);
      if (existsSync(destFile)) {
        const existingHash = createHash("sha256").update(readFileSync(destFile)).digest("hex");
        if (existingHash === meta.sha256) {
          opts?.onProgress?.(`[cached] ${spec.dirName}/${fileName}`);
          continue;
        }
      }

      const seedFile = opts?.localSeedDir ? join(opts.localSeedDir, spec.dirName, fileName) : "";
      if (seedFile && existsSync(seedFile)) {
        const seedHash = createHash("sha256").update(readFileSync(seedFile)).digest("hex");
        if (seedHash === meta.sha256) {
          copyFileSync(seedFile, destFile);
          opts?.onProgress?.(`[copied+verified] ${spec.dirName}/${fileName}`);
          continue;
        }
      }

      const url = `${spec.baseUrl}/${meta.remotePath}`;
      opts?.onProgress?.(`[downloading] ${spec.dirName}/${fileName}`);
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`Failed downloading ${url}: HTTP ${resp.status}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      const actual = createHash("sha256").update(buf).digest("hex");
      if (actual !== meta.sha256) {
        throw new Error(`SHA-256 verification failed for ${spec.dirName}/${fileName}: expected ${meta.sha256}, got ${actual}`);
      }
      writeFileSync(destFile, buf);
      opts?.onProgress?.(`[verified] ${spec.dirName}/${fileName}`);
    }
    installed.push(spec.id);
  }
  return { ok: true, installed };
}
