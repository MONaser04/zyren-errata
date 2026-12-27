import { createHash } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

export const DEFAULT_HTTP_PORT = 47821;
export const SCHEMA_VERSION = 1;

export function resolveDataDir(): string {
  const override = process.env.ZYREN_ERRATA_HOME?.trim();
  if (override) return override;
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local");
    return join(localAppData, "zyren-errata");
  }
  return join(homedir(), ".zyren-errata");
}

export function resolveHttpPort(): number {
  const raw = process.env.ZYREN_ERRATA_PORT?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535) return parsed;
  }
  return DEFAULT_HTTP_PORT;
}

export function resolvePipePath(dataDir = resolveDataDir()): string {
  const override = process.env.ZYREN_ERRATA_PIPE?.trim();
  if (override) return override;
  if (process.platform === "win32") {
    let uname = "user";
    try {
      uname = userInfo().username || process.env.USERNAME || "user";
    } catch {
      uname = process.env.USERNAME || "user";
    }
    const suffix = createHash("sha256")
      .update(`${uname.toLowerCase()}|${dataDir.toLowerCase()}`)
      .digest("hex")
      .slice(0, 12);
    return `\\\\.\\pipe\\zyren-errata-${suffix}`;
  }
  return join(dataDir, "daemon.sock");
}

export function resolvePaths(dataDir = resolveDataDir()) {
  return {
    dataDir,
    dbPath: join(dataDir, "errata.db"),
    ledgerDir: join(dataDir, "ledger"),
    modelsDir: join(dataDir, "models"),
    tokenFile: join(dataDir, ".token"),
    runtimeFile: join(dataDir, "runtime.json"),
    spawnLockFile: join(dataDir, "daemon.spawn.lock"),
    pipePath: resolvePipePath(dataDir),
    httpPort: resolveHttpPort(),
  };
}
