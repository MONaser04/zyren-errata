import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { checkReadOnlyFallback, ensureDaemonAndRequest, inspectReadOnlyFallback } from "./client.js";

const MCP_PROTOCOL_VERSION = "2025-03-26";

export const MCP_TOOLS = [
  {
    name: "errata_check",
    description:
      "Check ŽYREN Errata BEFORE non-trivial edits/commands or AFTER any failure to retrieve matching context-conditioned pitfalls, root causes, and verified fixes in canonical English. Fast (<15ms), zero false-positive blocks.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Concise English description of the task, command, or symptom." },
        error_text: { type: "string", description: "Optional raw stderr/stack trace (triggers Tier-0 exact fingerprint lookup)." },
        action: { type: "string", description: "Optional planned command or action string (Pre-Action matching)." },
        workspace_slug: { type: "string", description: "Optional project/workspace folder name." },
        workspace_path: { type: "string", description: "Optional absolute workspace root path for dynamic invalidators." },
        files: { type: "array", items: { type: "string" }, description: "Optional repo-relative file paths being edited." },
        env: { type: "object", description: "Optional live environment override (os_family, shell, runtime, packages)." },
        limit: { type: "integer", minimum: 1, maximum: 10, default: 3 },
      },
    },
  },
  {
    name: "errata_record",
    description:
      "Record a context-conditioned failure, dead end, root cause, and verified workaround into ŽYREN Errata. ALL prose fields MUST be written in CANONICAL ENGLISH even when the human conversation is in Arabic or another language. Agents record workspace-scoped errata; set propose_scope='global' or 'ecosystem' to queue human promotion.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short canonical English title (<=120 chars)." },
        what_failed: { type: "string", description: "Exact failed approach, command, or API usage in canonical English." },
        root_cause: { type: "string", description: "Verified causal reason why it failed in canonical English." },
        verified_fix: { type: "string", description: "Verified workaround or fix in canonical English." },
        verification_evidence: { type: "string", description: "Passing command, test output, or commit proving the fix." },
        error_text: { type: "string", description: "Optional raw error output for deterministic fingerprinting (secrets auto-scrubbed)." },
        workspace_slug: { type: "string", description: "Project/workspace folder name." },
        workspace_path: { type: "string", description: "Optional workspace root path." },
        predicates: {
          type: "object",
          description: "Structured triggering conditions: { os_family, shell, runtime, packages, exclude }.",
        },
        command_patterns: { type: "array", items: { type: "string" }, description: "Non-regex command token patterns." },
        path_globs: { type: "array", items: { type: "string" }, description: "Repo-relative file globs." },
        context_notes: { type: "string", description: "Optional nuanced advisory prose in canonical English." },
        invalidators: { type: "array", items: { type: "object" }, description: "Optional per-package semver or file_sha256 invalidators." },
        keywords: { type: "string", description: "Space-separated English keywords." },
        propose_scope: { type: "string", enum: ["workspace", "ecosystem", "global"], default: "workspace" },
      },
      required: ["title", "what_failed", "root_cause"],
    },
  },
  {
    name: "errata_verify",
    description:
      "Confirm a helpful erratum hit, report a false positive, mark fixed upstream, or attach a newly verified fix and proof to an existing erratum ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "ULID of the existing erratum." },
        outcome: { type: "string", enum: ["confirmed", "false_positive", "fixed_upstream", "attach_fix"] },
        verified_fix: { type: "string", description: "Canonical English verified fix (required for attach_fix)." },
        evidence: { type: "string", description: "Verification proof." },
        note: { type: "string", description: "Optional canonical English note." },
      },
      required: ["id", "outcome"],
    },
  },
  {
    name: "errata_inspect",
    description:
      "Progressive-disclosure deep inspection of a specific erratum ID: full scrubbed excerpt, predicates, invalidators, runtime stats, and bi-temporal event lineage.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "ULID of the erratum to inspect." },
      },
      required: ["id"],
    },
  },
  {
    name: "errata_manage",
    description:
      "Lifecycle management under Zero-Delete policy: supersede an erratum with an updated canonical English replacement, mark stale, reversibly archive, or restore.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "ULID of the target erratum." },
        operation: { type: "string", enum: ["supersede", "mark_stale", "archive", "restore"] },
        reason: { type: "string", description: "Short English reason." },
        replacement: { type: "object", description: "Required for operation='supersede' (same schema as errata_record)." },
      },
      required: ["id", "operation"],
    },
  },
];

export async function handleMcpRequest(msg: any, opts?: { dataDir?: string; disableMl?: boolean }): Promise<any | null> {
  if (!msg || typeof msg !== "object") return null;
  const id = msg.id ?? null;
  const method = msg.method;

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "zyren-errata", version: "1.0.0" },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
  }

  if (method === "tools/call") {
    const name = String(msg.params?.name || "");
    const args = (msg.params?.arguments || {}) as Record<string, any>;
    const reqOpts = { dataDir: opts?.dataDir, disableMl: opts?.disableMl };

    try {
      if (name === "errata_check") {
        let body: any;
        try {
          const res = await ensureDaemonAndRequest("POST", "/api/check", { ...args, mode: "mcp" }, reqOpts);
          body = res.body;
        } catch {
          body = await checkReadOnlyFallback(args, opts?.dataDir);
        }
        const text = body?.xml ? `${body.xml}\n\n${JSON.stringify({ matched: body.matches?.length ?? 0, stage: body.stage_resolved, query_ms: body.query_ms })}` : JSON.stringify(body);
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } };
      }

      if (name === "errata_record") {
        const res = await ensureDaemonAndRequest("POST", "/api/record", args, reqOpts);
        const isErr = !res.body?.ok;
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(res.body) }], isError: isErr },
        };
      }

      if (name === "errata_verify") {
        const res = await ensureDaemonAndRequest("POST", "/api/verify", args, reqOpts);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(res.body) }], isError: !res.body?.ok },
        };
      }

      if (name === "errata_inspect") {
        let body: any;
        try {
          const res = await ensureDaemonAndRequest("POST", "/api/inspect", args, reqOpts);
          body = res.body;
        } catch {
          const item = inspectReadOnlyFallback(String(args.id || ""), opts?.dataDir);
          body = item ? { ok: true, fallback: "mode_ro", item } : { ok: false, error: "not_found" };
        }
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(body) }], isError: !body?.ok },
        };
      }

      if (name === "errata_manage") {
        const res = await ensureDaemonAndRequest("POST", "/api/manage", args, reqOpts);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(res.body) }], isError: !res.body?.ok },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${name}` },
      };
    } catch (err: any) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ ok: false, error: String(err?.message || err) }) }],
          isError: true,
        },
      };
    }
  }

  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${String(method)}` } };
}

export function startStdioMcpServer(): void {
  // Eagerly ensure singleton daemon is running so IDE hooks & OpenCode plugin hit a live daemon immediately!
  void ensureDaemonAndRequest("GET", "/health", null, { timeoutMs: 1500, autoStart: true }).catch(() => {});
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: any;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    void handleMcpRequest(parsed).then((resp) => {
      if (resp) {
        process.stdout.write(JSON.stringify(resp) + "\n");
      }
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startStdioMcpServer();
}
