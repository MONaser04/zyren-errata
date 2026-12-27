import { describe, expect, it, afterEach } from "vitest";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  captureEphemeralCandidate,
  exportLedgerEvents,
  inspectErratum,
  manageErratum,
  markPassiveRecovery,
  openErrataDb,
  promoteErratum,
  pruneEphemeralCandidates,
  rebuildFromLedger,
  recordErratum,
  verifyErratum,
} from "../src/store.js";
import { validateCanonicalEnglish } from "../src/english_gate.js";
import { normalizeErrorSignature } from "../src/normalizer.js";

const tempDirs: string[] = [];
function mkTemp(prefix: string): string {
  const dir = join(tmpdir(), `zyren-errata-p1-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("Phase 1: Core Storage, Ledger, Zero-Delete, English Gate & Normalizer", () => {
  it("enforces Zero-Delete, Append-Only events, OWASP ASI06 CHECKs, and full lifecycle rebuild parity", () => {
    const dir = mkTemp("lifecycle");
    const db = openErrataDb(join(dir, "errata.db"));
    const ledgerDir = join(dir, "ledger");

    // 5 distinct scenarios differing only by numeric suffix must NOT collapse
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const r = recordErratum(db, {
        title: `Build failure scenario ${i}`,
        what_failed: `Running build command variant ${i}`,
        root_cause: `Missing environment variable VAR_${i}`,
        verified_fix: `Set VAR_${i}=1 before build`,
        workspace_slug: "alpha-ws",
        predicates: { os_family: "windows", shell: "powershell-5.1" },
      });
      expect(r.ok).toBe(true);
      expect(r.op).toBe("record");
      ids.push(r.id!);
    }
    expect(new Set(ids).size).toBe(5);

    // Zero-Delete & Append-Only triggers
    expect(() => db.prepare(`DELETE FROM errata WHERE id = ?`).run(ids[0])).toThrow(/ZERO_DELETE_POLICY/);
    expect(() => db.prepare(`DELETE FROM events WHERE seq = 1`).run()).toThrow(/ZERO_DELETE_POLICY/);
    expect(() => db.prepare(`UPDATE events SET actor = 'human' WHERE seq = 1`).run()).toThrow(/APPEND_ONLY_EVENTS/);

    // Direct SQLite CHECK constraints block agent_verified global/deny
    const now = new Date().toISOString();
    expect(() =>
      db
        .prepare(
          `INSERT INTO errata (id, trust_tier, enforcement, scope_level, workspace_slug, title, what_failed, root_cause, predicates_json, created_at, updated_at)
           VALUES ('BAD1', 'agent_verified', 'advisory', 'global', 'ws', 't', 'w', 'r', '{}', ?, ?)`
        )
        .run(now, now)
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      db
        .prepare(
          `INSERT INTO errata (id, trust_tier, enforcement, scope_level, workspace_slug, title, what_failed, root_cause, predicates_json, created_at, updated_at)
           VALUES ('BAD2', 'agent_verified', 'deny', 'workspace', 'ws', 't', 'w', 'r', '{}', ?, ?)`
        )
        .run(now, now)
    ).toThrow(/CHECK constraint failed/);

    // Full lifecycle mutations: verify -> promote -> mark_stale -> archive -> restore -> supersede
    expect(verifyErratum(db, { id: ids[0], outcome: "confirmed" }).confirm_count).toBe(2);
    expect(verifyErratum(db, { id: ids[0], outcome: "false_positive" }).false_positive_count).toBe(1);
    expect(promoteErratum(db, { id: ids[0], scope_level: "global" }, { actor: "agent" }).ok).toBe(false);
    expect(promoteErratum(db, { id: ids[0], scope_level: "global" }, { actor: "human" }).ok).toBe(true);
    expect(manageErratum(db, { id: ids[1], operation: "mark_stale", reason: "Fixed" }).status).toBe("stale");
    expect(manageErratum(db, { id: ids[2], operation: "archive", reason: "No longer needed" }).status).toBe("archived");
    expect(manageErratum(db, { id: ids[2], operation: "restore" }).status).toBe("active");
    const sup = manageErratum(db, {
      id: ids[3],
      operation: "supersede",
      replacement: {
        title: "Updated build scenario 4 fix",
        what_failed: "Legacy build script 4",
        root_cause: "Outdated flag in script 4",
        verified_fix: "Use --modern flag",
      },
    });
    expect(sup.ok).toBe(true);
    expect(sup.superseded_id).toBe(ids[3]);

    // Export ledger + simulate crash tail + lagging watermark
    const exp1 = exportLedgerEvents(db, ledgerDir);
    expect(exp1.exported).toBeGreaterThan(8);
    db.prepare(`UPDATE meta_state SET value = ? WHERE key = 'last_exported_seq'`).run(String(exp1.watermark - 1));
    appendFileSync(exp1.filesTouched[0], `{"seq":999,"event_id":"CRASH_TRUNC`, "utf8");

    const exp2 = exportLedgerEvents(db, ledgerDir);
    expect(exp2.truncatedBytes).toBeGreaterThan(0);
    expect(exp2.exported).toBe(0);

    // Rebuild bit-for-bit parity
    const rebuilt = rebuildFromLedger(ledgerDir, join(dir, "rebuilt.db"));
    const orig = db
      .prepare(`SELECT id, status, trust_tier, scope_level, confirm_count, false_positive_count, superseded_by FROM errata ORDER BY id`)
      .all();
    const rec = rebuilt.db
      .prepare(`SELECT id, status, trust_tier, scope_level, confirm_count, false_positive_count, superseded_by FROM errata ORDER BY id`)
      .all();
    expect(rec).toEqual(orig);

    // Tamper envelope actor in JSONL -> MUST reject!
    const raw = readFileSync(exp1.filesTouched[0], "utf8").trim().split("\n");
    const tamperedDir = join(dir, "tampered");
    mkdirSync(tamperedDir, { recursive: true });
    const obj = JSON.parse(raw[0]);
    obj.actor = "human";
    raw[0] = JSON.stringify(obj);
    writeFileSync(join(tamperedDir, "2026-12.jsonl"), raw.join("\n") + "\n", "utf8");
    expect(() => rebuildFromLedger(tamperedDir, join(dir, "tampered.db"))).toThrow(/CHECKSUM_MISMATCH/);

    expect(inspectErratum(db, ids[0])?.events.length).toBeGreaterThanOrEqual(4);
    rebuilt.db.close();
    db.close();
  });

  it("enforces hardened canonical English gate without false rejections", () => {
    const passCases = [
      "PowerShell 5.1 doesn't support '&&' and won't chain commands",
      "Python cp1252 fails on Arabic path `مشروع` when stdout is redirected",
      'Encoding error on CJK directory "测试目录" under Windows console',
      "Use uint8array with utf8mb4 and base64url instead of sha256sum in k8s e2e tests",
      "Hardware encoder h264 drops frames at p95 latency under win32api driver v2",
    ];
    const failCases = [
      "Don't use هذا الكود because it doesn't work",
      "الخطأ ده بيحصل لما نشغل البيلد",
      "Fehler beim Build mit Node",
      "Erreur dans le script pour la connexion avec SQLite",
      "msh shghal 3shan port 8080 busy",
    ];
    for (const t of passCases) expect(validateCanonicalEnglish({ title: t }).ok).toBe(true);
    for (const t of failCases) expect(validateCanonicalEnglish({ title: t }).ok).toBe(false);
  });

  it("scrubs split PEM keys & secrets BEFORE truncation and keeps fingerprints stack-independent", () => {
    const secret = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC9SECRET";
    const stderr = [
      ...Array.from({ length: 12 }, (_, i) => `line ${i} AIzaSyDUMMYKEY1234567890abcdefghi`),
      "-----BEGIN RSA PRIVATE KEY-----",
      "HEADER_SECRET_1111111111",
      secret,
      "-----END RSA PRIVATE KEY-----",
      ...Array.from({ length: 12 }, (_, i) => `    at Frame${i} (C:\\Users\\Alice\\repo\\f${i}.ts:${i}:4)`),
      "Error: EACCES permission denied on port=47821 pid=1234",
    ].join("\n");
    const norm = normalizeErrorSignature(stderr);
    expect(norm.raw_excerpt).not.toContain(secret);
    expect(norm.raw_excerpt).not.toContain("AIzaSyDUMMYKEY");
    expect(norm.raw_excerpt).not.toContain("Alice");
    expect(norm.fingerprint_hash).toBeTruthy();
  });

  it("keeps distinct predicates separate on dedup and isolates ephemeral candidates from permanent events", () => {
    const dir = mkTemp("dedup");
    const db = openErrataDb(join(dir, "errata.db"));
    const errText = "Error: EPERM operation not permitted on lockfile";

    const a = recordErratum(db, {
      title: "Lockfile EPERM under PowerShell 5.1",
      what_failed: "Renaming lockfile in PowerShell",
      root_cause: "Windows Defender lock",
      workspace_slug: "ws-d",
      error_text: errText,
      predicates: { os_family: "windows", shell: "powershell-5.1" },
    });
    const b = recordErratum(db, {
      title: "Lockfile EPERM under Bash",
      what_failed: "Renaming lockfile in Bash",
      root_cause: "MSYS2 lock",
      workspace_slug: "ws-d",
      error_text: errText,
      predicates: { os_family: "windows", shell: "bash" },
    });
    expect(a.id).not.toBe(b.id);

    const a2 = recordErratum(db, {
      title: "Lockfile EPERM under PowerShell 5.1",
      what_failed: "Renaming lockfile in PowerShell",
      root_cause: "Windows Defender lock",
      verified_fix: "Retry with 15ms backoff",
      workspace_slug: "ws-d",
      error_text: errText,
      predicates: { os_family: "windows", shell: "powershell-5.1" },
    });
    expect(a2.op).toBe("upsert_confirm");
    expect(a2.confirm_count).toBe(2);

    const evBefore = Number((db.prepare(`SELECT COUNT(*) AS c FROM events`).get() as { c: number }).c);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    for (let i = 0; i < 5; i++) {
      captureEphemeralCandidate(
        db,
        {
          workspace_slug: "ws-d",
          fingerprint_hash: `rec_${i}`,
          command_norm: `npm test ${i}`,
          last_seen_at: new Date(nowMs - 900_000 + i * 1000).toISOString(),
        },
        { nowIso }
      );
      expect(markPassiveRecovery(db, "ws-d", `npm test ${i}`)).toBe(1);
    }
    for (let i = 0; i < 520; i++) {
      captureEphemeralCandidate(
        db,
        {
          workspace_slug: "ws-d",
          fingerprint_hash: `noise_${i}`,
          command_norm: `noise ${i}`,
          last_seen_at: new Date(nowMs - 400_000 + i * 1000).toISOString(),
        },
        { nowIso }
      );
    }
    pruneEphemeralCandidates(db, nowIso, 500);
    expect(Number((db.prepare(`SELECT COUNT(*) AS c FROM ephemeral_candidates`).get() as { c: number }).c)).toBe(500);
    expect(
      Number((db.prepare(`SELECT COUNT(*) AS c FROM ephemeral_candidates WHERE recovered_later = 1`).get() as { c: number }).c)
    ).toBe(5);
    expect(Number((db.prepare(`SELECT COUNT(*) AS c FROM events`).get() as { c: number }).c)).toBe(evBefore);
    db.close();
  });
});
