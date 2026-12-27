import { describe, expect, it, afterEach } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { installModels } from "../src/ml/manifest.js";
import { resolvePaths } from "../src/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon.js";
import { pipeRequest } from "../src/client.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const SEED_MODELS = resolvePaths().modelsDir;

const handles: DaemonHandle[] = [];
const tempDirs: string[] = [];

function mkTemp(prefix: string): string {
  const dir = join(tmpdir(), `zyren-errata-p5-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop()!;
    await h.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("Phase 5: Full End-to-End Live Verification (Real INT8 ONNX Models + Stdio MCP + curl.exe Hooks)", () => {
  it("runs complete E2E lifecycle: models install -> daemon -> real ONNX semantic recall -> rerank -> archive eviction -> stdio MCP -> curl.exe hook", async () => {
    const dir = mkTemp("e2e");
    const modelsDir = join(dir, "models");
    const port = 47881;
    const pipe = process.platform === "win32" ? `\\\\.\\pipe\\zyren-errata-p5-${Date.now()}` : join(dir, "e2e.sock");

    // 1. Install + SHA-256 verify real INT8 ONNX models (seeded from local verified P0-9 cache if present)
    const inst = await installModels(modelsDir, {
      localSeedDir: existsSync(SEED_MODELS) ? SEED_MODELS : undefined,
    });
    expect(inst.ok).toBe(true);
    expect(inst.installed.length).toBe(2);

    // 2. Start live daemon with REAL ONNX worker_threads embedder + killable child-process reranker!
    const d = await startDaemon({ dataDir: dir, httpPort: port, pipePath: pipe, disableMl: false, idleUnloadMs: 60_000 });
    handles.push(d);

    // 3. Record 3 distinct canonical English errata via daemon
    const e1 = await pipeRequest(d.pipePath, d.token, "POST", "/api/record", {
      title: "Memory leak in native buffer allocator",
      what_failed: "Allocating unmanaged native buffers inside repeated worker loop",
      root_cause: "ONNX BFC arena retains allocations without releasing memory back to OS",
      verified_fix: "Set enableCpuMemArena false and release buffers explicitly",
      workspace_slug: "e2e-ws",
      predicates: { os_family: "windows" },
    });
    expect(e1.body.ok).toBe(true);

    const e2 = await pipeRequest(d.pipePath, d.token, "POST", "/api/record", {
      title: "TCP listener address already bound on localhost",
      what_failed: "Binding local HTTP server port 47821 without checking existing daemon",
      root_cause: "Previous background daemon instance already owns TCP port 47821",
      verified_fix: "Connect to active Named Pipe instead of binding a second listener",
      workspace_slug: "e2e-ws",
      predicates: { os_family: "windows" },
    });
    expect(e2.body.ok).toBe(true);

    const e3 = await pipeRequest(d.pipePath, d.token, "POST", "/api/record", {
      title: "SQLite database locked during parallel writes",
      what_failed: "Opening direct read-write SQLite handles from multiple subagents",
      root_cause: "Concurrent multi-process writes contend on WAL lock without single writer",
      verified_fix: "Route all writes through the single-writer daemon over Named Pipe",
      workspace_slug: "e2e-ws",
      predicates: { os_family: "windows" },
    });
    expect(e3.body.ok).toBe(true);

    // Flush async vector embedding queue so all 3 errata have real int8 ONNX vectors!
    const flushed = await pipeRequest(d.pipePath, d.token, "POST", "/internal/flush-vectors", null, 20_000);
    expect(flushed.status).toBe(200);
    expect(flushed.body.vectorCacheSize).toBe(3);

    // 4. Real zero-lexical-overlap semantic query ("RAM keeps growing" -> MUST find e1 "Memory leak in native buffer allocator"!)
    const semCheck = await pipeRequest(
      d.pipePath,
      d.token,
      "POST",
      "/api/check",
      {
        query: "RAM keeps growing endlessly during repeated calls",
        workspace_slug: "e2e-ws",
        env: { os_family: "windows" },
        mode: "mcp",
        limit: 3,
      },
      15_000
    );
    expect(semCheck.status).toBe(200);
    expect(semCheck.body.matches.length).toBeGreaterThanOrEqual(1);
    expect(semCheck.body.matches[0].id).toBe(e1.body.id);
    expect(["hybrid", "reranked"]).toContain(semCheck.body.stage_resolved);

    // 5. Real stdio MCP subprocess roundtrip (initialize -> tools/list -> tools/call errata_check)
    const mcpChild = spawn(process.execPath, [join(REPO_ROOT, "dist", "mcp.js")], {
      env: {
        ...process.env,
        ZYREN_ERRATA_HOME: dir,
        ZYREN_ERRATA_PIPE: pipe,
        ZYREN_ERRATA_PORT: String(port),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const mcpResponses: any[] = [];
    const mcpDone = new Promise<void>((resolveDone, rejectDone) => {
      let buf = "";
      mcpChild.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const l of lines) {
          if (!l.trim()) continue;
          mcpResponses.push(JSON.parse(l));
          if (mcpResponses.length === 3) resolveDone();
        }
      });
      mcpChild.on("error", rejectDone);
      setTimeout(() => rejectDone(new Error("MCP_TIMEOUT")), 10_000);
    });

    mcpChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    mcpChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    mcpChild.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "errata_check",
          arguments: { query: "server refuses to start because port is taken", workspace_slug: "e2e-ws" },
        },
      }) + "\n"
    );
    await mcpDone;
    mcpChild.kill();

    expect(mcpResponses[0].result.serverInfo.name).toBe("zyren-errata");
    expect(mcpResponses[1].result.tools.length).toBe(5);
    expect(mcpResponses[2].result.content[0].text).toContain(e2.body.id);

    // 6. Archive e1 -> verify immediate eviction from in-memory vector cache!
    const arch = await pipeRequest(d.pipePath, d.token, "POST", "/api/manage", {
      id: e1.body.id,
      operation: "archive",
      reason: "Resolved permanently",
    });
    expect(arch.body.ok).toBe(true);
    const healthAfter = await pipeRequest(d.pipePath, d.token, "GET", "/api/health");
    expect(healthAfter.body.vectorCacheSize).toBe(2);

    // 7. Live curl.exe Antigravity hook roundtrip on Windows (async spawn so in-process test daemon event loop stays unblocked!)
    const curlHook = await new Promise<{ status: number; stdout: string; stderr: string }>((resolveCurl, rejectCurl) => {
      const c = spawn(
        "curl.exe",
        [
          "-sS",
          "--connect-timeout",
          "0.15",
          "--max-time",
          "0.25",
          "-X",
          "POST",
          "-H",
          `Authorization: Bearer ${d.token}`,
          "-H",
          "Content-Type: application/json",
          "--data-binary",
          "@-",
          `http://127.0.0.1:${port}/api/hook/antigravity-pre-invocation`,
        ],
        { stdio: ["pipe", "pipe", "pipe"] }
      );
      let stdout = "";
      let stderr = "";
      c.stdout.on("data", (d) => (stdout += d.toString("utf8")));
      c.stderr.on("data", (d) => (stderr += d.toString("utf8")));
      c.on("error", rejectCurl);
      c.on("close", (code) => resolveCurl({ status: code ?? 1, stdout, stderr }));
      c.stdin.end(
        JSON.stringify({
          conversationId: "e2e-conv",
          invocationNum: 0,
          lastUserInput: "Fix SQLite database locked during parallel writes",
          workspacePaths: ["D:/PROJECTS/e2e-ws"],
        })
      );
    });
    expect(curlHook.status, curlHook.stderr).toBe(0);
    const hookOut = JSON.parse(curlHook.stdout);
    expect(hookOut.injectSteps[0].systemMessage.systemMessage).toContain(e3.body.id);
  });
});
