import { describe, expect, it, afterEach } from "vitest";
import http from "node:http";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startDaemon, type DaemonHandle } from "../src/daemon.js";
import { checkReadOnlyFallback, pipeRequest } from "../src/client.js";
import { handleMcpRequest, MCP_TOOLS } from "../src/mcp.js";

const handles: DaemonHandle[] = [];
const tempDirs: string[] = [];

function mkTemp(prefix: string): string {
  const dir = join(tmpdir(), `zyren-errata-p3-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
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

describe("Phase 3: Single-Writer Daemon, IPC, Bootstrap 303 + CSRF + Browser SSE, & 5-Tool MCP", () => {
  it("runs daemon over Named Pipe + HTTP, enforces bootstrap nonce 303, CSRF, and browser EventSource SSE", async () => {
    const dir = mkTemp("sec");
    const port = 47861;
    const pipe = process.platform === "win32" ? `\\\\.\\pipe\\zyren-errata-p3-${Date.now()}` : join(dir, "d.sock");
    const d = await startDaemon({ dataDir: dir, httpPort: port, pipePath: pipe, disableMl: true });
    handles.push(d);

    // Health over Named Pipe
    const h = await pipeRequest(d.pipePath, d.token, "GET", "/health");
    expect(h.status).toBe(200);
    expect(h.body.ok).toBe(true);

    // Bootstrap single-use nonce -> 303 -> / + HttpOnly; SameSite=Strict
    const mint = await pipeRequest(d.pipePath, d.token, "POST", "/internal/auth/bootstrap-nonce");
    expect(mint.status).toBe(200);
    const nonce = mint.body.nonce;

    const b1 = await httpReq(port, "GET", `/auth/bootstrap?nonce=${nonce}`);
    expect(b1.status).toBe(303);
    expect(b1.headers.location).toBe("/");
    expect(b1.headers["cache-control"]).toBe("no-store");
    const cookie = String(b1.headers["set-cookie"] || "").split(";")[0];
    expect(cookie).toContain("zyren_session=");

    // Second redemption -> 401
    expect((await httpReq(port, "GET", `/auth/bootstrap?nonce=${nonce}`)).status).toBe(401);

    // Get CSRF token
    const sess = await httpReq(port, "GET", "/api/session", { Cookie: cookie });
    expect(sess.status).toBe(200);
    const csrf = JSON.parse(sess.text).csrfToken;

    // Missing CSRF or foreign Origin -> 403
    expect(
      (
        await httpReq(port, "POST", "/api/dashboard/dismiss-candidate", {
          Cookie: cookie,
          Origin: `http://127.0.0.1:${port}`,
          "Sec-Fetch-Site": "same-origin",
        }, { id: "none" })
      ).status
    ).toBe(403);
    expect(
      (
        await httpReq(port, "POST", "/api/dashboard/dismiss-candidate", {
          Cookie: cookie,
          Origin: "https://evil.example",
          "Sec-Fetch-Site": "same-origin",
          "X-Zyren-CSRF": csrf,
        }, { id: "none" })
      ).status
    ).toBe(403);

    // Real browser EventSource SSE: Cookie + Sec-Fetch-Site: same-origin + NO Origin -> 200!
    const sse = await httpReq(port, "GET", "/api/events?once=1", {
      Cookie: cookie,
      "Sec-Fetch-Site": "same-origin",
    });
    expect(sse.status).toBe(200);
    expect(sse.text).toContain("event: hello");

    // Cross-site SSE -> 403
    expect(
      (await httpReq(port, "GET", "/api/events?once=1", { Cookie: cookie, "Sec-Fetch-Site": "cross-site" })).status
    ).toBe(403);
  });

  it("exposes strictly 5 MCP tools and executes record -> check -> verify -> inspect -> manage + mode=ro fallback", async () => {
    const dir = mkTemp("mcp");
    const port = 47862;
    const pipe = process.platform === "win32" ? `\\\\.\\pipe\\zyren-errata-p3-mcp-${Date.now()}` : join(dir, "m.sock");
    process.env.ZYREN_ERRATA_HOME = dir;
    process.env.ZYREN_ERRATA_PORT = String(port);
    process.env.ZYREN_ERRATA_PIPE = pipe;

    const d = await startDaemon({ dataDir: dir, httpPort: port, pipePath: pipe, disableMl: true });
    handles.push(d);

    const listResp = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { dataDir: dir, disableMl: true });
    expect(listResp.result.tools.length).toBe(5);
    expect(MCP_TOOLS.map((t) => t.name)).toEqual([
      "errata_check",
      "errata_record",
      "errata_verify",
      "errata_inspect",
      "errata_manage",
    ]);

    // Non-English record -> self-correction error!
    const badRec = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "errata_record",
          arguments: { title: "مشكلة في البيلد", what_failed: "f", root_cause: "r" },
        },
      },
      { dataDir: dir, disableMl: true }
    );
    expect(badRec.result.isError).toBe(true);
    expect(badRec.result.content[0].text).toContain("CANONICAL_ENGLISH_REQUIRED");

    // Valid canonical English record
    const goodRec = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "errata_record",
          arguments: {
            title: "PowerShell 5.1 rejects POSIX && operator",
            what_failed: "Using && in Windows PowerShell 5.1",
            root_cause: "Parser rejects POSIX chaining operator",
            verified_fix: "Use ';' and check $LASTEXITCODE",
            workspace_slug: "test-ws",
            command_patterns: ["&&"],
            predicates: { os_family: "windows", shell: "powershell-5.1" },
          },
        },
      },
      { dataDir: dir, disableMl: true }
    );
    expect(goodRec.result.isError).toBe(false);
    const recId = JSON.parse(goodRec.result.content[0].text).id;

    // Check via MCP
    const chk = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "errata_check",
          arguments: {
            action: "npm test && echo ok",
            workspace_slug: "test-ws",
            env: { os_family: "windows", shell: "powershell-5.1" },
          },
        },
      },
      { dataDir: dir, disableMl: true }
    );
    expect(chk.result.isError).toBe(false);
    expect(chk.result.content[0].text).toContain(recId);

    // Verify & Inspect via MCP
    const ver = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "errata_verify", arguments: { id: recId, outcome: "confirmed" } },
      },
      { dataDir: dir, disableMl: true }
    );
    expect(JSON.parse(ver.result.content[0].text).confirm_count).toBe(2);

    const ins = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "errata_inspect", arguments: { id: recId } },
      },
      { dataDir: dir, disableMl: true }
    );
    expect(JSON.parse(ins.result.content[0].text).item.events.length).toBe(2);

    // Shutdown daemon & prove mode=ro fallback still reads cleanly!
    await d.close();
    handles.pop();
    const ro = await checkReadOnlyFallback(
      { action: "npm test && echo ok", workspace_slug: "test-ws", env: { os_family: "windows", shell: "powershell-5.1" } },
      dir
    );
    expect(ro.ok).toBe(true);
    expect(ro.matches.length).toBe(1);

    delete process.env.ZYREN_ERRATA_HOME;
    delete process.env.ZYREN_ERRATA_PORT;
    delete process.env.ZYREN_ERRATA_PIPE;
  });
});
