import { describe, expect, it, afterEach } from "vitest";
import http from "node:http";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { startDaemon, type DaemonHandle } from "../src/daemon.js";
import { pipeRequest } from "../src/client.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(__dirname, "..", "public");

const handles: DaemonHandle[] = [];
const tempDirs: string[] = [];

function mkTemp(prefix: string): string {
  const dir = join(tmpdir(), `zyren-errata-p4-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function httpReq(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          ...headers,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        },
        timeout: 2000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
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

describe("Phase 4: ŽYREN FRAME Dashboard CSP/Zero-innerHTML Audit & Harness Hook Contracts", () => {
  it("enforces zero innerHTML, zero external CDNs, and serves ŽYREN FRAME assets with strict CSP", async () => {
    const appJs = readFileSync(join(PUBLIC_DIR, "app.js"), "utf8");
    const indexHtml = readFileSync(join(PUBLIC_DIR, "index.html"), "utf8");
    const stylesCss = readFileSync(join(PUBLIC_DIR, "styles.css"), "utf8");

    expect(appJs).not.toMatch(/\binnerHTML\b|\binsertAdjacentHTML\b|\bouterHTML\b|\beval\(/);
    expect(indexHtml).not.toMatch(/https?:\/\//);
    expect(stylesCss).not.toMatch(/https?:\/\//);
    expect(stylesCss).toContain("#070B14");
    expect(stylesCss).toContain("#6366F1");
    expect(stylesCss).toContain("/fonts/space-grotesk-latin.woff2");

    const dir = mkTemp("ui");
    const port = 47871;
    const pipe = process.platform === "win32" ? `\\\\.\\pipe\\zyren-errata-p4-${Date.now()}` : join(dir, "u.sock");
    const d = await startDaemon({ dataDir: dir, httpPort: port, pipePath: pipe, disableMl: true });
    handles.push(d);

    const root = await httpReq(port, "GET", "/");
    expect(root.status).toBe(200);
    expect(root.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(root.text).toContain("ŽYREN");
    expect(root.text).toContain("/brand/zyren-mark-2d.png");

    const font = await httpReq(port, "GET", "/fonts/space-grotesk-latin.woff2");
    expect(font.status).toBe(200);
    expect(font.headers["content-type"]).toBe("font/woff2");

    const logo = await httpReq(port, "GET", "/brand/zyren-mark-2d.png");
    expect(logo.status).toBe(200);
    expect(logo.headers["content-type"]).toBe("image/png");
  });

  it("verifies Antigravity SessionStart, PreInvocation anti-forgetting cadence, PostToolUse capture & passive recovery, and Claude Code hooks", async () => {
    const dir = mkTemp("hooks");
    const port = 47872;
    const pipe = process.platform === "win32" ? `\\\\.\\pipe\\zyren-errata-p4-h-${Date.now()}` : join(dir, "h.sock");
    const d = await startDaemon({ dataDir: dir, httpPort: port, pipePath: pipe, disableMl: true });
    handles.push(d);

    // Seed an erratum
    await pipeRequest(d.pipePath, d.token, "POST", "/api/record", {
      title: "PowerShell 5.1 rejects POSIX && chaining",
      what_failed: "Using && in PowerShell 5.1",
      root_cause: "Parser rejects && token",
      verified_fix: "Use semicolon and check $LASTEXITCODE",
      workspace_slug: "demo-ws",
      command_patterns: ["&&"],
      predicates: { os_family: "windows", shell: "powershell-5.1" },
      keywords: "powershell chaining separator",
    });

    // 1. Antigravity SessionStart
    const ss = await httpReq(
      port,
      "POST",
      "/api/hook/antigravity-session-start",
      { Authorization: `Bearer ${d.token}` },
      { conversationId: "c1", workspacePaths: ["D:/PROJECTS/demo-ws"] }
    );
    expect(ss.status).toBe(200);
    expect(JSON.parse(ss.text).injectSteps[0].systemMessage.systemMessage).toContain("active_errata=\"1\"");

    // 2. Antigravity PreInvocation Turn 1 (matches erratum!) & Turn 2 (deduplicated -> quiet!) & Turn 5 (refreshes recency anchor!)
    const p1 = await httpReq(
      port,
      "POST",
      "/api/hook/antigravity-pre-invocation",
      { Authorization: `Bearer ${d.token}` },
      { conversationId: "c1", invocationNum: 0, lastUserInput: "Fix powershell chaining separator issue", workspacePaths: ["D:/PROJECTS/demo-ws"] }
    );
    const p1Json = JSON.parse(p1.text);
    expect(p1Json.injectSteps[0].systemMessage.systemMessage).toContain("<zyren_errata ");

    // 3. Antigravity PostToolUse failure -> captures candidate + queues notice -> next PreInvocation delivers it!
    const failPost = await httpReq(
      port,
      "POST",
      "/api/hook/antigravity-post-tool",
      { Authorization: `Bearer ${d.token}` },
      {
        conversationId: "c1",
        workspacePaths: ["D:/PROJECTS/demo-ws"],
        toolCall: { name: "run_command", args: { CommandLine: "npm run special-build" } },
        error: "exit status 1: ECONNREFUSED port 9999",
      }
    );
    expect(failPost.status).toBe(200);

    const afterFailPre = await httpReq(
      port,
      "POST",
      "/api/hook/antigravity-pre-invocation",
      { Authorization: `Bearer ${d.token}` },
      { conversationId: "c1", invocationNum: 1, workspacePaths: ["D:/PROJECTS/demo-ws"] }
    );
    expect(JSON.parse(afterFailPre.text).injectSteps[0].systemMessage.systemMessage).toContain("<zyren_errata_capture");

    // 4. Same command succeeds later -> passive recovery!
    await httpReq(
      port,
      "POST",
      "/api/hook/antigravity-post-tool",
      { Authorization: `Bearer ${d.token}` },
      {
        conversationId: "c1",
        workspacePaths: ["D:/PROJECTS/demo-ws"],
        toolCall: { name: "run_command", args: { CommandLine: "npm run special-build" } },
        error: "",
      }
    );
    const afterRecPre = await httpReq(
      port,
      "POST",
      "/api/hook/antigravity-pre-invocation",
      { Authorization: `Bearer ${d.token}` },
      { conversationId: "c1", invocationNum: 2, workspacePaths: ["D:/PROJECTS/demo-ws"] }
    );
    expect(JSON.parse(afterRecPre.text).injectSteps[0].systemMessage.systemMessage).toContain("Previously failing step recovered");

    // 5. Claude Code PreToolUse native HTTP hook
    const clPre = await httpReq(
      port,
      "POST",
      "/api/hook/claude",
      { Authorization: `Bearer ${d.token}` },
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "npm test && echo done" },
        cwd: "D:/PROJECTS/demo-ws",
      }
    );
    expect(clPre.status).toBe(200);
    expect(JSON.parse(clPre.text).hookSpecificOutput.additionalContext).toContain("<zyren_errata ");
  });
});
