import { sha256 } from "./utils.js";

export interface NormalizedError {
  fingerprint_hash: string | null;
  error_class: string;
  error_code: string;
  normalized_signature: string;
  raw_excerpt: string;
}

/**
 * Secret-first ordered error scrubber (runs BEFORE head+tail truncation so multi-line PEM blocks never leak!).
 */
export function scrubSecretsStateful(rawText: string, workspacePath = ""): string {
  let text = String(rawText || "");
  if (text.length > 65536) {
    text = text.slice(0, 32768) + "\n...[truncated]...\n" + text.slice(-32768);
  }
  // Strip ANSI CSI/OSC escape codes
  text = text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");

  // Stateful line-by-line PEM redaction (handles unclosed PEM blocks cleanly!)
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let inPem = false;
  for (const line of lines) {
    if (/-----BEGIN [A-Z0-9 ]*KEY-----/i.test(line)) {
      inPem = true;
      out.push("[REDACTED_PRIVATE_KEY]");
      if (/-----END [A-Z0-9 ]*KEY-----/i.test(line)) inPem = false;
      continue;
    }
    if (inPem) {
      if (/-----END [A-Z0-9 ]*KEY-----/i.test(line)) inPem = false;
      continue;
    }
    out.push(line);
  }
  text = out.join("\n");

  text = text
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]")
    .replace(/\b(?:sk_live|pk_live|rk_live|sk_test)_[0-9A-Za-z]{16,}\b/g, "[REDACTED_STRIPE_KEY]")
    .replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]")
    .replace(
      /\b(AIzaSy[0-9A-Za-z_-]{20,}|ghp_[0-9A-Za-z]{20,}|gho_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{20,}|nvapi-[0-9A-Za-z_-]{20,}|sk-(?:proj|ant|live|test|or-v1)-[0-9A-Za-z_-]{16,}|sk-[0-9A-Za-z]{32,}|hf_[0-9A-Za-z]{20,}|xai-[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{20,}|tvly-[0-9A-Za-z_-]{15,})\b/g,
      "[REDACTED_KEY]"
    )
    .replace(/(Authorization:\s*Bearer\s+)[^\s"'`]+/gi, "$1[REDACTED_TOKEN]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi, "$1[REDACTED_TOKEN]")
    .replace(/(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, "$1[REDACTED_CREDS]@")
    .replace(/((?:API_KEY|BEARER_TOKEN|SECRET|PASSWORD|TOKEN)\s*[=:]\s*["']?)[^\s"',;]{8,}/gi, "$1[REDACTED_SECRET]");

  if (workspacePath) {
    const escaped = workspacePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(escaped, "gi"), "<WORKSPACE>");
  }
  text = text
    .replace(/[A-Za-z]:\\Users\\[^\\/\s"']+/gi, "<HOME>")
    .replace(/\/(?:Users|home)\/[^/\s"']+/g, "<HOME>");

  return text;
}

export function normalizeErrorSignature(rawText: string, workspacePath = ""): NormalizedError {
  const scrubbed = scrubSecretsStateful(rawText, workspacePath);
  const allLines = scrubbed.split(/\r?\n/).map((l) => l.trimEnd());
  const windowed = allLines.length > 40 ? [...allLines.slice(0, 15), ...allLines.slice(-25)] : allLines;

  const coreLines: string[] = [];
  for (let line of windowed) {
    line = line
      .replace(/^npm\s+ERR!\s*/i, "")
      .replace(/^Command failed with exit code \d+:.*$/i, "")
      .replace(/^At line:\d+\s+char:\d+.*$/i, "")
      .replace(/^\+\s*~+.*$/i, "")
      .trim();
    if (!line) continue;
    if (/^at\s+.+\(.+:\d+:\d+\)$/.test(line) || /^at\s+\S+:\d+:\d+$/.test(line)) continue;
    if (/^File\s+"[^"]+",\s+line\s+\d+/.test(line)) continue;
    if (/^Traceback\s+\(most recent call last\):$/i.test(line)) continue;
    if (/^\.\.\.\[truncated\]\.\.\.$/.test(line)) continue;
    coreLines.push(line);
  }

  const joined = coreLines.join("\n");
  const classMatch = joined.match(/\b([A-Z][A-Za-z0-9]*(?:Error|Exception|Panic|Fault))\b/);
  const codeMatch = joined.match(
    /\b(E[A-Z0-9_]{3,}|TS\d{4}|SQLITE_[A-Z_]+|DXGI_ERROR_[A-Z_]+|HTTP[ _]\d{3}|exit (?:code|status) \d+)\b/i
  );
  const error_class = classMatch ? classMatch[1] : "";
  const error_code = codeMatch ? codeMatch[1].toUpperCase().replace(/\s+/g, "_") : "";

  const primaryLines = coreLines.filter(
    (l) =>
      (error_class && l.includes(error_class)) ||
      (error_code && l.toUpperCase().includes(error_code.replace(/_/g, " "))) ||
      (error_code && l.toUpperCase().includes(error_code)) ||
      /\b(error|failed|fatal|cannot|unable|invalid|rejected|unexpected|denied|refused)\b/i.test(l)
  );
  const selected = (primaryLines.length > 0 ? primaryLines.slice(-3) : coreLines.slice(-3)).join(" | ");

  const normalized_core = selected
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<UUID>")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<TS>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<HEX>")
    .replace(/\b(pid|port)[=: ]+\d+\b/gi, "$1=<NUM>")
    .replace(/:\d+:\d+\b/g, ":L:C")
    .replace(/\bline\s+\d+\b/gi, "line <L>")
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, "<PATH>")
    .replace(/(?:<HOME>|<WORKSPACE>)\/[^\s"'`]+/g, "<PATH>")
    .replace(/\/(?:tmp|var|etc|usr|opt)\/[^\s"'`]+/g, "<PATH>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

  const fingerprint_hash = normalized_core ? sha256(`${error_class}|${error_code}|${normalized_core}`) : null;
  const raw_excerpt = windowed.join("\n").slice(0, 600);

  return {
    fingerprint_hash,
    error_class,
    error_code,
    normalized_signature: normalized_core,
    raw_excerpt,
  };
}
