import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { basename } from "node:path";
import type { LiveEnvironment, OsFamily, ShellFamily } from "./ports.js";

export function ulid(): string {
  const ts = Date.now().toString(36).toUpperCase().padStart(10, "0");
  const rnd = randomBytes(10).toString("hex").toUpperCase().slice(0, 16);
  return `${ts}${rnd}`;
}

export function sha256(str: string | Buffer | Uint8Array): string {
  return createHash("sha256").update(str).digest("hex");
}

export function safeTokenEqual(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

export function canonicalJson(val: unknown): string {
  if (val === null || val === undefined) return "null";
  if (typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(",")}]`;
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export interface EventEnvelope {
  seq: number;
  event_id: string;
  schema_version: number;
  ts: string;
  actor: string;
  op: string;
  erratum_id: string;
  payload_json: unknown;
}

export function computeEnvelopeSha256(env: EventEnvelope): { hash: string; canonicalPayload: string } {
  const parsed = typeof env.payload_json === "string" ? JSON.parse(env.payload_json) : env.payload_json;
  const canonicalPayload = canonicalJson(parsed);
  const preimage = JSON.stringify([
    env.seq,
    env.event_id,
    env.schema_version,
    env.ts,
    env.actor,
    env.op,
    env.erratum_id,
    canonicalPayload,
  ]);
  return { hash: sha256(preimage), canonicalPayload };
}

export function normalizeWorkspaceSlug(raw: string | undefined): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  const cleaned = trimmed.replace(/[\\/]+$/, "");
  const leaf = basename(cleaned) || cleaned;
  return leaf
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export function detectLocalEnv(): LiveEnvironment {
  const os_family: Exclude<OsFamily, "any"> =
    process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
  let shell: Exclude<ShellFamily, "any"> = os_family === "windows" ? "powershell-5.1" : "bash";
  const shEnv = (process.env.SHELL || process.env.ComSpec || "").toLowerCase();
  if (shEnv.includes("pwsh")) shell = "pwsh-7+";
  else if (shEnv.includes("zsh")) shell = "zsh";
  else if (shEnv.includes("bash")) shell = "bash";
  else if (os_family === "windows" && process.env.PSModulePath) shell = "powershell-5.1";
  else if (shEnv.includes("cmd.exe")) shell = "cmd";

  return {
    os_family,
    shell,
    runtime: { node: process.versions.node },
  };
}

// ---------------- Semver Range Matcher ----------------

function parseSemver(v: string): [number, number, number] | null {
  const m = String(v || "").trim().replace(/^v/i, "").match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

function cmpSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function satisfiesSemver(version: string, range: string): boolean | null {
  const v = parseSemver(version);
  if (!v) return null;
  const parts = String(range || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return true;
  for (const part of parts) {
    if (part.startsWith(">=")) {
      const t = parseSemver(part.slice(2));
      if (!t || cmpSemver(v, t) < 0) return false;
    } else if (part.startsWith("<=")) {
      const t = parseSemver(part.slice(2));
      if (!t || cmpSemver(v, t) > 0) return false;
    } else if (part.startsWith(">")) {
      const t = parseSemver(part.slice(1));
      if (!t || cmpSemver(v, t) <= 0) return false;
    } else if (part.startsWith("<")) {
      const t = parseSemver(part.slice(1));
      if (!t || cmpSemver(v, t) >= 0) return false;
    } else if (part.startsWith("^")) {
      const t = parseSemver(part.slice(1));
      if (!t) return false;
      const upper: [number, number, number] = t[0] > 0 ? [t[0] + 1, 0, 0] : [0, t[1] + 1, 0];
      if (cmpSemver(v, t) < 0 || cmpSemver(v, upper) >= 0) return false;
    } else if (part.startsWith("~")) {
      const t = parseSemver(part.slice(1));
      if (!t) return false;
      const upper: [number, number, number] = [t[0], t[1] + 1, 0];
      if (cmpSemver(v, t) < 0 || cmpSemver(v, upper) >= 0) return false;
    } else {
      const t = parseSemver(part.replace(/^=/, ""));
      if (!t || cmpSemver(v, t) !== 0) return false;
    }
  }
  return true;
}

// ---------------- Safe Non-Regex Glob & Command Matchers ----------------

export function globMatch(pattern: string, relPath: string): boolean {
  const p = String(pattern || "").replace(/\\/g, "/");
  const s = String(relPath || "").replace(/\\/g, "/");
  let re = "^";
  for (let i = 0; i < p.length; i++) {
    if (p[i] === "*" && p[i + 1] === "*") {
      if (p[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (p[i] === "*") {
      re += "[^/]*";
    } else if (p[i] === "?") {
      re += "[^/]";
    } else {
      re += p[i].replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re).test(s);
}

export function tokenizeCommand(cmd: string): string[] {
  return (
    String(cmd || "")
      .toLowerCase()
      .match(/&&|\|\||\|;|;|[a-z0-9._:@/\\-]+/g) || []
  );
}

export function matchCommandPattern(patternStr: string, commandStr: string): boolean {
  const pTokens = tokenizeCommand(patternStr);
  const cTokens = tokenizeCommand(commandStr);
  if (pTokens.length === 0 || cTokens.length === 0) return false;
  let pi = 0;
  for (let ci = 0; ci < cTokens.length && pi < pTokens.length; ci++) {
    if (cTokens[ci] === pTokens[pi]) pi++;
  }
  return pi === pTokens.length;
}

// ---------------- XML Breakout-Proof Escaping ----------------

export function escapeXml(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function jaccardTokens(a: string, b: string): number {
  const toSet = (s: string) => new Set(String(s || "").toLowerCase().match(/[a-z0-9_]+/g) || []);
  const sa = toSet(a);
  const sb = toSet(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}
