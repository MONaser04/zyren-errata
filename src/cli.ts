#!/usr/bin/env node
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaths } from "./config.js";
import { ensureDaemonAndRequest, pipeRequest } from "./client.js";
import { startDaemon } from "./daemon.js";
import { startStdioMcpServer } from "./mcp.js";
import { installModels } from "./ml/manifest.js";
import { rebuildFromLedger } from "./store.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

function printUsage() {
  console.log(`ŽYREN Errata CLI v1.0.0
Usage:
  zyren-errata daemon                         Run single-writer background daemon
  zyren-errata mcp                            Run 5-tool stdio MCP server
  zyren-errata status                         Inspect live daemon, ML workers & counts
  zyren-errata ui                             Open authenticated ŽYREN FRAME dashboard
  zyren-errata shutdown                       Gracefully stop daemon
  zyren-errata models install [--seed <dir>]  Install & SHA-256 verify INT8 ONNX models
  zyren-errata rebuild                        Rebuild SQLite DB from plaintext JSONL ledger
  zyren-errata promote <id> [global|ecosystem] Human-verified promotion of erratum scope
  zyren-errata install-antigravity            Register MCP + curl.exe hooks in Antigravity
  zyren-errata install-opencode               Register MCP + native plugin in OpenCode
`);
}

function writeCurlAuthConfig(dataDir: string, tokenFile: string): string {
  const tok = readFileSync(tokenFile, "utf8").trim();
  const cfgPath = join(dataDir, "curl-auth.cfg");
  writeFileSync(
    cfgPath,
    `header = "Authorization: Bearer ${tok}"\nheader = "Content-Type: application/json"\n`,
    { encoding: "utf8", mode: 0o600 }
  );
  return cfgPath;
}

function buildAntigravityCurlHook(endpoint: string, curlCfgPath: string, port: number): string {
  // P0-5 proven 5.5x faster than Node on Windows (~18ms warm), zero token on CLI args, guaranteed exit 0 fail-open!
  const safeCfg = curlCfgPath.replace(/\\/g, "/");
  if (process.platform === "win32") {
    return `curl.exe -sS -K "${safeCfg}" --connect-timeout 0.20 --max-time 0.50 -X POST --data-binary @- http://127.0.0.1:${port}${endpoint} 2>nul || echo {}`;
  }
  return `curl -sS -K "${safeCfg}" --connect-timeout 0.20 --max-time 0.50 -X POST --data-binary @- http://127.0.0.1:${port}${endpoint} 2>/dev/null || echo "{}"`;
}

async function installAntigravity() {
  const paths = resolvePaths();
  // Ensure daemon has booted once so .token exists!
  await ensureDaemonAndRequest("GET", "/health");
  const curlCfgPath = writeCurlAuthConfig(paths.dataDir, paths.tokenFile);

  const configDir = join(homedir(), ".gemini", "config");
  mkdirSync(configDir, { recursive: true });

  // 1. Register stdio MCP server in ~/.gemini/config/mcp_config.json
  const mcpPath = join(configDir, "mcp_config.json");
  const mcpCfg = existsSync(mcpPath) ? JSON.parse(readFileSync(mcpPath, "utf8")) : { mcpServers: {} };
  mcpCfg.mcpServers = mcpCfg.mcpServers || {};
  mcpCfg.mcpServers["zyren-errata"] = {
    command: "node",
    args: [join(REPO_ROOT, "dist", "mcp.js").replace(/\\/g, "/")],
  };
  writeFileSync(mcpPath, JSON.stringify(mcpCfg, null, 2) + "\n", "utf8");

  // 2. Register ultra-fast curl.exe hooks in ~/.gemini/config/hooks.json
  const hooksPath = join(configDir, "hooks.json");
  const hooksCfg = existsSync(hooksPath) ? JSON.parse(readFileSync(hooksPath, "utf8")) : {};
  hooksCfg["zyren-errata-guard"] = {
    enabled: true,
    SessionStart: [
      {
        type: "command",
        command: buildAntigravityCurlHook("/api/hook/antigravity-session-start", curlCfgPath, paths.httpPort),
        timeout: 3,
      },
    ],
    PreInvocation: [
      {
        type: "command",
        command: buildAntigravityCurlHook("/api/hook/antigravity-pre-invocation", curlCfgPath, paths.httpPort),
        timeout: 3,
      },
    ],
    PostToolUse: [
      {
        matcher: "run_command|edit_file|write_file",
        hooks: [
          {
            type: "command",
            command: buildAntigravityCurlHook("/api/hook/antigravity-post-tool", curlCfgPath, paths.httpPort),
            timeout: 3,
          },
        ],
      },
    ],
  };
  writeFileSync(hooksPath, JSON.stringify(hooksCfg, null, 2) + "\n", "utf8");

  console.log(JSON.stringify({ ok: true, harness: "antigravity", mcpPath, hooksPath, curlCfgPath }, null, 2));
}

async function installOpenCode() {
  // Ensure daemon has booted once so .token exists!
  await ensureDaemonAndRequest("GET", "/health");

  const ocDir = join(homedir(), ".config", "opencode");
  const pluginsDir = join(ocDir, "plugins");
  mkdirSync(pluginsDir, { recursive: true });

  // 1. Copy native OpenCode plugin into ~/.config/opencode/plugins/zyren-errata-guard.js
  const srcPlugin = join(REPO_ROOT, "src", "hooks", "opencode_plugin.js");
  const destPlugin = join(pluginsDir, "zyren-errata-guard.js");
  copyFileSync(srcPlugin, destPlugin);

  // 2. Register stdio MCP server in ~/.config/opencode/opencode.json
  const ocPath = join(ocDir, "opencode.json");
  const ocCfg = existsSync(ocPath) ? JSON.parse(readFileSync(ocPath, "utf8")) : {};
  ocCfg.mcp = ocCfg.mcp || {};
  ocCfg.mcp["zyren-errata"] = {
    type: "local",
    command: ["node", join(REPO_ROOT, "dist", "mcp.js").replace(/\\/g, "/")],
    enabled: true,
  };
  writeFileSync(ocPath, JSON.stringify(ocCfg, null, 2) + "\n", "utf8");

  console.log(JSON.stringify({ ok: true, harness: "opencode", ocPath, destPlugin }, null, 2));
}

async function main() {
  const [, , cmd, sub, ...rest] = process.argv;
  const paths = resolvePaths();

  if (!cmd || cmd === "-h" || cmd === "--help") {
    printUsage();
    return;
  }

  if (cmd === "daemon") {
    await startDaemon({ exitOnElectionLoss: true });
    return;
  }

  if (cmd === "mcp") {
    startStdioMcpServer();
    return;
  }

  if (cmd === "status") {
    const res = await ensureDaemonAndRequest("GET", "/api/health");
    console.log(JSON.stringify(res.body, null, 2));
    return;
  }

  if (cmd === "shutdown") {
    if (!existsSync(paths.tokenFile)) {
      console.log(JSON.stringify({ ok: true, message: "not_running" }));
      return;
    }
    const tok = readFileSync(paths.tokenFile, "utf8").trim();
    try {
      const res = await pipeRequest(paths.pipePath, tok, "POST", "/internal/shutdown", null, 1000);
      console.log(JSON.stringify(res.body));
    } catch {
      console.log(JSON.stringify({ ok: true, message: "already_stopped" }));
    }
    return;
  }

  if (cmd === "ui") {
    const res = await ensureDaemonAndRequest("POST", "/internal/auth/bootstrap-nonce");
    const url = res.body?.url;
    if (!url) throw new Error("Failed to mint bootstrap nonce");
    console.log(`Opening authenticated dashboard: ${url}`);
    if (process.platform === "win32") {
      // rundll32 passes the exact URL verbatim to the default browser with zero cmd.exe '=' or '&' mangling
      spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
    return;
  }

  if (cmd === "models" && sub === "install") {
    const seedIdx = rest.indexOf("--seed");
    const localSeedDir = seedIdx >= 0 ? rest[seedIdx + 1] : undefined;
    const result = await installModels(paths.modelsDir, {
      localSeedDir,
      onProgress: (m) => console.log(m),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cmd === "rebuild") {
    const target = `${paths.dbPath}.rebuilt`;
    const r = rebuildFromLedger(paths.ledgerDir, target);
    r.db.close();
    console.log(JSON.stringify({ ok: true, replayed: r.replayed, warnings: r.warnings, outputDb: target }, null, 2));
    return;
  }

  if (cmd === "promote" && sub) {
    const scope = rest[0] === "ecosystem" ? "ecosystem" : "global";
    const res = await ensureDaemonAndRequest("POST", "/api/promote", { id: sub, scope_level: scope });
    console.log(JSON.stringify(res.body, null, 2));
    return;
  }

  if (cmd === "install-antigravity") {
    await installAntigravity();
    return;
  }

  if (cmd === "install-opencode") {
    await installOpenCode();
    return;
  }

  printUsage();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error("[zyren-errata] error:", err?.message || err);
  process.exit(1);
});
