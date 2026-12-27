import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CheckQueryInput, ErratumRow, InvalidatorSpec, PredicatesSpec } from "./ports.js";
import { globMatch, satisfiesSemver, sha256 } from "./utils.js";

export interface PreconditionVerdict {
  decision: "EXACT" | "PARTIAL" | "DROP";
  reason?: string;
  unverified: string[];
}

export function evaluatePreconditions(
  erratum: Pick<ErratumRow, "scope_level" | "workspace_slug" | "predicates_json" | "path_globs_json">,
  query: CheckQueryInput
): PreconditionVerdict {
  const preds: PredicatesSpec = JSON.parse(erratum.predicates_json || "{}");
  const pathGlobs: string[] = JSON.parse(erratum.path_globs_json || "[]");

  if (erratum.scope_level === "workspace") {
    if (!query.workspace_slug || erratum.workspace_slug !== query.workspace_slug) {
      return { decision: "DROP", reason: "workspace_mismatch", unverified: [] };
    }
  }

  const env = query.env || {};
  const unverified: string[] = [];

  // Positive predicates (AND across fields & array items; OR across path_globs)
  if (preds.os_family && preds.os_family !== "any") {
    if (!env.os_family) unverified.push("os_family");
    else if (env.os_family !== preds.os_family) return { decision: "DROP", reason: "os_mismatch", unverified };
  }

  if (preds.shell && preds.shell !== "any") {
    if (!env.shell) unverified.push("shell");
    else if (env.shell !== preds.shell) return { decision: "DROP", reason: "shell_mismatch", unverified };
  }

  if (Array.isArray(preds.runtime)) {
    for (const req of preds.runtime) {
      const actual = env.runtime?.[req.name];
      if (!actual) unverified.push(`runtime:${req.name}`);
      else if (satisfiesSemver(actual, req.semver_range) === false) {
        return { decision: "DROP", reason: `runtime_mismatch:${req.name}`, unverified };
      }
    }
  }

  if (Array.isArray(preds.packages)) {
    for (const req of preds.packages) {
      const actual = env.packages?.[req.name];
      if (!actual) unverified.push(`packages:${req.name}`);
      else if (satisfiesSemver(actual, req.semver_range) === false) {
        return { decision: "DROP", reason: `package_mismatch:${req.name}`, unverified };
      }
    }
  }

  if (Array.isArray(pathGlobs) && pathGlobs.length > 0) {
    if (!Array.isArray(query.files) || query.files.length === 0) {
      unverified.push("path_globs");
    } else {
      const anyHit = query.files.some((f) => pathGlobs.some((g) => globMatch(g, f)));
      if (!anyHit) return { decision: "DROP", reason: "path_glob_mismatch", unverified };
    }
  }

  // Exclude predicates (OR across fields & array items: MATCH->DROP, UNKNOWN->PARTIAL, MISMATCH->OK)
  const excl = preds.exclude || {};
  if (Array.isArray(excl.os_family) && excl.os_family.length > 0) {
    if (!env.os_family) unverified.push("exclude:os_family");
    else if (excl.os_family.includes(env.os_family)) {
      return { decision: "DROP", reason: "exclude_os_match", unverified };
    }
  }
  if (Array.isArray(excl.shell) && excl.shell.length > 0) {
    if (!env.shell) unverified.push("exclude:shell");
    else if (excl.shell.includes(env.shell)) {
      return { decision: "DROP", reason: "exclude_shell_match", unverified };
    }
  }
  if (Array.isArray(excl.runtime)) {
    for (const ex of excl.runtime) {
      const actual = env.runtime?.[ex.name];
      if (!actual) unverified.push(`exclude:runtime:${ex.name}`);
      else if (satisfiesSemver(actual, ex.semver_range) === true) {
        return { decision: "DROP", reason: `exclude_runtime_match:${ex.name}`, unverified };
      }
    }
  }
  if (Array.isArray(excl.packages)) {
    for (const ex of excl.packages) {
      const actual = env.packages?.[ex.name];
      if (!actual) unverified.push(`exclude:packages:${ex.name}`);
      else if (satisfiesSemver(actual, ex.semver_range) === true) {
        return { decision: "DROP", reason: `exclude_package_match:${ex.name}`, unverified };
      }
    }
  }

  return {
    decision: unverified.length === 0 ? "EXACT" : "PARTIAL",
    unverified,
  };
}

/** Fast coarse pre-filter used BEFORE RRF to prevent out-of-OS/out-of-shell global rows starving local hits. */
export function passesCoarseEnvFilter(
  erratum: Pick<ErratumRow, "scope_level" | "workspace_slug" | "predicates_json">,
  query: CheckQueryInput
): boolean {
  if (erratum.scope_level === "workspace") {
    if (!query.workspace_slug || erratum.workspace_slug !== query.workspace_slug) return false;
  }
  const env = query.env;
  if (!env) return true;
  try {
    const preds: PredicatesSpec = JSON.parse(erratum.predicates_json || "{}");
    if (env.os_family && preds.os_family && preds.os_family !== "any" && preds.os_family !== env.os_family) {
      return false;
    }
    if (env.shell && preds.shell && preds.shell !== "any" && preds.shell !== env.shell) {
      return false;
    }
    if (env.os_family && preds.exclude?.os_family?.includes(env.os_family)) return false;
    if (env.shell && preds.exclude?.shell?.includes(env.shell)) return false;
  } catch {
    return true;
  }
  return true;
}

export class InvalidatorCache {
  private lockCache = new Map<string, { mtimeMs: number; size: number; versions: Map<string, string> }>();
  private fileHashCache = new Map<string, { mtimeMs: number; size: number; sha256: string }>();

  getPackageVersion(workspaceRoot: string | undefined, pkgName: string): string | null {
    if (!workspaceRoot) return null;
    const lockPath = join(workspaceRoot, "package-lock.json");
    if (existsSync(lockPath)) {
      try {
        const st = statSync(lockPath);
        const cached = this.lockCache.get(lockPath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          return cached.versions.get(pkgName) ?? null;
        }
        const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as {
          packages?: Record<string, { version?: string }>;
        };
        const versions = new Map<string, string>();
        if (parsed.packages && typeof parsed.packages === "object") {
          for (const [k, v] of Object.entries(parsed.packages)) {
            if (k.startsWith("node_modules/") && v && typeof v.version === "string") {
              versions.set(k.slice("node_modules/".length), v.version);
            }
          }
        }
        this.lockCache.set(lockPath, { mtimeMs: st.mtimeMs, size: st.size, versions });
        return versions.get(pkgName) ?? null;
      } catch {
        return null;
      }
    }
    return null;
  }

  getFileSha256(workspaceRoot: string | undefined, relPath: string): string | null {
    if (!workspaceRoot) return null;
    const full = join(workspaceRoot, relPath);
    if (!existsSync(full)) return null;
    try {
      const st = statSync(full);
      const cached = this.fileHashCache.get(full);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached.sha256;
      }
      const h = sha256(readFileSync(full, "utf8"));
      this.fileHashCache.set(full, { mtimeMs: st.mtimeMs, size: st.size, sha256: h });
      return h;
    } catch {
      return null;
    }
  }

  evaluateDynamicInvalidators(erratum: Pick<ErratumRow, "invalidators_json">, workspaceRoot?: string): string[] {
    if (!workspaceRoot) return [];
    let invs: InvalidatorSpec[] = [];
    try {
      invs = JSON.parse(erratum.invalidators_json || "[]");
    } catch {
      return [];
    }
    const tripped: string[] = [];
    for (const inv of invs) {
      if (inv.kind === "package_version") {
        const ver = this.getPackageVersion(workspaceRoot, inv.name);
        if (ver && satisfiesSemver(ver, inv.fixed_in) === true) {
          tripped.push(`${inv.name}@${ver}`);
        }
      } else if (inv.kind === "file_sha256") {
        const current = this.getFileSha256(workspaceRoot, inv.rel_path);
        if (current && current !== inv.recorded_sha256) {
          tripped.push(`file:${inv.rel_path}`);
        }
      }
    }
    return tripped;
  }
}
