import type { DatabaseSync } from "node:sqlite";
import type {
  CheckQueryInput,
  CheckResult,
  EmbeddingProvider,
  ErratumRow,
  MatchResult,
  PredicatesSpec,
  RerankerProvider,
} from "./ports.js";
import { normalizeErrorSignature } from "./normalizer.js";
import { evaluatePreconditions, InvalidatorCache, passesCoarseEnvFilter } from "./preconditions.js";
import { buildEmbeddingProse } from "./store.js";
import type { InMemoryVectorIndex } from "./ml/quantize.js";
import { detectLocalEnv, escapeXml, globMatch, matchCommandPattern, normalizeWorkspaceSlug } from "./utils.js";

const RRF_K = 60;
const MIN_COSINE_FLOOR = 0.62;
const HIGH_CONF_COSINE_FLOOR = 0.74;

export function buildFtsQuery(raw: string): string {
  const tokens = String(raw || "")
    .toLowerCase()
    .match(/[a-z0-9_]{2,}/g) || [];
  const uniq = [...new Set(tokens)].slice(0, 12);
  if (uniq.length === 0) return "";
  return uniq.map((t) => `"${t}"`).join(" OR ");
}

function formatNamedSpec(items: unknown, sep: string): string[] {
  if (typeof items === "string" && items.trim()) return [items.trim()];
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    } else if (item && typeof item === "object" && "name" in item) {
      const rec = item as { name?: unknown; semver_range?: unknown };
      const name = String(rec.name ?? "").trim();
      const range = String(rec.semver_range ?? "").trim();
      if (name) out.push(range ? `${name}${sep}${range}` : name);
    }
  }
  return out;
}

function formatPredicatesBrief(preds: PredicatesSpec): { applies: string; excludes: string } {
  const pos: string[] = [];
  if (preds.os_family && preds.os_family !== "any") {
    pos.push(`os=${Array.isArray(preds.os_family) ? preds.os_family.join(",") : preds.os_family}`);
  }
  if (preds.shell && preds.shell !== "any") {
    pos.push(`shell=${Array.isArray(preds.shell) ? preds.shell.join(",") : preds.shell}`);
  }
  pos.push(...formatNamedSpec(preds.runtime, ""));
  pos.push(...formatNamedSpec(preds.packages, "@"));

  const exc: string[] = [];
  if (Array.isArray(preds.exclude?.os_family) && preds.exclude.os_family.length) {
    exc.push(`os=${preds.exclude.os_family.join(",")}`);
  }
  if (Array.isArray(preds.exclude?.shell) && preds.exclude.shell.length) {
    exc.push(`shell=${preds.exclude.shell.join(",")}`);
  }
  exc.push(...formatNamedSpec(preds.exclude?.runtime, ""));
  exc.push(...formatNamedSpec(preds.exclude?.packages, "@"));

  return { applies: pos.join("; ") || "workspace", excludes: exc.join("; ") };
}

export function formatErrataXml(result: Omit<CheckResult, "xml">): string {
  if (result.matches.length === 0) {
    return `<zyren_errata trust="advisory_evidence" path="${result.path}" stage="${result.stage_resolved}" matched="0" query_ms="${result.query_ms}" />`;
  }
  const cards = result.matches.map((m) => {
    const { applies, excludes } = formatPredicatesBrief(m.predicates);
    const unvAttr = m.unverified.length > 0 ? ` unverified="${escapeXml(m.unverified.join(","))}"` : "";
    const invAttr =
      m.invalidated_in_workspace.length > 0
        ? ` invalidated_by="${escapeXml(m.invalidated_in_workspace.join(","))}"`
        : "";
    const lines = [
      `  <erratum id="${escapeXml(m.id)}" status="${m.status}" trust="${m.trust_tier}" match="${m.match}" tier="${m.tier}"${unvAttr}${invAttr}>`,
      `    <title>${escapeXml(m.title)}</title>`,
      `    <applies_when>${escapeXml(applies)}</applies_when>`,
    ];
    if (excludes) lines.push(`    <excludes>${escapeXml(excludes)}</excludes>`);
    lines.push(`    <avoid>${escapeXml(m.what_failed)}</avoid>`);
    lines.push(`    <why>${escapeXml(m.root_cause)}</why>`);
    if (m.verified_fix) lines.push(`    <verified_fix>${escapeXml(m.verified_fix)}</verified_fix>`);
    if (m.context_notes) lines.push(`    <notes>${escapeXml(m.context_notes)}</notes>`);
    lines.push(`  </erratum>`);
    return lines.join("\n");
  });

  return [
    `<zyren_errata trust="advisory_evidence" path="${result.path}" stage="${result.stage_resolved}" matched="${result.matches.length}" query_ms="${result.query_ms}">`,
    ...cards,
    `</zyren_errata>`,
  ].join("\n");
}

export interface RetrievalDeps {
  db: DatabaseSync;
  invalidatorCache?: InvalidatorCache;
  vectorIndex?: InMemoryVectorIndex;
  embedder?: EmbeddingProvider;
  reranker?: RerankerProvider;
}

export async function runMultiphaseRetrieval(
  deps: RetrievalDeps,
  rawQuery: CheckQueryInput
): Promise<CheckResult> {
  const t0 = performance.now();
  const mode = rawQuery.mode ?? "mcp";
  const limit = Math.min(10, Math.max(1, rawQuery.limit ?? 3));
  const workspace_slug = normalizeWorkspaceSlug(rawQuery.workspace_slug || rawQuery.workspace_path);
  const env = rawQuery.env ? { ...detectLocalEnv(), ...rawQuery.env } : detectLocalEnv();
  const query: CheckQueryInput = { ...rawQuery, workspace_slug, env, mode, limit };

  const isPostError = Boolean(query.error_text && query.error_text.trim());
  const path: "post_error" | "pre_action" = isPostError ? "post_error" : "pre_action";

  const pinnedSeeds = new Map<string, { row: ErratumRow; tier: 0; match: "EXACT" | "PARTIAL"; unverified: string[]; status: "active" | "stale"; invalidated: string[]; fpRate: number }>();
  const bm25Map = new Map<string, { row: ErratumRow; score: number; rank: number }>();
  const semanticMap = new Map<string, { row: ErratumRow; cosine: number; rank: number }>();

  let normError = isPostError ? normalizeErrorSignature(query.error_text!, query.workspace_path || "") : null;

  // =========================================================================
  // STAGE 0: Tier-0 Exact Override (Post-Error Fingerprint OR Pre-Action Command/Glob)
  // =========================================================================
  if (isPostError && normError?.fingerprint_hash) {
    const fpRows = deps.db
      .prepare(`SELECT * FROM errata WHERE fingerprint_hash = ? AND status IN ('active', 'stale')`)
      .all(normError.fingerprint_hash) as unknown as ErratumRow[];

    const activeExactEarlyExit: MatchResult[] = [];
    for (const row of fpRows) {
      const gate = evaluatePreconditions(row, query);
      if (gate.decision === "DROP") continue;
      const fpRate = row.false_positive_count / Math.max(1, row.confirm_count + row.false_positive_count);
      const dynamicInv = deps.invalidatorCache
        ? deps.invalidatorCache.evaluateDynamicInvalidators(row, query.workspace_path)
        : [];
      const effStatus: "active" | "stale" = row.status === "stale" || dynamicInv.length > 0 ? "stale" : "active";

      // Stage 0 Early-Exit Guard (PLAN v3.1 §4.2): ONLY active + not invalidated + fpr < 0.25 + EXACT!
      if (effStatus === "active" && dynamicInv.length === 0 && fpRate < 0.25 && gate.decision === "EXACT") {
        activeExactEarlyExit.push(
          buildMatchResult(row, 0, gate.decision, gate.unverified, effStatus, dynamicInv, fpRate, 0, null, null, 10000 + row.confirm_count)
        );
      } else {
        // Carry PARTIAL or dynamically-stale fingerprint hits forward as pinned seeds (NEVER drop & NEVER short-circuit!)
        pinnedSeeds.set(row.id, {
          row,
          tier: 0,
          match: gate.decision,
          unverified: gate.unverified,
          status: effStatus,
          invalidated: dynamicInv,
          fpRate,
        });
      }
    }

    if (activeExactEarlyExit.length > 0 && pinnedSeeds.size === 0) {
      activeExactEarlyExit.sort((a, b) => b.final_score - a.final_score);
      const res = {
        path,
        stage_resolved: "tier0" as const,
        query_ms: Number((performance.now() - t0).toFixed(3)),
        matches: activeExactEarlyExit.slice(0, limit),
      };
      return { ...res, xml: formatErrataXml(res) };
    }
  } else if (!isPostError) {
    // Pre-Action: Safe non-regex command patterns + linear path globs
    const scopedRows = deps.db
      .prepare(
        `SELECT * FROM errata WHERE status IN ('active', 'stale')
         AND (scope_level IN ('global', 'ecosystem') OR workspace_slug = ?)`
      )
      .all(workspace_slug) as unknown as ErratumRow[];

    for (const row of scopedRows) {
      if (!passesCoarseEnvFilter(row, query)) continue;
      const cmdPats: string[] = JSON.parse(row.command_patterns_json || "[]");
      const globs: string[] = JSON.parse(row.path_globs_json || "[]");
      let hitScore = 0;
      if (query.action && cmdPats.some((p) => matchCommandPattern(p, query.action!))) hitScore += 100;
      if (query.files?.length && globs.some((g) => query.files!.some((f) => globMatch(g, f)))) hitScore += 50;
      if (hitScore > 0) {
        const gate = evaluatePreconditions(row, query);
        if (gate.decision === "DROP") continue;
        const fpRate = row.false_positive_count / Math.max(1, row.confirm_count + row.false_positive_count);
        const dynamicInv = deps.invalidatorCache
          ? deps.invalidatorCache.evaluateDynamicInvalidators(row, query.workspace_path)
          : [];
        const effStatus: "active" | "stale" = row.status === "stale" || dynamicInv.length > 0 ? "stale" : "active";
        // Strict Pre-Action precision gate
        if (gate.decision === "EXACT" && effStatus === "active" && fpRate < 0.25) {
          pinnedSeeds.set(row.id, {
            row,
            tier: 0,
            match: gate.decision,
            unverified: gate.unverified,
            status: effStatus,
            invalidated: dynamicInv,
            fpRate,
          });
        }
      }
    }

    // In mode='hook' PreToolUse, return Stage 0 fast without ever invoking ML!
    if (mode === "hook" && pinnedSeeds.size > 0) {
      const preMatches = [...pinnedSeeds.values()].map((s) =>
        buildMatchResult(s.row, 0, s.match, s.unverified, s.status, s.invalidated, s.fpRate, 0, null, null, 10000 + s.row.confirm_count)
      );
      preMatches.sort((a, b) => b.final_score - a.final_score);
      const res = {
        path,
        stage_resolved: "tier0" as const,
        query_ms: Number((performance.now() - t0).toFixed(3)),
        matches: preMatches.slice(0, limit),
      };
      return { ...res, xml: formatErrataXml(res) };
    }
  }

  // =========================================================================
  // STAGE 1: Pre-Filtered SQLite FTS5 BM25 (Top-50 after coarse scope/OS filter!)
  // =========================================================================
  const ftsInput = isPostError
    ? `${query.query || ""} ${normError?.error_class || ""} ${normError?.error_code || ""} ${normError?.normalized_signature || ""}`
    : `${query.query || ""} ${query.action || ""}`;
  const ftsQ = buildFtsQuery(ftsInput);

  if (ftsQ) {
    const rawFts = deps.db
      .prepare(
        `SELECT e.*, -bm25(errata_fts, 4.0, 2.5, 2.0, 3.0, 1.5) AS fts_score
         FROM errata_fts f JOIN errata e ON e.rowid = f.rowid
         WHERE errata_fts MATCH ?
           AND e.status IN ('active', 'stale')
           AND (e.scope_level IN ('global', 'ecosystem') OR e.workspace_slug = ?)
         ORDER BY fts_score DESC
         LIMIT 150`
      )
      .all(ftsQ, workspace_slug) as unknown as Array<ErratumRow & { fts_score: number }>;

    let rank = 1;
    for (const row of rawFts) {
      if (!passesCoarseEnvFilter(row, query)) continue;
      // Preserve relative BM25 ordering; FTS5 MATCH guarantees a genuine lexical/stemmed hit even when small-DB IDF ~1e-6
      const rawScore = Number(row.fts_score || 0);
      bm25Map.set(row.id, { row, score: rawScore > 0 ? rawScore : 1e-6 / rank, rank });
      rank++;
      if (rank > 50) break;
    }
  }

  // =========================================================================
  // STAGE 2: Isolated-Worker Local INT8 ONNX Embedding + Pre-Filtered Int8Array Scan
  // =========================================================================
  const semanticText = isPostError
    ? `${query.query || ""} ${normError?.normalized_signature || query.error_text?.slice(0, 400) || ""}`.trim()
    : `${query.query || ""} ${query.action || ""}`.trim();

  const shouldRunSemantic = (() => {
    if (!deps.embedder || !deps.vectorIndex || deps.vectorIndex.size === 0 || !semanticText) return false;
    if (mode === "mcp") return true;
    // mode === 'hook': NEVER on PreToolUse; on PostToolUseFailure ONLY if already warm AND Stage 0+1 missed!
    if (!isPostError) return false;
    if (pinnedSeeds.size > 0 || bm25Map.size > 0) return false;
    if (!deps.embedder.isWarm()) {
      deps.embedder.warmupAsync(); // Deferred background warmup via setImmediate -> zero cold-hook blowup!
      return false;
    }
    return true;
  })();

  let usedSemantic = false;
  if (shouldRunSemantic && deps.embedder && deps.vectorIndex) {
    const timeoutMs = mode === "hook" ? 60 : 250;
    const qVec = await deps.embedder.embedQuery(semanticText, timeoutMs);
    if (qVec) {
      usedSemantic = true;
      const vecHits = deps.vectorIndex.search(
        qVec,
        (entry) =>
          passesCoarseEnvFilter(
            {
              scope_level: entry.scope_level as any,
              workspace_slug: entry.workspace_slug,
              predicates_json: entry.predicates_json,
            },
            query
          ),
        50
      );

      if (vecHits.length > 0) {
        const missingIds = vecHits.map((h) => h.id).filter((id) => !bm25Map.has(id) && !pinnedSeeds.has(id));
        const fetchedById = new Map<string, ErratumRow>();
        if (missingIds.length > 0) {
          const placeholders = missingIds.map(() => "?").join(",");
          const rows = deps.db
            .prepare(`SELECT * FROM errata WHERE id IN (${placeholders}) AND status IN ('active', 'stale')`)
            .all(...missingIds) as unknown as ErratumRow[];
          for (const r of rows) fetchedById.set(r.id, r);
        }

        let rank = 1;
        for (const h of vecHits) {
          const row = bm25Map.get(h.id)?.row || pinnedSeeds.get(h.id)?.row || fetchedById.get(h.id);
          if (!row) continue;
          semanticMap.set(h.id, { row, cosine: h.cosine, rank });
          rank++;
        }
      }
    }
  }

  // =========================================================================
  // STAGE 3: RRF Fusion + Tri-State Precondition Gate + Dynamic Invalidators (BEFORE Reranker!)
  // =========================================================================
  const allIds = new Set<string>([...pinnedSeeds.keys(), ...bm25Map.keys(), ...semanticMap.keys()]);
  const gatedCandidates: MatchResult[] = [];

  for (const id of allIds) {
    const pinned = pinnedSeeds.get(id);
    const bm = bm25Map.get(id);
    const sem = semanticMap.get(id);
    const row = pinned?.row || bm?.row || sem?.row;
    if (!row) continue;

    let matchDecision: "EXACT" | "PARTIAL";
    let unverified: string[];
    let effStatus: "active" | "stale";
    let dynamicInv: string[];
    let fpRate: number;

    if (pinned) {
      matchDecision = pinned.match;
      unverified = pinned.unverified;
      effStatus = pinned.status;
      dynamicInv = pinned.invalidated;
      fpRate = pinned.fpRate;
    } else {
      const gate = evaluatePreconditions(row, query);
      if (gate.decision === "DROP") continue;
      matchDecision = gate.decision;
      unverified = gate.unverified;
      fpRate = row.false_positive_count / Math.max(1, row.confirm_count + row.false_positive_count);
      dynamicInv = deps.invalidatorCache
        ? deps.invalidatorCache.evaluateDynamicInvalidators(row, query.workspace_path)
        : [];
      effStatus = row.status === "stale" || dynamicInv.length > 0 ? "stale" : "active";
    }

    // Pre-Action strict precision gate
    if (!isPostError && (matchDecision !== "EXACT" || effStatus !== "active" || fpRate >= 0.25)) {
      continue;
    }

    const rrf = (bm ? 1 / (RRF_K + bm.rank) : 0) + (sem ? 1 / (RRF_K + sem.rank) : 0);
    const cosBoost = sem ? Math.max(0, sem.cosine - 0.5) * 0.08 : 0;
    const utilityBonus = Math.min(0.01, Math.log2(row.confirm_count + 1) * 0.002) - fpRate * 0.04;
    const stalePenalty = effStatus === "stale" ? -0.03 : 0;
    const pinnedBoost = pinned ? (effStatus === "active" ? 50 : 0.005) : 0;
    const exactBonus = matchDecision === "EXACT" ? 0.004 : 0;

    const tier: 0 | 1 | 2 = pinned ? 0 : bm ? 1 : 2;
    gatedCandidates.push(
      buildMatchResult(
        row,
        tier,
        matchDecision,
        unverified,
        effStatus,
        dynamicInv,
        fpRate,
        bm?.score ?? 0,
        sem?.cosine ?? null,
        null,
        pinnedBoost + rrf + cosBoost + exactBonus + utilityBonus + stalePenalty
      )
    );
  }

  gatedCandidates.sort((a, b) => b.final_score - a.final_score);

  // =========================================================================
  // STAGE 4: Adaptive Child-Process Cross-Encoder Reranker (Non-Destructive Confidence-Gated!)
  // =========================================================================
  let stage_resolved: "tier0" | "bm25" | "hybrid" | "reranked" = usedSemantic ? "hybrid" : "bm25";
  let finalCandidates = gatedCandidates;

  const bmSorted = [...bm25Map.values()].sort((a, b) => b.score - a.score);
  const semSorted = [...semanticMap.values()].sort((a, b) => b.cosine - a.cosine);
  const hasConsensusEarlyExit =
    bmSorted.length >= 2 &&
    semSorted.length >= 2 &&
    bmSorted[0].row.id === semSorted[0].row.id &&
    bmSorted[0].score / Math.max(0.0001, bmSorted[1].score) >= 1.5 &&
    semSorted[0].cosine - semSorted[1].cosine >= 0.08;

  const canEscalateRerank =
    mode === "mcp" &&
    Boolean(deps.reranker) &&
    gatedCandidates.length >= 2 &&
    !hasConsensusEarlyExit &&
    Boolean(semanticText);

  if (canEscalateRerank && deps.reranker) {
    // Guarantee any pinned Stage 0 seed stays in Top-10 shortlist!
    const shortlist = gatedCandidates.slice(0, 10);
    for (const c of gatedCandidates.slice(10)) {
      if (c.tier === 0 && !shortlist.some((s) => s.id === c.id)) {
        shortlist[shortlist.length - 1] = c;
      }
    }

    const logits = await deps.reranker.scorePairs(
      semanticText,
      shortlist.map((c) => ({ id: c.id, text: buildEmbeddingProse(c) })),
      150 // P0-9 proven 150ms soft RRF fallback (separate from 1500ms hard watchdog!)
    );

    if (logits && logits.size > 0) {
      stage_resolved = "reranked";
      // P0-9 EMPIRICAL TUNING LOCK #2:
      // ms-marco-MiniLM separates real matches decisively when logit > 0, but saturates to -10..-11
      // on pure 0%-lexical-overlap paraphrases. Apply non-destructive confidence-gated boosting:
      // only boost/rerank decisively when at least one candidate fires above -2.0; otherwise preserve int8/RRF!
      let maxLogit = -Infinity;
      for (const c of shortlist) {
        const l = logits.get(c.id);
        if (l !== undefined) {
          c.rerank_logit = Number(l.toFixed(4));
          if (l > maxLogit) maxLogit = l;
        }
      }

      if (maxLogit > -2.0) {
        for (const c of shortlist) {
          const l = c.rerank_logit ?? -12;
          // Combine calibrated sigmoid boost with RRF/int8 base (preserving pinned Stage-0 active priority)
          const sig = 1 / (1 + Math.exp(-l));
          c.final_score = (c.tier === 0 && c.status === "active" ? 50 : 0) + sig * 10 + c.final_score;
        }
        shortlist.sort((a, b) => b.final_score - a.final_score);
      }
      finalCandidates = shortlist;
    }
  }

  // Relevance Floor (reject unrelated noise while preserving Tier-0 seeds, FTS5 MATCH hits, & calibrated semantic hits)
  const filtered = finalCandidates.filter((c) => {
    if (c.tier === 0) return true;
    if (c.rerank_logit !== null && c.rerank_logit >= 0.0) return true;
    if (c.bm25_score > 0) return true;
    if (c.cosine_score !== null && c.cosine_score >= (c.rerank_logit !== null && c.rerank_logit < -5 ? HIGH_CONF_COSINE_FLOOR : MIN_COSINE_FLOOR)) {
      return true;
    }
    return false;
  });

  // Ensure any pinned Stage 0 seed survives Top-N output if not superseded by strictly active exact hits
  const top = filtered.slice(0, limit);
  for (const seed of filtered) {
    if (seed.tier === 0 && !top.some((t) => t.id === seed.id) && top.length > 0) {
      top[top.length - 1] = seed;
      break;
    }
  }

  const res = {
    path,
    stage_resolved,
    query_ms: Number((performance.now() - t0).toFixed(3)),
    matches: top,
  };
  return { ...res, xml: formatErrataXml(res) };
}

function buildMatchResult(
  row: ErratumRow,
  tier: 0 | 1 | 2,
  match: "EXACT" | "PARTIAL",
  unverified: string[],
  status: "active" | "stale",
  invalidated_in_workspace: string[],
  fp_rate: number,
  bm25_score: number,
  cosine_score: number | null,
  rerank_logit: number | null,
  final_score: number
): MatchResult {
  return {
    id: row.id,
    tier,
    match,
    unverified,
    status,
    invalidated_in_workspace,
    trust_tier: row.trust_tier,
    enforcement: row.enforcement,
    scope_level: row.scope_level,
    title: row.title,
    what_failed: row.what_failed,
    root_cause: row.root_cause,
    verified_fix: row.verified_fix,
    context_notes: row.context_notes,
    predicates: JSON.parse(row.predicates_json || "{}"),
    confirm_count: row.confirm_count,
    false_positive_count: row.false_positive_count,
    fp_rate,
    bm25_score,
    cosine_score,
    rerank_logit,
    final_score,
  };
}
