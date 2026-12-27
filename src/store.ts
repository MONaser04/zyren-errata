import { DatabaseSync } from "node:sqlite";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  truncateSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { SCHEMA_VERSION } from "./config.js";
import { validateCanonicalEnglish } from "./english_gate.js";
import { normalizeErrorSignature } from "./normalizer.js";
import type {
  ActorType,
  EnforcementMode,
  ErratumRow,
  ErratumStatus,
  EventOp,
  RecordErratumInput,
  ScopeLevel,
} from "./ports.js";
import { SCHEMA_DDL } from "./schema.js";
import {
  canonicalJson,
  computeEnvelopeSha256,
  jaccardTokens,
  normalizeWorkspaceSlug,
  sha256,
  ulid,
} from "./utils.js";

export function openErrataDb(dbPath: string, opts?: { readOnly?: boolean }): DatabaseSync {
  const readOnly = Boolean(opts?.readOnly);
  if (!readOnly) mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { readOnly, timeout: 5000 });
  if (!readOnly) {
    db.exec(SCHEMA_DDL);
  }
  return db;
}

/** Clean prose representation used for semantic embedding (P0-9 proven +10 pp Recall@3 over noisy sig/keywords!). */
export function buildEmbeddingProse(row: Pick<ErratumRow, "title" | "what_failed" | "root_cause">): string {
  return `${row.title}\n${row.what_failed}\n${row.root_cause}`.trim();
}

export interface StoreMutationResult {
  ok: boolean;
  op?: EventOp;
  id?: string;
  code?: string;
  error?: string;
  offending?: Array<{ field: string; reason: string }>;
  scope_level?: ScopeLevel;
  proposed_scope?: ScopeLevel;
  trust_tier?: string;
  confirm_count?: number;
  false_positive_count?: number;
  status?: ErratumStatus;
  fingerprint_hash?: string | null;
  superseded_id?: string;
  evictVectorIds?: string[];
  needsEmbedId?: string;
}

function appendEventTx(
  db: DatabaseSync,
  actor: ActorType,
  op: EventOp,
  erratumId: string,
  payload: unknown,
  nowIso: string
): number {
  const nextSeq = Number((db.prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM events`).get() as { s: number }).s);
  const eventId = ulid();
  const { hash, canonicalPayload } = computeEnvelopeSha256({
    seq: nextSeq,
    event_id: eventId,
    schema_version: SCHEMA_VERSION,
    ts: nowIso,
    actor,
    op,
    erratum_id: erratumId,
    payload_json: payload,
  });
  db.prepare(
    `INSERT INTO events (seq, event_id, schema_version, ts, actor, op, erratum_id, payload_json, line_sha256)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(nextSeq, eventId, SCHEMA_VERSION, nowIso, actor, op, erratumId, canonicalPayload, hash);
  return nextSeq;
}

export function recordErratum(
  db: DatabaseSync,
  input: RecordErratumInput,
  opts?: { actor?: ActorType; nowIso?: string }
): StoreMutationResult {
  const actor: ActorType = opts?.actor ?? "agent";
  const nowIso = opts?.nowIso ?? new Date().toISOString();

  if (!input.title?.trim() || !input.what_failed?.trim() || !input.root_cause?.trim()) {
    return {
      ok: false,
      code: "MISSING_REQUIRED_FIELDS",
      error: "title, what_failed, and root_cause are required.",
    };
  }

  // 1. Hardened Canonical English Gate
  const langCheck = validateCanonicalEnglish({
    title: input.title,
    what_failed: input.what_failed,
    root_cause: input.root_cause,
    verified_fix: input.verified_fix || "",
    context_notes: input.context_notes || "",
  });
  if (!langCheck.ok) {
    return {
      ok: false,
      code: "CANONICAL_ENGLISH_REQUIRED",
      offending: langCheck.offending,
      error: `Canonical English required on fields: ${langCheck.offending
        .map((o) => `${o.field}(${o.reason})`)
        .join(", ")}. Translate prose into canonical English and retry.`,
    };
  }

  // 2. OWASP ASI06 scope & enforcement invariants
  const isHuman = actor === "human";
  const requestedScope: ScopeLevel = input.scope_level || input.propose_scope || "workspace";
  const scope_level: ScopeLevel = isHuman ? requestedScope : "workspace";
  const proposed_scope: ScopeLevel = requestedScope;
  const trust_tier = isHuman ? "human_verified" : "agent_verified";
  const enforcement: EnforcementMode | null =
    input.enforcement === "deny" ? (isHuman ? "deny" : null) : "advisory";
  if (enforcement === null) {
    return {
      ok: false,
      code: "HUMAN_APPROVAL_REQUIRED",
      error: "enforcement='deny' strictly requires human_verified trust_tier.",
    };
  }

  const workspace_slug = normalizeWorkspaceSlug(input.workspace_slug || input.workspace_path);
  const predsCopy: Record<string, unknown> = { ...(input.predicates || {}) };
  delete predsCopy.path_globs;
  const predicates_json = canonicalJson(predsCopy);
  const command_patterns_json = canonicalJson(input.command_patterns || []);
  const path_globs_json = canonicalJson(input.path_globs || []);
  const invalidators_json = canonicalJson(input.invalidators || []);

  const norm = input.error_text
    ? normalizeErrorSignature(input.error_text, input.workspace_path || "")
    : {
        fingerprint_hash: input.fingerprint_hash ?? null,
        error_class: input.error_class || "",
        error_code: input.error_code || "",
        normalized_signature: input.normalized_signature || "",
        raw_excerpt: input.raw_excerpt || "",
      };

  // 3. Context-aware deduplication check (workspace + scope + exact predicates_json + fingerprint/Jaccard >= 0.85)
  const existingCandidates = db
    .prepare(
      `SELECT * FROM errata WHERE status = 'active' AND workspace_slug = ? AND scope_level = ? AND predicates_json = ?`
    )
    .all(workspace_slug, scope_level, predicates_json) as unknown as ErratumRow[];

  let dup: ErratumRow | null = null;
  for (const row of existingCandidates) {
    if (norm.fingerprint_hash && row.fingerprint_hash === norm.fingerprint_hash) {
      dup = row;
      break;
    }
    const sim = jaccardTokens(
      `${row.title} ${row.what_failed} ${row.root_cause}`,
      `${input.title} ${input.what_failed} ${input.root_cause}`
    );
    if (sim >= 0.85) {
      dup = row;
      break;
    }
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    if (dup) {
      const nextConfirm = dup.confirm_count + 1;
      const nextFix = input.verified_fix?.trim() && !dup.verified_fix ? input.verified_fix.trim() : dup.verified_fix;
      const nextEv =
        input.verification_evidence?.trim() && !dup.verification_evidence
          ? input.verification_evidence.trim()
          : dup.verification_evidence;
      const mergedCmds = canonicalJson(
        Array.from(new Set([...JSON.parse(dup.command_patterns_json || "[]"), ...(input.command_patterns || [])]))
      );
      const mergedGlobs = canonicalJson(
        Array.from(new Set([...JSON.parse(dup.path_globs_json || "[]"), ...(input.path_globs || [])]))
      );
      const nextProposed = proposed_scope !== "workspace" ? proposed_scope : dup.proposed_scope;

      db.prepare(
        `UPDATE errata SET confirm_count = ?, verified_fix = ?, verification_evidence = ?,
         command_patterns_json = ?, path_globs_json = ?, proposed_scope = ?, updated_at = ?
         WHERE id = ?`
      ).run(nextConfirm, nextFix, nextEv, mergedCmds, mergedGlobs, nextProposed, nowIso, dup.id);

      appendEventTx(
        db,
        actor,
        "upsert_confirm",
        dup.id,
        {
          confirm_count: nextConfirm,
          verified_fix: nextFix,
          verification_evidence: nextEv,
          command_patterns_json: mergedCmds,
          path_globs_json: mergedGlobs,
          proposed_scope: nextProposed,
          updated_at: nowIso,
        },
        nowIso
      );
      db.exec("COMMIT");
      return {
        ok: true,
        op: "upsert_confirm",
        id: dup.id,
        confirm_count: nextConfirm,
        scope_level: dup.scope_level,
        proposed_scope: nextProposed,
        trust_tier: dup.trust_tier,
        fingerprint_hash: dup.fingerprint_hash,
      };
    }

    const id = input.id || ulid();
    const recordObj = {
      id,
      schema_version: SCHEMA_VERSION,
      status: "active" as ErratumStatus,
      trust_tier,
      enforcement,
      scope_level,
      proposed_scope,
      workspace_slug,
      fingerprint_hash: norm.fingerprint_hash,
      error_class: norm.error_class,
      error_code: norm.error_code,
      normalized_signature: norm.normalized_signature,
      raw_excerpt: norm.raw_excerpt,
      title: input.title.trim().slice(0, 120),
      what_failed: input.what_failed.trim(),
      root_cause: input.root_cause.trim(),
      verified_fix: (input.verified_fix || "").trim(),
      verification_evidence: (input.verification_evidence || "").trim(),
      predicates_json,
      command_patterns_json,
      path_globs_json,
      context_notes: (input.context_notes || "").trim(),
      invalidators_json,
      keywords: (input.keywords || "").trim(),
      confirm_count: 1,
      false_positive_count: 0,
      created_at: nowIso,
      updated_at: nowIso,
    };

    db.prepare(
      `INSERT INTO errata (
        id, schema_version, status, trust_tier, enforcement, scope_level, proposed_scope, workspace_slug,
        fingerprint_hash, error_class, error_code, normalized_signature, raw_excerpt,
        title, what_failed, root_cause, verified_fix, verification_evidence,
        predicates_json, command_patterns_json, path_globs_json, context_notes, invalidators_json, keywords,
        confirm_count, false_positive_count, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?
      )`
    ).run(
      recordObj.id,
      recordObj.schema_version,
      recordObj.status,
      recordObj.trust_tier,
      recordObj.enforcement,
      recordObj.scope_level,
      recordObj.proposed_scope,
      recordObj.workspace_slug,
      recordObj.fingerprint_hash,
      recordObj.error_class,
      recordObj.error_code,
      recordObj.normalized_signature,
      recordObj.raw_excerpt,
      recordObj.title,
      recordObj.what_failed,
      recordObj.root_cause,
      recordObj.verified_fix,
      recordObj.verification_evidence,
      recordObj.predicates_json,
      recordObj.command_patterns_json,
      recordObj.path_globs_json,
      recordObj.context_notes,
      recordObj.invalidators_json,
      recordObj.keywords,
      recordObj.confirm_count,
      recordObj.false_positive_count,
      recordObj.created_at,
      recordObj.updated_at
    );

    appendEventTx(db, actor, "record", id, recordObj, nowIso);
    db.exec("COMMIT");
    return {
      ok: true,
      op: "record",
      id,
      scope_level,
      proposed_scope,
      trust_tier,
      confirm_count: 1,
      fingerprint_hash: norm.fingerprint_hash,
      needsEmbedId: id,
    };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function verifyErratum(
  db: DatabaseSync,
  input: {
    id: string;
    outcome: "confirmed" | "false_positive" | "fixed_upstream" | "attach_fix";
    verified_fix?: string;
    evidence?: string;
    note?: string;
  },
  opts?: { actor?: ActorType; nowIso?: string }
): StoreMutationResult {
  const actor: ActorType = opts?.actor ?? "agent";
  const nowIso = opts?.nowIso ?? new Date().toISOString();
  const row = db.prepare(`SELECT * FROM errata WHERE id = ?`).get(input.id) as unknown as ErratumRow | undefined;
  if (!row) return { ok: false, code: "NOT_FOUND", error: `Erratum ${input.id} not found.` };

  if (input.verified_fix || input.note) {
    const lang = validateCanonicalEnglish({ verified_fix: input.verified_fix || "", note: input.note || "" });
    if (!lang.ok) {
      return {
        ok: false,
        code: "CANONICAL_ENGLISH_REQUIRED",
        offending: lang.offending,
        error: `Canonical English required on: ${lang.offending.map((o) => o.field).join(", ")}.`,
      };
    }
  }

  let confirm_count = row.confirm_count;
  let false_positive_count = row.false_positive_count;
  let status: ErratumStatus = row.status;
  let verified_fix = row.verified_fix;
  let verification_evidence = row.verification_evidence;
  let context_notes = row.context_notes;

  if (input.outcome === "confirmed") {
    confirm_count += 1;
    if (status === "stale") status = "active";
  } else if (input.outcome === "false_positive") {
    false_positive_count += 1;
  } else if (input.outcome === "fixed_upstream") {
    status = "stale";
  } else if (input.outcome === "attach_fix") {
    if (!input.verified_fix?.trim()) {
      return { ok: false, code: "MISSING_FIX", error: "verified_fix is required for outcome='attach_fix'." };
    }
    verified_fix = input.verified_fix.trim();
    if (input.evidence?.trim()) verification_evidence = input.evidence.trim();
    confirm_count += 1;
  }

  if (input.note?.trim()) {
    context_notes = context_notes ? `${context_notes} | ${input.note.trim()}` : input.note.trim();
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `UPDATE errata SET confirm_count = ?, false_positive_count = ?, status = ?, verified_fix = ?,
       verification_evidence = ?, context_notes = ?, updated_at = ? WHERE id = ?`
    ).run(confirm_count, false_positive_count, status, verified_fix, verification_evidence, context_notes, nowIso, row.id);

    appendEventTx(
      db,
      actor,
      "verify",
      row.id,
      {
        outcome: input.outcome,
        confirm_count,
        false_positive_count,
        status,
        verified_fix,
        verification_evidence,
        context_notes,
        updated_at: nowIso,
      },
      nowIso
    );
    db.exec("COMMIT");
    return { ok: true, op: "verify", id: row.id, confirm_count, false_positive_count, status };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function promoteErratum(
  db: DatabaseSync,
  input: { id: string; scope_level?: ScopeLevel; enforcement?: EnforcementMode },
  opts?: { actor?: ActorType; nowIso?: string }
): StoreMutationResult {
  const actor: ActorType = opts?.actor ?? "human";
  const nowIso = opts?.nowIso ?? new Date().toISOString();
  if (actor !== "human") {
    return { ok: false, code: "HUMAN_APPROVAL_REQUIRED", error: "Only human actor may promote scope or enforcement." };
  }
  const row = db.prepare(`SELECT * FROM errata WHERE id = ?`).get(input.id) as unknown as ErratumRow | undefined;
  if (!row) return { ok: false, code: "NOT_FOUND", error: `Erratum ${input.id} not found.` };

  const scope_level: ScopeLevel = input.scope_level || row.proposed_scope || "global";
  const enforcement: EnforcementMode = input.enforcement || row.enforcement;
  const trust_tier = "human_verified";

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `UPDATE errata SET trust_tier = ?, scope_level = ?, proposed_scope = ?, enforcement = ?, updated_at = ? WHERE id = ?`
    ).run(trust_tier, scope_level, scope_level, enforcement, nowIso, row.id);

    appendEventTx(
      db,
      "human",
      "promote",
      row.id,
      { trust_tier, scope_level, proposed_scope: scope_level, enforcement, updated_at: nowIso },
      nowIso
    );
    db.exec("COMMIT");
    return { ok: true, op: "promote", id: row.id, scope_level, trust_tier };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function manageErratum(
  db: DatabaseSync,
  input: {
    id: string;
    operation: "supersede" | "mark_stale" | "archive" | "restore";
    reason?: string;
    replacement?: RecordErratumInput;
  },
  opts?: { actor?: ActorType; nowIso?: string }
): StoreMutationResult {
  const actor: ActorType = opts?.actor ?? "agent";
  const nowIso = opts?.nowIso ?? new Date().toISOString();
  const row = db.prepare(`SELECT * FROM errata WHERE id = ?`).get(input.id) as unknown as ErratumRow | undefined;
  if (!row) return { ok: false, code: "NOT_FOUND", error: `Erratum ${input.id} not found.` };

  if (input.operation === "mark_stale") {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(`UPDATE errata SET status = 'stale', updated_at = ? WHERE id = ?`).run(nowIso, row.id);
      appendEventTx(db, actor, "mark_stale", row.id, { status: "stale", reason: input.reason || "", updated_at: nowIso }, nowIso);
      db.exec("COMMIT");
      return { ok: true, op: "mark_stale", id: row.id, status: "stale" };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  if (input.operation === "archive") {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `UPDATE errata SET status = 'archived', archived_at = ?, archived_by = ?, archive_reason = ?, updated_at = ? WHERE id = ?`
      ).run(nowIso, actor, input.reason || "", nowIso, row.id);
      db.prepare(`DELETE FROM errata_vectors WHERE erratum_id = ?`).run(row.id);
      appendEventTx(
        db,
        actor,
        "archive",
        row.id,
        { status: "archived", archived_at: nowIso, archived_by: actor, archive_reason: input.reason || "", updated_at: nowIso },
        nowIso
      );
      db.exec("COMMIT");
      return { ok: true, op: "archive", id: row.id, status: "archived", evictVectorIds: [row.id] };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  if (input.operation === "restore") {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `UPDATE errata SET status = 'active', archived_at = NULL, archived_by = NULL, archive_reason = NULL, updated_at = ? WHERE id = ?`
      ).run(nowIso, row.id);
      appendEventTx(db, actor, "restore", row.id, { status: "active", updated_at: nowIso }, nowIso);
      db.exec("COMMIT");
      return { ok: true, op: "restore", id: row.id, status: "active", needsEmbedId: row.id };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  if (input.operation === "supersede") {
    if (!input.replacement) {
      return { ok: false, code: "MISSING_REPLACEMENT", error: "replacement object is required for supersede." };
    }
    const created = recordErratum(
      db,
      {
        ...input.replacement,
        workspace_slug: input.replacement.workspace_slug ?? row.workspace_slug,
        scope_level: actor === "human" ? (input.replacement.scope_level ?? row.scope_level) : "workspace",
      },
      { actor, nowIso }
    );
    if (!created.ok || !created.id) return created;

    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(`UPDATE errata SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`).run(
        created.id,
        nowIso,
        row.id
      );
      db.prepare(`DELETE FROM errata_vectors WHERE erratum_id = ?`).run(row.id);
      appendEventTx(
        db,
        actor,
        "supersede",
        row.id,
        { status: "superseded", superseded_by: created.id, reason: input.reason || "", updated_at: nowIso },
        nowIso
      );
      db.exec("COMMIT");
      return {
        ok: true,
        op: "supersede",
        id: created.id,
        superseded_id: row.id,
        status: "active",
        evictVectorIds: [row.id],
        needsEmbedId: created.id,
      };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  return { ok: false, code: "INVALID_OPERATION", error: `Unsupported operation: ${String(input.operation)}` };
}

export function inspectErratum(db: DatabaseSync, id: string) {
  const row = db.prepare(`SELECT * FROM errata WHERE id = ?`).get(id) as unknown as ErratumRow | undefined;
  if (!row) return null;
  const stats = db.prepare(`SELECT * FROM errata_runtime_stats WHERE erratum_id = ?`).get(id) as
    | { match_count: number; last_matched_at: string }
    | undefined;
  const events = db
    .prepare(`SELECT seq, event_id, ts, actor, op, payload_json FROM events WHERE erratum_id = ? ORDER BY seq ASC`)
    .all(id);
  const vec = db
    .prepare(`SELECT embed_model_id, embed_dim, text_sha256, updated_at FROM errata_vectors WHERE erratum_id = ?`)
    .get(id);
  return {
    ...row,
    predicates: JSON.parse(row.predicates_json || "{}"),
    command_patterns: JSON.parse(row.command_patterns_json || "[]"),
    path_globs: JSON.parse(row.path_globs_json || "[]"),
    invalidators: JSON.parse(row.invalidators_json || "[]"),
    runtime_stats: stats || { match_count: 0, last_matched_at: null },
    vector_meta: vec || null,
    events,
  };
}

export function recordRuntimeMatchStats(db: DatabaseSync, erratumIds: string[], nowIso = new Date().toISOString()): void {
  if (erratumIds.length === 0) return;
  const stmt = db.prepare(
    `INSERT INTO errata_runtime_stats(erratum_id, match_count, last_matched_at) VALUES (?, 1, ?)
     ON CONFLICT(erratum_id) DO UPDATE SET match_count = match_count + 1, last_matched_at = excluded.last_matched_at`
  );
  for (const id of erratumIds) {
    stmt.run(id, nowIso);
  }
}

export function listErrata(
  db: DatabaseSync,
  opts?: { status?: string; workspace_slug?: string; scope_level?: string; pending_promotion?: boolean; limit?: number }
): ErratumRow[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (opts?.status && opts.status !== "all") {
    clauses.push("status = ?");
    params.push(opts.status);
  }
  if (opts?.workspace_slug) {
    clauses.push("workspace_slug = ?");
    params.push(opts.workspace_slug);
  }
  if (opts?.scope_level) {
    clauses.push("scope_level = ?");
    params.push(opts.scope_level);
  }
  if (opts?.pending_promotion) {
    clauses.push("proposed_scope != scope_level AND status = 'active'");
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.min(500, Math.max(1, opts?.limit ?? 100));
  params.push(limit);
  return db
    .prepare(`SELECT * FROM errata ${where} ORDER BY updated_at DESC LIMIT ?`)
    .all(...params) as unknown as ErratumRow[];
}

// ---------------- Vector Storage Helpers ----------------

export function upsertErratumVector(
  db: DatabaseSync,
  erratumId: string,
  embedModelId: string,
  embedDim: number,
  textSha256: string,
  vecInt8: Int8Array,
  nowIso = new Date().toISOString()
): void {
  const blob = new Uint8Array(vecInt8.buffer, vecInt8.byteOffset, vecInt8.byteLength);
  db.prepare(
    `INSERT INTO errata_vectors (erratum_id, embed_model_id, embed_dim, text_sha256, vec_int8, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(erratum_id) DO UPDATE SET
       embed_model_id = excluded.embed_model_id,
       embed_dim = excluded.embed_dim,
       text_sha256 = excluded.text_sha256,
       vec_int8 = excluded.vec_int8,
       updated_at = excluded.updated_at`
  ).run(erratumId, embedModelId, embedDim, textSha256, blob, nowIso);
}

export function listPendingVectorIds(db: DatabaseSync, embedModelId: string, limit = 1000): ErratumRow[] {
  const rows = db
    .prepare(
      `SELECT e.*, v.embed_model_id AS v_model, v.text_sha256 AS v_sha
       FROM errata e
       LEFT JOIN errata_vectors v ON v.erratum_id = e.id
       WHERE e.status IN ('active', 'stale')
       LIMIT ?`
    )
    .all(limit) as unknown as Array<ErratumRow & { v_model: string | null; v_sha: string | null }>;

  return rows.filter((r) => {
    if (!r.v_model || r.v_model !== embedModelId) return true;
    const expected = sha256(buildEmbeddingProse(r));
    return r.v_sha !== expected;
  });
}

// ---------------- Ephemeral Candidates ----------------

export function captureEphemeralCandidate(
  db: DatabaseSync,
  cand: {
    workspace_slug: string;
    workspace_path?: string;
    fingerprint_hash?: string;
    tool_name?: string;
    command_norm?: string;
    error_text?: string;
    normalized_signature?: string;
    raw_excerpt?: string;
    env?: unknown;
    recovered_later?: boolean;
    proposed_scope?: ScopeLevel;
    last_seen_at?: string;
    expires_at?: string;
  },
  opts?: { nowIso?: string; ttlDays?: number }
): { fingerprint_hash: string } {
  const nowIso = opts?.nowIso ?? new Date().toISOString();
  const ttlDays = opts?.ttlDays ?? 7;
  const expiresIso = cand.expires_at || new Date(Date.parse(nowIso) + ttlDays * 86400_000).toISOString();
  const norm = cand.fingerprint_hash
    ? {
        fingerprint_hash: cand.fingerprint_hash,
        normalized_signature: cand.normalized_signature || "",
        raw_excerpt: cand.raw_excerpt || "",
      }
    : normalizeErrorSignature(cand.error_text || "", cand.workspace_path || "");

  const fp = norm.fingerprint_hash || sha256(`${cand.tool_name || ""}|${cand.command_norm || ""}|${ulid()}`);

  db.prepare(
    `INSERT INTO ephemeral_candidates (
      id, workspace_slug, fingerprint_hash, tool_name, command_norm, normalized_signature, raw_excerpt,
      env_json, occurrence_count, recovered_later, proposed_scope, first_seen_at, last_seen_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
    ON CONFLICT(workspace_slug, fingerprint_hash) DO UPDATE SET
      occurrence_count = occurrence_count + 1,
      last_seen_at = excluded.last_seen_at,
      expires_at = excluded.expires_at`
  ).run(
    ulid(),
    normalizeWorkspaceSlug(cand.workspace_slug || cand.workspace_path),
    fp,
    cand.tool_name || "run_command",
    (cand.command_norm || "").slice(0, 300),
    norm.normalized_signature,
    norm.raw_excerpt,
    canonicalJson(cand.env || {}),
    cand.recovered_later ? 1 : 0,
    cand.proposed_scope || "workspace",
    nowIso,
    cand.last_seen_at || nowIso,
    expiresIso
  );

  pruneEphemeralCandidates(db, nowIso, 500);
  return { fingerprint_hash: fp };
}

export function markPassiveRecovery(db: DatabaseSync, workspaceSlug: string, commandNorm: string): number {
  const ws = normalizeWorkspaceSlug(workspaceSlug);
  const res = db
    .prepare(
      `UPDATE ephemeral_candidates SET recovered_later = 1
       WHERE workspace_slug = ? AND command_norm = ? AND recovered_later = 0`
    )
    .run(ws, commandNorm.slice(0, 300));
  return Number(res.changes || 0);
}

export function pruneEphemeralCandidates(db: DatabaseSync, nowIso = new Date().toISOString(), maxRows = 500): void {
  db.prepare(`DELETE FROM ephemeral_candidates WHERE expires_at < ?`).run(nowIso);
  const count = Number((db.prepare(`SELECT COUNT(*) AS c FROM ephemeral_candidates`).get() as { c: number }).c);
  if (count > maxRows) {
    db.prepare(
      `DELETE FROM ephemeral_candidates WHERE id IN (
         SELECT id FROM ephemeral_candidates
         ORDER BY recovered_later ASC, last_seen_at ASC
         LIMIT ?
       )`
    ).run(count - maxRows);
  }
}

export function listEphemeralCandidates(db: DatabaseSync, limit = 100) {
  return db
    .prepare(`SELECT * FROM ephemeral_candidates ORDER BY recovered_later DESC, last_seen_at DESC LIMIT ?`)
    .all(limit);
}

export function dismissEphemeralCandidate(db: DatabaseSync, id: string): boolean {
  const res = db.prepare(`DELETE FROM ephemeral_candidates WHERE id = ?`).run(id);
  return Number(res.changes || 0) > 0;
}

// ---------------- Watermarked JSONL Export, Tail Recovery & Rebuild ----------------

function ledgerMonthFile(ledgerDir: string, tsIso: string): string {
  const ym = tsIso.slice(0, 7);
  const year = ym.slice(0, 4);
  const dir = join(ledgerDir, year);
  mkdirSync(dir, { recursive: true });
  return join(dir, `${ym}.jsonl`);
}

export function recoverLedgerTail(ledgerFile: string): { lastValidSeq: number; truncatedBytes: number } {
  if (!existsSync(ledgerFile)) return { lastValidSeq: 0, truncatedBytes: 0 };
  const buf = readFileSync(ledgerFile);
  let offset = 0;
  let lastValidOffset = 0;
  let lastValidSeq = 0;

  while (offset < buf.length) {
    const nlIdx = buf.indexOf(0x0a, offset);
    if (nlIdx === -1) break;
    const lineStr = buf.subarray(offset, nlIdx).toString("utf8");
    try {
      const obj = JSON.parse(lineStr);
      const { hash } = computeEnvelopeSha256(obj);
      if (hash !== obj.line_sha256) break;
      lastValidSeq = Math.max(lastValidSeq, Number(obj.seq || 0));
      lastValidOffset = nlIdx + 1;
      offset = nlIdx + 1;
    } catch {
      break;
    }
  }

  const truncatedBytes = buf.length - lastValidOffset;
  if (truncatedBytes > 0) {
    truncateSync(ledgerFile, lastValidOffset);
  }
  return { lastValidSeq, truncatedBytes };
}

function collectLedgerFiles(ledgerDir: string): string[] {
  if (!existsSync(ledgerDir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(ledgerDir, { withFileTypes: true })) {
    const full = join(ledgerDir, entry.name);
    if (entry.isDirectory()) {
      for (const child of readdirSync(full)) {
        if (child.endsWith(".jsonl")) results.push(join(full, child));
      }
    } else if (entry.name.endsWith(".jsonl")) {
      results.push(full);
    }
  }
  return results.sort();
}

export function exportLedgerEvents(db: DatabaseSync, ledgerDir: string): {
  exported: number;
  watermark: number;
  truncatedBytes: number;
  filesTouched: string[];
} {
  mkdirSync(ledgerDir, { recursive: true });
  const existingFiles = collectLedgerFiles(ledgerDir);
  let maxRecoveredSeq = 0;
  let totalTruncated = 0;
  if (existingFiles.length > 0) {
    const tailRec = recoverLedgerTail(existingFiles[existingFiles.length - 1]);
    maxRecoveredSeq = tailRec.lastValidSeq;
    totalTruncated = tailRec.truncatedBytes;
  }

  const metaRow = db.prepare(`SELECT value FROM meta_state WHERE key = 'last_exported_seq'`).get() as
    | { value: string }
    | undefined;
  const storedWatermark = metaRow ? Number(metaRow.value) : 0;
  const effectiveWatermark = Math.max(storedWatermark, maxRecoveredSeq);

  if (effectiveWatermark !== storedWatermark) {
    db.prepare(
      `INSERT INTO meta_state(key, value, updated_at) VALUES('last_exported_seq', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(String(effectiveWatermark), new Date().toISOString());
  }

  const pending = db
    .prepare(`SELECT * FROM events WHERE seq > ? ORDER BY seq ASC`)
    .all(effectiveWatermark) as unknown as Array<{
    seq: number;
    event_id: string;
    schema_version: number;
    ts: string;
    actor: string;
    op: string;
    erratum_id: string;
    payload_json: string;
    line_sha256: string;
  }>;

  if (pending.length === 0) {
    return { exported: 0, watermark: effectiveWatermark, truncatedBytes: totalTruncated, filesTouched: [] };
  }

  const grouped = new Map<string, typeof pending>();
  for (const ev of pending) {
    const f = ledgerMonthFile(ledgerDir, ev.ts);
    const arr = grouped.get(f) || [];
    arr.push(ev);
    grouped.set(f, arr);
  }

  let lastSeq = effectiveWatermark;
  const filesTouched: string[] = [];
  for (const [file, items] of grouped.entries()) {
    const fd = openSync(file, "a");
    try {
      for (const ev of items) {
        const lineObj = {
          seq: ev.seq,
          event_id: ev.event_id,
          schema_version: ev.schema_version,
          ts: ev.ts,
          actor: ev.actor,
          op: ev.op,
          erratum_id: ev.erratum_id,
          payload_json: JSON.parse(ev.payload_json),
          line_sha256: ev.line_sha256,
        };
        writeSync(fd, JSON.stringify(lineObj) + "\n", undefined, "utf8");
        lastSeq = ev.seq;
      }
      fsyncSync(fd);
      filesTouched.push(file);
    } finally {
      closeSync(fd);
    }
  }

  db.prepare(
    `INSERT INTO meta_state(key, value, updated_at) VALUES('last_exported_seq', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(String(lastSeq), new Date().toISOString());

  return { exported: pending.length, watermark: lastSeq, truncatedBytes: totalTruncated, filesTouched };
}

export function rebuildFromLedger(ledgerDir: string, targetDbPath: string): {
  db: DatabaseSync;
  replayed: number;
  warnings: string[];
} {
  const db = openErrataDb(targetDbPath);
  const files = collectLedgerFiles(ledgerDir);
  const seenEventIds = new Set<string>();
  const warnings: string[] = [];
  let replayed = 0;

  for (const file of files) {
    const raw = readFileSync(file, "utf8");
    const hasTrailingNl = raw.endsWith("\n");
    const lines = raw.split(/\r?\n/);
    if (hasTrailingNl && lines[lines.length - 1] === "") lines.pop();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const isLastPartial = i === lines.length - 1 && !hasTrailingNl;
      if (!line.trim()) continue;
      let obj: any;
      try {
        obj = JSON.parse(line);
      } catch {
        if (isLastPartial) {
          warnings.push(`Skipped incomplete trailing line in ${file}`);
          continue;
        }
        throw new Error(`CORRUPT_MID_FILE_JSON at ${file}:${i + 1}`);
      }

      const { hash, canonicalPayload } = computeEnvelopeSha256(obj);
      if (hash !== obj.line_sha256) {
        if (isLastPartial) {
          warnings.push(`Skipped checksum-failed trailing line in ${file}`);
          continue;
        }
        throw new Error(`CHECKSUM_MISMATCH at ${file}:${i + 1} (event ${obj.event_id})`);
      }

      if (seenEventIds.has(obj.event_id)) continue;
      seenEventIds.add(obj.event_id);

      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare(
          `INSERT INTO events (seq, event_id, schema_version, ts, actor, op, erratum_id, payload_json, line_sha256)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          obj.seq,
          obj.event_id,
          obj.schema_version,
          obj.ts,
          obj.actor,
          obj.op,
          obj.erratum_id,
          canonicalPayload,
          obj.line_sha256
        );

        const p = obj.payload_json;
        if (obj.op === "record") {
          db.prepare(
            `INSERT INTO errata (
              id, schema_version, status, trust_tier, enforcement, scope_level, proposed_scope, workspace_slug,
              fingerprint_hash, error_class, error_code, normalized_signature, raw_excerpt,
              title, what_failed, root_cause, verified_fix, verification_evidence,
              predicates_json, command_patterns_json, path_globs_json, context_notes, invalidators_json, keywords,
              confirm_count, false_positive_count, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            p.id, p.schema_version, p.status, p.trust_tier, p.enforcement, p.scope_level, p.proposed_scope, p.workspace_slug,
            p.fingerprint_hash, p.error_class, p.error_code, p.normalized_signature, p.raw_excerpt,
            p.title, p.what_failed, p.root_cause, p.verified_fix, p.verification_evidence,
            p.predicates_json, p.command_patterns_json, p.path_globs_json, p.context_notes, p.invalidators_json, p.keywords,
            p.confirm_count, p.false_positive_count, p.created_at, p.updated_at
          );
        } else if (obj.op === "upsert_confirm") {
          db.prepare(
            `UPDATE errata SET confirm_count = ?, verified_fix = ?, verification_evidence = ?,
             command_patterns_json = ?, path_globs_json = ?, proposed_scope = ?, updated_at = ? WHERE id = ?`
          ).run(
            p.confirm_count,
            p.verified_fix,
            p.verification_evidence,
            p.command_patterns_json,
            p.path_globs_json,
            p.proposed_scope,
            p.updated_at,
            obj.erratum_id
          );
        } else if (obj.op === "verify") {
          db.prepare(
            `UPDATE errata SET confirm_count = ?, false_positive_count = ?, status = ?, verified_fix = ?,
             verification_evidence = ?, context_notes = ?, updated_at = ? WHERE id = ?`
          ).run(
            p.confirm_count,
            p.false_positive_count,
            p.status,
            p.verified_fix,
            p.verification_evidence,
            p.context_notes,
            p.updated_at,
            obj.erratum_id
          );
        } else if (obj.op === "promote") {
          db.prepare(
            `UPDATE errata SET trust_tier = ?, scope_level = ?, proposed_scope = ?, enforcement = ?, updated_at = ? WHERE id = ?`
          ).run(p.trust_tier, p.scope_level, p.proposed_scope, p.enforcement, p.updated_at, obj.erratum_id);
        } else if (obj.op === "mark_stale") {
          db.prepare(`UPDATE errata SET status = 'stale', updated_at = ? WHERE id = ?`).run(p.updated_at, obj.erratum_id);
        } else if (obj.op === "archive") {
          db.prepare(
            `UPDATE errata SET status = 'archived', archived_at = ?, archived_by = ?, archive_reason = ?, updated_at = ? WHERE id = ?`
          ).run(p.archived_at, p.archived_by, p.archive_reason, p.updated_at, obj.erratum_id);
        } else if (obj.op === "restore") {
          db.prepare(
            `UPDATE errata SET status = 'active', archived_at = NULL, archived_by = NULL, archive_reason = NULL, updated_at = ? WHERE id = ?`
          ).run(p.updated_at, obj.erratum_id);
        } else if (obj.op === "supersede") {
          db.prepare(`UPDATE errata SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`).run(
            p.superseded_by,
            p.updated_at,
            obj.erratum_id
          );
        }
        db.exec("COMMIT");
        replayed++;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
  }

  db.exec(`INSERT INTO errata_fts(errata_fts) VALUES('integrity-check')`);
  return { db, replayed, warnings };
}
