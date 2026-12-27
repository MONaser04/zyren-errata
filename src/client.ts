import http from "node:http";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaths } from "./config.js";
import { openErrataDb, inspectErratum } from "./store.js";
import { runMultiphaseRetrieval } from "./retrieval.js";
import type { CheckQueryInput } from "./ports.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function resolveDaemonScript(): string {
  const js = join(__dirname, "daemon.js");
  if (existsSync(js)) return js;
  return join(__dirname, "..", "dist", "daemon.js");
}

function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface PipeResponse {
  status: number;
  body: any;
}

export function pipeRequest(
  pipePath: string,
  token: string,
  method: string,
  path: string,
  bodyObj: unknown = null,
  timeoutMs = 500
): Promise<PipeResponse> {
  return new Promise((resolve, reject) => {
    const payload = bodyObj !== null && bodyObj !== undefined ? JSON.stringify(bodyObj) : null;
    const req = http.request(
      {
        socketPath: pipePath,
        method,
        path,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
            : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode || 500, body: text ? JSON.parse(text) : {} });
          } catch {
            resolve({ status: res.statusCode || 500, body: text });
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("PIPE_TIMEOUT")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function ensureDaemonAndRequest(
  method: string,
  path: string,
  bodyObj: unknown = null,
  opts?: { dataDir?: string; timeoutMs?: number; autoStart?: boolean; disableMl?: boolean }
): Promise<PipeResponse> {
  const paths = resolvePaths(opts?.dataDir);
  const timeoutMs = opts?.timeoutMs ?? 1500;
  const autoStart = opts?.autoStart ?? true;

  const readToken = () => (existsSync(paths.tokenFile) ? readFileSync(paths.tokenFile, "utf8").trim() : "");

  let tok = readToken();
  if (tok) {
    try {
      return await pipeRequest(paths.pipePath, tok, method, path, bodyObj, timeoutMs);
    } catch {
      // Proceed to auto-start if allowed
    }
  }

  if (!autoStart) {
    throw new Error("DAEMON_UNREACHABLE");
  }

  mkdirSync(paths.dataDir, { recursive: true });
  let acquiredLock = false;
  try {
    const fd = openSync(paths.spawnLockFile, "wx");
    writeFileSync(fd, String(process.pid), "utf8");
    closeSync(fd);
    acquiredLock = true;
  } catch (e: any) {
    if (e?.code === "EEXIST") {
      try {
        const lockPid = Number(readFileSync(paths.spawnLockFile, "utf8").trim());
        if (!isPidAlive(lockPid)) {
          unlinkSync(paths.spawnLockFile);
          const fd = openSync(paths.spawnLockFile, "wx");
          writeFileSync(fd, String(process.pid), "utf8");
          closeSync(fd);
          acquiredLock = true;
        }
      } catch {
        // Another racer took over
      }
    }
  }

  if (acquiredLock) {
    const daemonScript = resolveDaemonScript();
    const child = spawn(process.execPath, [daemonScript], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: {
        ...process.env,
        ZYREN_ERRATA_HOME: paths.dataDir,
        ZYREN_ERRATA_PIPE: paths.pipePath,
        ZYREN_ERRATA_PORT: String(paths.httpPort),
        ...(opts?.disableMl ? { ZYREN_ERRATA_DISABLE_ML: "1" } : {}),
      },
    });
    child.unref();
  }

  const deadline = Date.now() + 4000;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    tok = readToken();
    if (tok) {
      try {
        const res = await pipeRequest(paths.pipePath, tok, method, path, bodyObj, timeoutMs);
        if (acquiredLock) {
          try { unlinkSync(paths.spawnLockFile); } catch {}
        }
        return res;
      } catch (err) {
        lastErr = err;
      }
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  if (acquiredLock) {
    try { unlinkSync(paths.spawnLockFile); } catch {}
  }
  throw lastErr || new Error("DAEMON_BOOT_TIMEOUT");
}

/** Fail-safe read-only SQLite WAL fallback (strictly Stage 0+1 BM25+Gate, ZERO ONNX loading, ZERO writes!). */
export async function checkReadOnlyFallback(query: CheckQueryInput, dataDir?: string) {
  const paths = resolvePaths(dataDir);
  if (!existsSync(paths.dbPath)) {
    return { ok: true, fallback: "empty", path: "pre_action", stage_resolved: "bm25", query_ms: 0, matches: [], xml: `<zyren_errata trust="advisory_evidence" matched="0" />` };
  }
  const db = openErrataDb(paths.dbPath, { readOnly: true });
  try {
    const res = await runMultiphaseRetrieval({ db }, { ...query, mode: "hook" });
    return { ok: true, fallback: "mode_ro", ...res };
  } finally {
    db.close();
  }
}

export function inspectReadOnlyFallback(id: string, dataDir?: string) {
  const paths = resolvePaths(dataDir);
  if (!existsSync(paths.dbPath)) return null;
  const db = openErrataDb(paths.dbPath, { readOnly: true });
  try {
    return inspectErratum(db, id);
  } finally {
    db.close();
  }
}
