/**
 * ŽYREN Errata — Native OpenCode Plugin (`zyren-errata-guard.js`)
 *
 * Anti-Forgetting, Token-Efficient Cross-Agent Failure Guardrail:
 * 1. `experimental.chat.system.transform`: Injects a compact recency-tail guardrail anchor + live
 *    pre-matched workspace errata so agents NEVER forget Errata discipline even in 100-turn chats!
 * 2. `tool.execute.before`: Direct <2ms loopback HTTP Pre-Action check on shell/write tools.
 * 3. `tool.execute.after`: Captures failures into ephemeral_candidates, injects matching errata or
 *    a concise canonical-English `errata_record` reminder, and detects passive recovery.
 * 100% Fail-Open: never blocks or crashes OpenCode if daemon is stopped.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

function resolveDataDir() {
  if (process.env.ZYREN_ERRATA_HOME?.trim()) return process.env.ZYREN_ERRATA_HOME.trim();
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local");
    return join(local, "zyren-errata");
  }
  return join(homedir(), ".zyren-errata");
}

function readDaemonAuth() {
  const dir = resolveDataDir();
  const tokPath = join(dir, ".token");
  const rtPath = join(dir, "runtime.json");
  if (!existsSync(tokPath)) return null;
  let port = Number(process.env.ZYREN_ERRATA_PORT || "47821");
  if (existsSync(rtPath)) {
    try {
      const rt = JSON.parse(readFileSync(rtPath, "utf8"));
      if (rt?.httpPort) port = Number(rt.httpPort);
    } catch {}
  }
  const token = readFileSync(tokPath, "utf8").trim();
  return token ? { baseUrl: `http://127.0.0.1:${port}`, token } : null;
}

async function postDaemon(path, body, timeoutMs = 150) {
  const auth = readDaemonAuth();
  if (!auth) return null;
  try {
    const resp = await fetch(`${auth.baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

const GUARDED_TOOL_RE = /^(?:bash|shell|run_command|edit|write|patch|apply_patch|multiedit|create_file|edit_file|write_file)$/i;

export const ZyrenErrataGuardPlugin = async ({ directory }) => {
  const wsPath = String(directory || process.cwd()).replace(/[\\/]+$/, "");
  const wsSlug = basename(wsPath) || "general";
  let pendingPostNotice = "";
  const injectedIds = new Set();

  return {
    "experimental.chat.system.transform": async (_input, output) => {
      if (!output || !Array.isArray(output.system)) return;
      const lines = [
        `<zyren_errata_guard workspace="${wsSlug}">MANDATORY: Before non-trivial commands/edits call zyren-errata errata_check. After ANY non-trivial error or dead end, record its root cause, triggering conditions, and verified fix in CANONICAL ENGLISH via errata_record (even during Arabic chats).</zyren_errata_guard>`,
      ];
      if (pendingPostNotice) {
        lines.push(pendingPostNotice);
        pendingPostNotice = "";
      }
      output.system.push(lines.join("\n"));
    },

    "tool.execute.before": async (input, output) => {
      const toolName = String(input?.tool || "");
      if (!GUARDED_TOOL_RE.test(toolName)) return;
      const args = output?.args || input?.args || {};
      const action = String(args.command || args.CommandLine || args.cmd || "");
      const filePath = String(args.filePath || args.path || args.file_path || "");
      if (!action && !filePath) return;

      const res = await postDaemon(
        "/api/check",
        {
          action,
          files: filePath ? [filePath] : undefined,
          workspace_slug: wsSlug,
          workspace_path: wsPath,
          mode: "hook",
          limit: 2,
        },
        120
      );
      const hits = (res?.matches || []).filter((m) => !injectedIds.has(m.id));
      if (hits.length > 0 && res?.xml) {
        for (const m of hits) injectedIds.add(m.id);
        pendingPostNotice = res.xml;
      }
    },

    "tool.execute.after": async (input, output) => {
      const toolName = String(input?.tool || "");
      if (!GUARDED_TOOL_RE.test(toolName)) return;
      const outText = String(output?.output || "");
      const isError = Boolean(output?.error) || /\b(?:Error:|Exception:|ParserError|ERR!|exit code [1-9]|FAILED)\b/.test(outText.slice(0, 1200));
      if (!isError) return;

      const args = input?.args || {};
      const cmdNorm = String(args.command || args.CommandLine || args.filePath || args.path || "").slice(0, 200);
      const errText = String(output?.error || outText).slice(0, 4000);
      const res = await postDaemon(
        "/api/hook/antigravity-post-tool",
        {
          conversationId: String(input?.sessionID || "opencode"),
          cwd: wsPath,
          workspacePaths: [wsPath],
          toolCall: { name: toolName, args: { CommandLine: cmdNorm } },
          error: errText,
        },
        150
      );
      if (res) {
        const check = await postDaemon(
          "/api/check",
          { error_text: errText, action: cmdNorm, workspace_slug: wsSlug, workspace_path: wsPath, mode: "hook", limit: 2 },
          120
        );
        if (check?.matches?.length > 0 && check.xml) {
          pendingPostNotice = check.xml;
        } else {
          pendingPostNotice = `<zyren_errata_capture tool="${toolName}">Failure detected. Once you verify root cause & fix, record it in CANONICAL ENGLISH via errata_record.</zyren_errata_capture>`;
        }
      }
    },
  };
};
