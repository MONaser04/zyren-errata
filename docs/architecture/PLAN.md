# ŽYREN Errata — Final Architectural & Verification Plan (v3.1)

> **Status:** Final Pre-Implementation Spec v3.1 (All Round-1, Round-2, & Round-3 Final Critic Patches Applied -> Executing `P0-9` Empirical ML/Worker Verification Before Phase 1)  
> **Brand & Directory:** `ŽYREN Errata` (`D:\PROJECTS\zyren-errata`)  
> **Unified Data Root (`resolveDataDir()`):** `%LOCALAPPDATA%\zyren-errata` on Windows, `~/.zyren-errata` on Linux/macOS (overridable via `ZYREN_ERRATA_HOME`).  
> **Language Policy:** 100% Canonical English across all project files, schemas, stored errata, and retrieval outputs (regardless of user conversation language).  
> **Runtime Compatibility:** Node.js `>= 22.13` / `24 LTS` / `26+` (built-in flagless `node:sqlite`, zero `node-gyp` native compilation).  
> **Longevity Horizon:** Multi-decade portability (`2026–2050+`), model-agnostic, harness-agnostic, local-first, zero vendor lock-in.

---

## 1. Executive Summary & Architectural Philosophy

**ŽYREN Errata** is a standalone, local-first, cross-agent **Contextual Failure & Anti-Pattern Registry** engineered for every AI coding agent, subagent, CLI, and IDE harness. Named after hardware/silicon errata sheets—the decades-old engineering standard for documenting defects alongside exact triggering conditions, symptoms, workarounds, and fix status—ŽYREN Errata eliminates cross-session and cross-agent amnesia for **negative knowledge** while strictly preventing false-positive blocks.

### Core Design Pillars

1. **Context-Conditioned Negative Knowledge (Formal Tri-State Precondition Gate):** Grounded in ICLR 2026 research (*Agentic Context Engineering* and *ReasoningBank*), naive similarity over error logs produces high false-positive rates that poison reasoning and block valid fixes. Every erratum separates machine-evaluable structured predicates from advisory prose and evaluates both positive and `exclude` predicates via a strict tri-state truth table (`MATCH` | `MISMATCH` | `UNKNOWN`).
2. **Evidence-Backed Multiphase Adaptive Retrieval (Fingerprint + BM25 + Local INT8 Embeddings + Conditional Reranker):**
   - Official benchmarks (Anthropic *Contextual Retrieval*: **49%** failure reduction with Hybrid and **67%** with Reranking; *LoCoMo* / *LongMemEval*: Recall@5 `> 0.98`, accuracy jump `~63% -> 80%+`; Elastic/Weaviate/Vespa.ai: `+15–30%` recall from Hybrid and `+10–40%` nDCG from Reranking) prove that lexical search alone misses zero-overlap semantic paraphrases (e.g., `"RAM keeps growing"` vs. `"memory leak in native buffer"`).
   - Simultaneously, *Adaptive Re-Ranking* (Cinar Genc et al., arXiv June 2026) proves that `~40%` of queries gain `0%` from heavy reranking while only `~11%` genuinely need it—so adaptive early-exit routing delivers **`1.15×` to `53×` lower median latency** with equal or higher `nDCG@10`.
   - ŽYREN Errata implements **Multiphase Cascading Retrieval**: instant `1–5ms` Tier-0 Fingerprint + FTS5 BM25 on real-time hooks; parallel Hybrid (`BM25 + 1-Bit BQ INT8 ONNX Embeddings` via RRF) on semantic lookups; **Precondition Gate BEFORE reranking**; and a lazy-loaded, idle-unloading **Adaptive Cross-Encoder Reranker** triggered *only* on ambiguous MCP shortlists (`<= 10` post-gate candidates, never in real-time hooks).
3. **Database-Enforced Memory & Workspace Isolation (OWASP `ASI06:2026`):** Completely isolated from personal lifelong memory (`zyren-companion`). SQLite `CHECK` constraints physically enforce that autonomous agents may **only** create `workspace`-scoped `advisory` errata; promotion to `global`/`ecosystem` scope or `enforcement='deny'` strictly requires `trust_tier='human_verified'`.
4. **Single-Writer Transactional Consistency (Zero Split-Brain):** SQLite WAL is the **sole atomic source of truth**. Every permanent mutation updates materialized `errata` rows and appends a full-envelope checksummed row to the append-only `events` table inside **one SQLite transaction**. Plaintext `ledger/YYYY/YYYY-MM.jsonl` files are strictly an idempotent, watermark-tracked export (`last_exported_seq`) with startup tail-recovery for 20–50+ year archival and deterministic bit-for-bit rebuilds. All semantic vectors are strictly **derived indexes** (excluded from `events`/JSONL and rebuildable whenever models evolve).
5. **Model-Agnostic Ports & Graceful Offline Degradation:** Embeddings and rerankers sit behind clean Hexagonal ports (`EmbeddingProvider`, `RerankerProvider`) with zero hardcoded vendor lock-in. Models install explicitly via `zyren-errata models install` (SHA-256 verified, zero mid-hook network downloads); if absent, the engine degrades cleanly to `NoopSemanticIndex` / `NoopReranker` with zero errors.
6. **Hardened Canonical English Gate & Empirical Phase-0 Proof:** All stored prose is enforced as canonical English via a `< 0.5ms` deterministic gate (`24/24 = 100%` verified in `P0-6`), and all core subsystems (`P0-1..P0-8`) are already empirically verified on Windows (`8/8 PASS`), with `P0-9` specified to empirically verify the local INT8 ONNX Embedding + 1-Bit BQ + Adaptive Reranker tier before Phase 1 production coding.

---

## 2. Data Model, Consistency & Lifecycle

### 2.1 Strict Four-Zone Storage Separation

1. **Permanent Zero-Delete Vault (`errata` + `events` + `errata_fts`):**
   - Protected by SQLite `BEFORE DELETE RAISE(ABORT, 'ZERO_DELETE_POLICY')` triggers, plus `BEFORE UPDATE RAISE(ABORT, 'APPEND_ONLY_EVENTS')` on `events`.
   - Every mutation runs inside one atomic SQLite transaction writing both `errata` and `events`, then exported idempotently to `ledger/YYYY/YYYY-MM.jsonl`.
2. **Derived Semantic Index (`errata_vectors`):**
   - Strictly derived from canonical English `errata` text (`title + what_failed + root_cause + normalized_signature + keywords`).
   - Excluded from `events` and JSONL ledger so switching embedding models years from now requires zero ledger migration—just `zyren-errata rebuild-vectors` (indexing strictly `status IN ('active', 'stale')` rows; `archive`/`supersede` immediately evicts IDs from the in-memory vector cache).
   - Stores **L2-normalized `int8` scalar-quantized vectors** (`vec_int8 BLOB`, `384-dim` = `384 bytes/erratum` -> `0.77 MB` for `2k` rows, `3.8 MB` for `10k` rows, `38.4 MB` for `100k` rows, retaining `~99%+` of `float32` cosine recall without the `5–10%+` first-pass recall loss of unrescored `384-dim` 1-bit BQ; optional coarse 1-bit BQ pre-filter *backed by `vec_int8` rescoring* activates only if a workspace exceeds `50,000` active rows).
3. **Non-Ledgered Runtime Telemetry (`errata_runtime_stats`):**
   - Stores hot-path read telemetry (`last_matched_at`, `match_count`) asynchronously outside `events`/JSONL so reads never bloat the ledger, `mode=ro` fallback works cleanly, and `rebuild` achieves 100% bit-for-bit parity on `errata` + `events`.
4. **Volatile Auto-Capture Buffer (`ephemeral_candidates`):**
   - Un-ledgered, exempt from Zero-Delete triggers, hard-capped at `500` rows with a `7-day` TTL.
   - Deterministic eviction order: delete `expires_at < now` first, then trim rows exceeding `500` ordered by `recovered_later ASC, last_seen_at ASC`.

### 2.2 Complete Hardened SQLite DDL (`schema_version = 1`)

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA user_version = 1;

-- 1. Single atomic append-only event log (sole source of truth for JSONL export & rebuild)
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT UNIQUE NOT NULL,            -- ULID
  schema_version INTEGER NOT NULL DEFAULT 1,
  ts TEXT NOT NULL,                         -- ISO-8601 UTC
  actor TEXT NOT NULL CHECK(actor IN ('agent', 'human', 'system')),
  op TEXT NOT NULL CHECK(op IN ('record', 'upsert_confirm', 'verify', 'promote', 'supersede', 'mark_stale', 'archive', 'restore')),
  erratum_id TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  line_sha256 TEXT NOT NULL                 -- SHA-256 over canonical full envelope + JCS-sorted payload_json
);

-- 2. Materialized context-conditioned errata with database-enforced OWASP ASI06 guards
CREATE TABLE IF NOT EXISTS errata (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,                  -- ULID
  schema_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'stale', 'superseded', 'archived')),
  trust_tier TEXT NOT NULL DEFAULT 'agent_verified' CHECK(trust_tier IN ('agent_verified', 'human_verified')),
  enforcement TEXT NOT NULL DEFAULT 'advisory' CHECK(enforcement IN ('advisory', 'deny')),
  scope_level TEXT NOT NULL DEFAULT 'workspace' CHECK(scope_level IN ('workspace', 'ecosystem', 'global')),
  proposed_scope TEXT NOT NULL DEFAULT 'workspace' CHECK(proposed_scope IN ('workspace', 'ecosystem', 'global')),
  workspace_slug TEXT NOT NULL DEFAULT '',
  fingerprint_hash TEXT,                    -- SHA-256 of normalized post-error signature (NULL for pure pre-action rules)
  error_class TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  normalized_signature TEXT NOT NULL DEFAULT '',
  raw_excerpt TEXT NOT NULL DEFAULT '',     -- Scrubbed head+tail excerpt <= 600 chars
  title TEXT NOT NULL,                      -- <= 120 chars canonical English
  what_failed TEXT NOT NULL,                -- Exact failed action/command/API usage
  root_cause TEXT NOT NULL,                 -- Verified causal explanation
  verified_fix TEXT NOT NULL DEFAULT '',    -- Recommended workaround/fix (NEVER auto-filled from raw stderr)
  verification_evidence TEXT NOT NULL DEFAULT '',
  predicates_json TEXT NOT NULL CHECK(json_valid(predicates_json)), -- Canonicalized JSON (excludes path_globs!)
  command_patterns_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(command_patterns_json)),
  path_globs_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(path_globs_json)),
  context_notes TEXT NOT NULL DEFAULT '',   -- Advisory prose (not machine-evaluated)
  invalidators_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(invalidators_json)),
  keywords TEXT NOT NULL DEFAULT '',
  confirm_count INTEGER NOT NULL DEFAULT 1,
  false_positive_count INTEGER NOT NULL DEFAULT 0,
  superseded_by TEXT,
  archived_at TEXT,
  archived_by TEXT,
  archive_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- Hard OWASP ASI06 database-level invariants:
  CHECK(enforcement != 'deny' OR trust_tier = 'human_verified'),
  CHECK(scope_level = 'workspace' OR trust_tier = 'human_verified')
);

CREATE INDEX IF NOT EXISTS idx_errata_fp ON errata(fingerprint_hash, status) WHERE fingerprint_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_errata_scope ON errata(status, scope_level, workspace_slug);

-- 3. Derived L2-normalized int8 scalar-quantized semantic vector cache (excluded from events/JSONL; rebuildable anytime)
CREATE TABLE IF NOT EXISTS errata_vectors (
  erratum_id TEXT PRIMARY KEY REFERENCES errata(id),
  embed_model_id TEXT NOT NULL,             -- Logical configured model slug (e.g. 'bge-small-en-v1.5-int8')
  embed_dim INTEGER NOT NULL,               -- e.g. 384 (384 bytes int8)
  text_sha256 TEXT NOT NULL,                -- Hash of embedded canonical English text for drift detection
  vec_int8 BLOB NOT NULL,                   -- L2-normalized int8 scalar vector (embed_dim bytes)
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vec_model ON errata_vectors(embed_model_id);

-- 4. Non-ledgered runtime stats (excluded from ledger rebuild parity & safe under mode=ro)
CREATE TABLE IF NOT EXISTS errata_runtime_stats (
  erratum_id TEXT PRIMARY KEY,
  match_count INTEGER NOT NULL DEFAULT 0,
  last_matched_at TEXT NOT NULL
);

-- 5. External-content FTS5 (column-scoped UPDATE trigger: telemetry updates incur 0 FTS writes!)
CREATE VIRTUAL TABLE IF NOT EXISTS errata_fts USING fts5(
  title,
  what_failed,
  root_cause,
  normalized_signature,
  keywords,
  content='errata',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS errata_ai AFTER INSERT ON errata BEGIN
  INSERT INTO errata_fts(rowid, title, what_failed, root_cause, normalized_signature, keywords)
  VALUES (new.rowid, new.title, new.what_failed, new.root_cause, new.normalized_signature, new.keywords);
END;

CREATE TRIGGER IF NOT EXISTS errata_au AFTER UPDATE OF title, what_failed, root_cause, normalized_signature, keywords ON errata BEGIN
  INSERT INTO errata_fts(errata_fts, rowid, title, what_failed, root_cause, normalized_signature, keywords)
  VALUES ('delete', old.rowid, old.title, old.what_failed, old.root_cause, old.normalized_signature, old.keywords);
  INSERT INTO errata_fts(rowid, title, what_failed, root_cause, normalized_signature, keywords)
  VALUES (new.rowid, new.title, new.what_failed, new.root_cause, new.normalized_signature, new.keywords);
END;

-- 6. Engine-level Zero-Delete & Append-Only guards on permanent tables
CREATE TRIGGER IF NOT EXISTS errata_no_delete BEFORE DELETE ON errata BEGIN
  SELECT RAISE(ABORT, 'ZERO_DELETE_POLICY');
END;

CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN
  SELECT RAISE(ABORT, 'ZERO_DELETE_POLICY');
END;

CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN
  SELECT RAISE(ABORT, 'APPEND_ONLY_EVENTS');
END;

-- 7. Volatile auto-capture table (TTL-pruned, exempt from Zero-Delete & JSONL ledger)
CREATE TABLE IF NOT EXISTS ephemeral_candidates (
  id TEXT PRIMARY KEY,
  workspace_slug TEXT NOT NULL,
  fingerprint_hash TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  command_norm TEXT NOT NULL DEFAULT '',
  normalized_signature TEXT NOT NULL,
  raw_excerpt TEXT NOT NULL,
  env_json TEXT NOT NULL CHECK(json_valid(env_json)),
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  recovered_later INTEGER NOT NULL DEFAULT 0,
  proposed_scope TEXT NOT NULL DEFAULT 'workspace' CHECK(proposed_scope IN ('workspace', 'ecosystem', 'global')),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cand_ws_fp ON ephemeral_candidates(workspace_slug, fingerprint_hash);
CREATE INDEX IF NOT EXISTS idx_cand_prune ON ephemeral_candidates(expires_at, recovered_later, last_seen_at);

-- 8. Watermarks & system metadata
CREATE TABLE IF NOT EXISTS meta_state (
  key TEXT PRIMARY KEY,                     -- 'last_exported_seq' | 'schema_version' | 'active_embed_model'
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

### 2.3 Full-Envelope Checksummed JSONL Ledger & Crash-Safe Rebuild Contract

- **Tamper-Proof Envelope Hash (`line_sha256`):** Computed over canonical JSON array:
  `SHA-256(JSON.stringify([seq, event_id, schema_version, ts, actor, op, erratum_id, canonicalJson(payload)]))`
  where `canonicalJson` recursively sorts all object keys.
- **Startup Tail Recovery Before Resuming Export:** Before appending new events to the active `YYYY-MM.jsonl` file, truncate any trailing incomplete or checksum-failed partial line back to the last valid `\n`-terminated checksum-verified line, and advance `meta_state.last_exported_seq = max(stored, last_valid_line.seq)`.
- **Deterministic Rebuild (`zyren-errata rebuild`):** Replays `ledger/**/*.jsonl` in `seq` order, verifying `line_sha256` on every line (aborting on any mid-file tamper; skipping only a trailing incomplete line with warning), applying schema upcasters (`v1 -> vN`), running `errata_fts` `integrity-check`, and optionally triggering `rebuild-vectors` asynchronously if a local embedding model is installed.

---

## 3. Formal Precondition Predicate Schema & Tri-State Evaluation

### 3.1 Single Source of Truth Predicate Schema (`predicates_json`)

`path_globs` lives **exclusively** in `errata.path_globs_json` (never duplicated inside `predicates_json`):

```json
{
  "os_family": "windows",
  "shell": "powershell-5.1",
  "runtime": [{ "name": "node", "semver_range": ">=22.0.0 <27.0.0" }],
  "packages": [{ "name": "wrangler", "semver_range": "^4.0.0" }],
  "exclude": {
    "os_family": ["linux", "macos"],
    "shell": ["pwsh-7+", "bash"],
    "runtime": [],
    "packages": [{ "name": "wrangler", "semver_range": ">=5.0.0" }]
  }
}
```

- **Fixed Canonical Vocabularies:** `os_family` (`"windows" | "linux" | "macos" | "any"`), `shell` (`"powershell-5.1" | "pwsh-7+" | "cmd" | "bash" | "zsh" | "sh" | "any"`).
- **Server-Side Auto-Inference:** Whenever a caller omits `env`, the daemon/hook supplies auto-detected `os_family`, `shell`, `workspace_slug`, cached runtime versions, and workspace package versions.

### 3.2 Explicit Tri-State Truth Table (`MATCH` | `MISMATCH` | `UNKNOWN`)

1. **Workspace Isolation Check:** If `scope_level === 'workspace'` AND `erratum.workspace_slug !== query.workspace_slug` -> **HARD DROP**.
2. **Positive Predicates (AND across fields and `runtime`/`packages` items; OR across `path_globs_json` when target `files` are queried):** `MISMATCH` -> **HARD DROP**; `UNKNOWN` -> `unverified.push(field)`; `MATCH` -> satisfied.
3. **`exclude` Predicates (OR across fields and array items):** `MATCH` -> **HARD DROP**; `UNKNOWN` -> `unverified.push("exclude:" + field)` (yields `PARTIAL`, never `EXACT` and never `DROP`); `MISMATCH` -> satisfied.
4. **Final Classification:** Any `DROP` -> suppressed; zero `DROP`s + `unverified.length === 0` -> **`CONTEXT_MATCH: EXACT`**; zero `DROP`s + `unverified.length > 0` -> **`CONTEXT_MATCH: PARTIAL`** with explicit `unverified` list.

### 3.3 Dynamic Per-Workspace Invalidators (Zero Global Poisoning)

- `invalidators_json` stores targeted invalidators (`package_version` with `fixed_in` semver range, or `file_sha256` on a specific `rel_path`).
- Cached in memory by `(workspace_root, file_path, mtimeMs, size)` — empirically verified in `P0-4` at **`0.08ms` p95** on a `2.57 MB` `package-lock.json`.
- **No Global Poisoning:** Evaluating a `package_version` invalidator on a `global`/`ecosystem` erratum NEVER mutates `errata.status` in SQLite; it dynamically flags that query response `STATUS: STALE (invalidated in this workspace by: ...)` while leaving other workspaces `active`.

---

## 4. Multiphase Adaptive Retrieval Engine (Hybrid + Conditional Reranker)

### 4.1 Ordered Secret-First Error Normalization Pipeline (Post-Error)

1. **Input Bound:** First `64 KB` (`32 KB` head + `32 KB` tail).
2. **ANSI Strip:** Remove all CSI/OSC terminal escape codes.
3. **Secret & Path Scrubbing (BEFORE Truncation!):** Line-stateful PEM redaction (scrubs unclosed `BEGIN...KEY` blocks to EOF), API keys, JWTs, Bearer tokens, URL credentials, `SECRET=/TOKEN=/PASSWORD=`, and `<HOME>` / `<WORKSPACE>` normalization.
4. **Head + Tail Window Extraction:** First `15` lines + last `25` lines.
5. **Wrapper Stripping & Deterministic Core Extraction:** Strip `npm ERR!`, `Command failed`, stack frames (`at ...`, `File "..."`), extract `error_class`, `error_code`, and stack-independent `normalized_core`.
6. **Volatile Token Normalization & Fingerprint:** Normalize UUIDs, timestamps, hex addresses, PIDs, ports, `:L:C`, paths -> `fingerprint_hash = sha256(error_class + "|" + error_code + "|" + normalized_core)`.
7. **Excerpt Cap:** Store scrubbed `raw_excerpt` capped at `<= 600` chars *after* hashing.

### 4.2 Five-Stage Multiphase Cascading Retrieval Pipeline

```mermaid
flowchart LR
    Q["Query / Hook<br/>(mode: hook | mcp)"] --> S0["Stage 0: Tier-0 Exact Override<br/>Post-Error Fingerprint OR Pre-Action Command/Glob (<2ms)"]
    S0 -->|"Tier-0 EXACT hit -> Early Exit!"| OUT["Compact XML Card<br/>(<=450 tokens, 0ms ML cost)"]
    S0 -->|"No Tier-0 decisive hit"| S1["Stage 1: Lexical FTS5 BM25 (<2ms)"]
    S0 -->|"mode=mcp OR Stage 0+1 miss"| S2["Stage 2: Local INT8 ONNX Embedding<br/>+ Scope-Pre-Filtered 1-Bit BQ Hamming (<15ms)"]
    S1 --> RRF["Reciprocal Rank Fusion (RRF, k=60)<br/>Top-30 Candidate Pool"]
    S2 --> RRF
    RRF --> GATE["Stage 3: Tri-State Precondition Gate<br/>& Dynamic Per-Workspace Invalidators<br/>(Hard Drops BEFORE Reranker!)"]
    GATE --> ROUTER{"Stage 4: Adaptive Reranker Router<br/>mode=mcp AND survivors>=2 AND ambiguous?"}
    ROUTER -->|"Early Exit (~89% queries)"| OUT
    ROUTER -->|"Escalate (~11% ambiguous MCP queries)"| RR["Local INT8 Cross-Encoder Reranker<br/>(<=10 length-sorted candidates, <=120ms cap)"]
    RR --> OUT
```

#### Stage-by-Stage Engineering Contract

1. **Stage 0 — Tier-0 Exact Override (`< 2ms`):**
   - *Post-Error:* Indexed `fingerprint_hash` match **early-exits ONLY IF** `status === 'active' && !dynamically_invalidated && false_positive_rate < 0.25 && match === 'EXACT'` (pinned rank #1, `0ms` ML cost). Any `PARTIAL` or dynamically-stale Stage 0 fingerprint hit is **never dropped and never short-circuits**—it is carried forward as a pinned seed into the merged Stage 3/4 pool so newer active errata still compete cleanly.
   - *Pre-Action (`action`/`files` without `error_text`):* Safe non-regex tokenized command prefix/subsequence/operator matching + linear-time POSIX glob matching, strictly gated by `match === 'EXACT' && status === 'active' && false_positive_rate < 0.25`.
2. **Stage 1 — Pre-Filtered SQLite FTS5 BM25 (`< 2ms`):**
   - Joins `errata` with upfront scope/status/coarse-OS filtering (`status IN ('active', 'stale')`, `(scope_level IN ('global','ecosystem') OR workspace_slug = ?)`, and coarse known `os_family`/`shell` exclusion) and fetches **Top-50** candidates so out-of-OS global rows never starve valid workspace matches.
3. **Stage 2 — Isolated-Worker Local INT8 ONNX Embeddings + Scope-Pre-Filtered `int8` Dot-Product (`< 15ms`):**
   - **Reference Default Model (Swappable via `EmbeddingProvider` Port with `query_prefix`):** Compact English-only INT8 ONNX transformer (`bge-small-en-v1.5`, `~33M` params, `384-dim`, `512`-token context) applying the official asymmetric `query_prefix` (`"Represent this sentence for searching relevant passages: "`) on **queries only** (never documents), tokenized via local WordPiece tokenizer.
   - **Pre-Filtered `Int8Array` Scan (`384 B/record`):** Daemon maintains an in-memory `Int8Array` cache partitioned by `scope_level`/`workspace_slug` (strictly `status IN ('active','stale')`; immediate eviction on `archive`/`supersede`). Fetches **Top-50** pre-filtered semantic candidates (`< 3ms` for `10,000` scoped vectors; optional coarse 1-bit BQ + `vec_int8` rescoring above `50k` rows).
   - **Warm-Only Hook Policy (Zero Cold-Hook Timeout Blowups):**
     - `mode === 'mcp'`: Runs Stage 2 in parallel with Stage 1 (lazy-starting the `worker_threads` embedder if needed).
     - `mode === 'hook'` (`PostToolUseFailure`): Invokes Stage 2 **ONLY IF** the embedding worker is **already warm** (with a strict `<= 60ms` internal cap). If cold, immediately returns Stage 0+1 (`< 5ms`) and triggers async background warmup so hooks never blow the `150ms` fail-open budget. Never runs on `PreToolUse` hooks or in `mode=ro` fallback.
   - **Bounded Async Write Queue:** `errata_record` commits to SQLite and returns immediately (`< 5ms`); coalesced in-memory queue (capped at `1,000` IDs, low-priority worker batching) updates `errata_vectors`, with startup `LEFT JOIN errata_vectors` drift catch-up (`v.erratum_id IS NULL OR v.text_sha256 != current_sha256`) and circuit-breaker to `NoopSemanticIndex` on corrupted models.
4. **Stage 3 — Precondition Gate & Non-Escalated Relevance Floor BEFORE Reranking:**
   - Every candidate from `RRF (k=60)` (Top-50 per branch + any pinned Stage 0 `PARTIAL`/stale seeds) passes through the Tri-State Precondition Gate + dynamic per-workspace invalidators + global `false_positive_rate < 0.25` demotion **before** Stage 4.
   - **Non-Escalated Relevance Floor:** When Stage 4 is skipped, non-Tier-0 candidates MUST clear an explicit relevance floor (`bm25_score >= min_bm25` OR `cosine_sim >= min_cosine`, calibrated in `P0-9`) so unrelated queries with 1 weak survivor never leak irrelevant noise.
5. **Stage 4 — Isolated Child-Process Adaptive Cross-Encoder Reranker (`Early-Exit Router`):**
   - **Reference Default Model (Swappable via `RerankerProvider` Port):** Lightweight English INT8 ONNX cross-encoder (`ms-marco-MiniLM-L-6-v2`, `~22.7M` params, `512`-token context) running in a **dedicated killable child process** so wall-clock timeout preemption (`<= 120ms`) is 100% deterministic and idle termination reclaims 100% of Windows OS RAM!
   - **Deterministic Early-Exit Rules (Skips Reranker at `0ms` cost when ANY holds):**
     1. `mode === 'hook'`, OR
     2. Stage 0 Tier-0 active exact match already won, OR
     3. Fewer than `2` post-gate candidates survived, OR
     4. Explicit Consensus Margin: Top-1 ranks `#1` in *both* BM25 and Semantic branches with **BM25 ratio `s1 / s2 >= 1.5` AND cosine margin `c1 - c2 >= 0.08`**, OR
     5. Reranker model is not installed locally (`NoopReranker` fallback).
   - **Bounded Execution & Logit Calibration:** Caps shortlist to **Top-10** length-sorted post-gate candidates, strictly enforces `<= 120ms` wall-clock timeout (aborting cleanly to RRF order), and maps raw unbounded logits (`~ -12..+12`) through a calibrated relevance floor (empirically verified in `P0-9` against sibling decoys and negative queries). All returned `<zyren_errata>` XML fields escape XML special chars and closing tags (`</zyren_errata>`) to prevent XML-breakout prompt injection.

### 4.3 Isolated ONNX Runtime Safeguards & Resource Budgets (Verified 2026 Gotchas)

- **Main-Thread Protection (Zero Event-Loop Starvation):** Because `onnxruntime-node`'s `session.run()` executes C++ synchronously on its calling thread, **zero** ONNX tokenization or inference EVER runs on the daemon's main event loop. Embedding runs inside a dedicated `worker_threads` worker; adaptive reranking runs in a dedicated killable child process. Native ONNX loading uses dynamic `import()` wrapped in `try/catch` -> clean `Noop` degradation if Windows `vcruntime140.dll` or runtime binaries are absent.
- **Memory & Thread Controls:** `enableCpuMemArena: false`, `enableMemPattern: false`, `intraOpNumThreads = Math.min(4, os.cpus().length)`, `interOpNumThreads = 1`. Idle child-process reranker terminates after `10 minutes` of inactivity (guaranteed OS RSS reclamation on Windows!).
- **Load-Time Integrity Verification:** Models download ONLY via explicit `zyren-errata models install` into `<dataDir>/models/`, AND the daemon verifies pinned SHA-256 hashes of `model.onnx` + `tokenizer.json` + `tokenizer_config.json` **on every cold load** (`< 25ms` once) against a read-only manifest before executing—circuit-breaking to `Noop` on any tamper.
- **Health Telemetry (`/api/health`):** Exposes `embedderState`, `rerankerState`, `workerRssMb`, and `embedQueueDepth` for Dashboard View 2 and automated `P0-9` assertions.

### 4.4 Context-Aware Deduplication & Upsert Rule (Hardened via `P0-1`)

On `errata_record`, merge (`op = 'upsert_confirm'`) with an existing active row **ONLY IF ALL FOUR match**:
1. Same `workspace_slug` and `scope_level`,
2. Identical canonicalized `predicates_json`,
3. Matching `fingerprint_hash` (when non-null) OR Jaccard token similarity **`>= 0.85`** across `title + what_failed + root_cause` (retaining 1–2 char tokens `[a-z0-9_]+` so `VAR_1` and `VAR_2` never falsely collapse!).

---

## 5. Single-Writer Daemon, Windows IPC & Localhost Security

- **Unified HTTP/1.1 Wire Protocol:** Daemon listens simultaneously on Windows Named Pipe `\\.\pipe\zyren-errata-<sha256(username).slice(0,12)>` (Unix Domain Socket `<dataDir>/daemon.sock` `0o600` on Linux/macOS) AND deterministic loopback `127.0.0.1:47821` (overridable via `ZYREN_ERRATA_PORT`), sharing one Bearer-authenticated route handler.
- **OS-Atomic Election & Safe Detached Spawn:** `EADDRINUSE` on Named Pipe bind cleanly elects a single daemon (`10` parallel processes -> `1` PID, `0` errors across `500` ops verified in `P0-2`). Detached spawn uses exclusive `wx` lockfile (with dead-PID stale recovery), `{ detached: true, windowsHide: true, stdio: 'ignore' }` + `child.unref()`, and atomic `runtime.json` write after both listeners bind.
- **Fail-Safe `mode=ro` Fallback:** If daemon is unreachable after `150ms`, `zyren-errata-mcp` falls back strictly to **read-only SQLite WAL** (`mode=ro`) running Stage 0 + Stage 1 BM25 + Stage 3 Gate ONLY (strictly **no ONNX loading**, preserving verified `11.61ms` latency in `P0-2`); writes cleanly refuse without dual-writing.
- **Dashboard Nonce Bootstrap & Browser-Safe SSE Auth (Verified `100%` in `P0-7`):**
  - `zyren-errata ui` mints a 60s single-use 256-bit nonce via Named Pipe `POST /internal/auth/bootstrap-nonce`.
  - `GET /auth/bootstrap?nonce=...` burns the nonce, sets `HttpOnly; SameSite=Strict; Path=/` cookie, and responds `303 See Other -> /` with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.
  - Authenticated `GET /api/session` delivers the CSRF token; mutating requests require cookie + `X-Zyren-CSRF` + `Origin` + `Sec-Fetch-Site: same-origin`.
  - `GET /api/events` (SSE) requires cookie + `Sec-Fetch-Site: same-origin` and rejects `Origin` only if present and mismatched.

---

## 6. Minimal-Friction MCP Surface & Verified v1 Hook Contracts

### 6.1 Strictly 5 Flat MCP Tools

| Tool | Required Args | Notes |
| :--- | :--- | :--- |
| `errata_check` | `query` (or `error_text` / `action`) | Runs full Multiphase Adaptive pipeline (`mode='mcp'`); returns `<= 450`-token XML block (`<zyren_errata trust="advisory_evidence">`). |
| `errata_record` | **`title`, `what_failed`, `root_cause`** | Auto-infers env/workspace/fingerprint; enforces `scope_level='workspace'` for agents; queues async vector indexing. |
| `errata_verify` | `id`, `outcome` (`confirmed` \| `false_positive` \| `fixed_upstream` \| `attach_fix`) | Updates utility counters (`false_positive_rate = false_positive_count / (confirm_count + false_positive_count)`) or attaches verified fix. |
| `errata_inspect` | `id` | Progressive-disclosure deep view (full scrubbed trace, predicates, invalidators, event lineage). |
| `errata_manage` | `id`, `operation` (`supersede` \| `mark_stale` \| `archive` \| `restore`) | Bi-temporal succession & reversible Zero-Delete archive. |

### 6.2 Verified v1 Harness Hook Contracts (Empirically Benchmarked in `P0-5`)

| Harness | Transport (Phase-0 Proven) | Events Hooked (NEVER Read-Only Tools) | Fail-Open Budget |
| :--- | :--- | :--- | :--- |
| **Claude Code** (`~/.claude/settings.json`) | Native `type: "http"` -> `http://127.0.0.1:47821` (`Authorization: Bearer $ZYREN_ERRATA_TOKEN` via `allowedEnvVars`) — **measured `1.46ms` warm p50** | `SessionStart`, `PreToolUse` (`Bash\|Edit\|Write`), `PostToolUseFailure`, `PostToolUse` (passive recovery) | `mode='hook'` (no reranker); `timeout: 1`s, fail-open. |
| **Antigravity** (`~/.gemini/config/hooks.json`) | `curl.exe` -> `http://127.0.0.1:47821` with `\|\| echo {}` wrapper — **measured `18.05ms` warm p50** (`5.5×` faster than Node `99ms` and `27×` faster than PowerShell `486ms`!) | `SessionStart`, `PostToolUse` (`run_command\|edit_file\|write_file`), `PreInvocation` (debounced per `(conversationId, erratumId)`) | `mode='hook'` (no reranker); `--max-time 0.15`, always exit `0` fail-open (`31.2ms` measured abort). |

---

## 7. Hardened Canonical English Gate & Focused 2-View Dashboard

- **Canonical English Gate (Verified `24/24 = 100%` in `2.4ms` in `P0-6`):** Strips fenced/backticked code and boundary-delimited short literals (preserving contractions), enforces non-Latin `<= 5%`, catches short `< 6`-word German/French/Spanish/Franco-Arab prose while allowlisting technical identifiers (`uint8array`, `utf8mb4`, `k8s`, `e2e`, `h264`, `p95`, `win32api`, etc.), and returns an agent-readable self-correction error.
- **Focused 2-View ŽYREN FRAME Dashboard:** Localhost-only (`127.0.0.1:47821`), strict CSP, zero `innerHTML`, zero external CDNs, self-hosted Space Grotesk / Inter / JetBrains Mono, official ŽYREN FRAME palette (`#070B14`, `#0B101E`, `#11182B`, `#6366F1`, `#8B5CF6`, `#F8FAFC`, `#10B981`, `#F59E0B`):
  1. **View 1 — Errata Vault & Candidate Curation:** Filter active/stale/archived errata, inspect `predicates` vs `exclude`, 1-click **Approve Candidate**, **Promote to Global/Ecosystem (Human Gate)**, **Supersede**, or **Archive/Restore**.
  2. **View 2 — Live Activity, Retrieval Escalation & Latency Strip (SSE):** Real-time stream showing which stage resolved each query (`Tier-0`, `BM25`, `Hybrid`, `Reranked`), latency (`ms`), model load state, prevented repeats, false-positive rate, and collapsible raw diagnostics drawer.

---

## 8. Phase 0 Verification Status & New Suite `P0-9`

### 8.1 Completed Empirical Suites (`8/8 PASS` — See `PHASE0_RESULTS.md`)

- **P0-1 (Atomic SQLite `events`, Zero-Delete, Tamper Detection, Crash Recovery & Rebuild Parity):** **PASS** (`100%` parity, `42 B` crash tail recovered, `actor` tamper rejected).
- **P0-2 (Windows 10-Process Election, 500 Concurrent Ops & `mode=ro` Fallback):** **PASS** (`1` elected PID, `0` errors, `71.81 MB` idle / `85.09 MB` active RSS, `11.61ms` `mode=ro` fallback).
- **P0-3 (Dual-Path Retrieval & Adversarial FP over `2,004` Errata):** **PASS** (`0` FP leaks, `100%` Tier-0 #1, Post-Error `4.15ms/5.43ms` p50/p95, Pre-Action `1.01ms/1.49ms` p50/p95).
- **P0-4 (Cached Per-Package Semver Invalidator & Zero Global Poisoning):** **PASS** (`0.08ms` cache hit p95 on `2.57 MB` lockfile, `0` global poisoning).
- **P0-5 (Windows Hook Transport Reality Check):** **PASS** (Direct HTTP `1.46ms`, `curl.exe` `18.05ms`, Node `99.06ms`, PowerShell `486.52ms`, fail-open abort `31.2ms`).
- **P0-6 (Hardened Canonical English Gate):** **PASS** (`24/24 = 100%` in `2.4ms`).
- **P0-7 (OWASP `ASI06` & Localhost Security):** **PASS** (`CHECK` guards, `0 B` split-PEM leak, `303` single-use nonce, CSRF/Origin blocking, browser SSE without `Origin` passed `200`).
- **P0-8 (Context-Aware Deduplication & Ephemeral 500-Cap Isolation):** **PASS** (distinct predicates kept separate, `500`-cap preserves `recovered_later=1`, `0` ledger noise).

### 8.2 New Empirical Suite Required Before Phase 1 (`P0-9`)

| Suite | Empirical Tests & Hardened Assertions | Hard Pass Gate |
| :--- | :--- | :--- |
| **P0-9: Isolated ONNX INT8 Embedding (`int8` vs `1-bit BQ`) + Child-Process Adaptive Reranker Gauntlet** | Run real local INT8 ONNX models (`bge-small-en-v1.5` in `worker_threads` with BGE query prefix + `ms-marco-MiniLM-L-6-v2` in a killable child process, `enableCpuMemArena: false`, `intraOpNumThreads <= 4`) on `2,000+` errata + `20` zero-lexical-overlap semantic queries + `10` unrelated negative queries + `15–20` dense sibling decoys in Top-10: (1) head-to-head Recall@3 & MRR for BM25-only vs `1-bit BQ (384-dim)` vs `int8 (384 B/row)` vs Hybrid+Adaptive Reranker; (2) verify **0% context/OS/workspace FP leaks**, pre-RRF filtering prevents starvation against 40 out-of-OS global decoys, Stage 0 guard handles stale/`PARTIAL` seeds cleanly, and relevance floors reject all 10 unrelated negative queries (both escalated & non-escalated); (3) **Concurrent Event-Loop Isolation Test:** hammer daemon with live HTTP/`curl.exe` hooks *during* active Top-10 reranking + async embed batching (prove zero event-loop freeze!); (4) **Cold-Hook Timeout Safety:** prove cold `PostToolUseFailure` hook returns Stage 0+1 in `< 15ms` and warms worker in background; (5) measure real CPU p50/p95 for embed, `Int8Array` scan on `2,000` & `50,000` rows, and Top-10 rerank (`<= 120ms`); (6) prove zero monotonic RSS creep across `200` queries + true Windows OS RSS reclamation when reranker child process exits; (7) verify load-time SHA-256 tamper rejection -> `Noop`, XML-breakout escaping (`</zyren_errata>`), and archived vector cache eviction. | Hybrid(`int8`)+Adaptive Rerank beats BM25-only on zero-overlap queries (`>= 85%` Recall@3) and proves `int8` vs `1-bit BQ` delta; **0%** context FP leaks; **100%** concurrent hooks stay `< 40ms` during active rerank; cold hook `< 15ms`; zero RSS creep & verified OS RAM drop on reranker exit; `100%` SHA-256 tamper & XML escape checks pass. |

---

## 9. Production Delivery Phases (Only After Final Critic + `P0-9` Pass + User Approval)

- **Phase 1 — Pure Hexagonal Core & Storage Engine:** Production SQLite WAL + `events` + `errata_vectors` + `ephemeral_candidates` + FTS5 + watermarked JSONL ledger + deterministic rebuild + error normalizer + canonical English gate + secret scrubber.
- **Phase 2 — Multiphase Adaptive Retrieval, Precondition Gate & Dynamic Invalidators:** Tier-0 override + Pre-Action/Post-Error indexes + `EmbeddingProvider` (INT8 ONNX + 1-Bit BQ bit-cache + async indexing queue) + Tri-State Precondition Gate + `RerankerProvider` (Adaptive Early-Exit Router + idle unload) + `models install` SHA-256 manager.
- **Phase 3 — Single-Writer Named Pipe Daemon & 5-Tool `stdio` MCP Server:** Windows Named Pipe / UDS daemon + deterministic port `47821` loopback HTTP + 5-tool MCP server (`errata_check`, `errata_record`, `errata_verify`, `errata_inspect`, `errata_manage`).
- **Phase 4 — Scoped v1 Harness Adapters (Antigravity `curl.exe` + Claude Code native HTTP):** Passive recovery verification, debounced `PreInvocation` injection, and 1-command installer/uninstaller.
- **Phase 5 — Focused 2-View ŽYREN FRAME Dashboard & End-to-End Verification Gauntlet.**

---

## 10. Verified Authoritative References (Checked to December 2026)

1. **Node.js Official Docs (`node:sqlite`):** Built-in flagless SQLite in Node.js v22.13+/v24 LTS/v26+, WAL & FTS5 — `nodejs.org`.
2. **SQLite Official Archival Commitment:** Support through 2050 & U.S. Library of Congress Recommended Storage Format — `sqlite.org`, `loc.gov`.
3. **Model Context Protocol (MCP) Official Spec (2025–2026):** `stdio` & Streamable HTTP, loopback `127.0.0.1` + `Origin` + token security, flat typed schemas, agent error self-correction — `modelcontextprotocol.io`.
4. **OWASP Top 10 for Agentic Applications (`ASI06:2026`, `ASI08:2026`):** Strict memory layer isolation, provenance tracking, poisoning defenses — `owasp.org`.
5. **Anthropic Official Research (*Contextual Retrieval*):** Hybrid search reduces retrieval failure rate by `49%`; Hybrid + Reranking reduces failure rate by `67%` (`5.7% -> 1.9%`) — `anthropic.com`.
6. ***Adaptive Re-Ranking* (Cinar Genc et al., arXiv June 2026):** `~40%` of queries gain `0%` from heavy rerankers; only `~11%` need them; adaptive routing yields `1.15×–53×` lower median latency — `arxiv.org`.
7. ***BM25 Wins at Scale* (arXiv July 2026), *ReasoningBank* (ICLR 2026), *Agentic Context Engineering* (ICLR 2026), *LongMemEval* & *LoCoMo* (2025–2026):** Hybrid BM25+Dense recall ceilings, reranker precision uplift (`~63% -> 80%+` on LoCoMo), false-positive mitigation — `arxiv.org`, `openreview.net`, `iclr.cc`.
8. **Production Search Benchmarks (`Vespa.ai`, `Elastic`, `Weaviate`, `Qdrant` — 2025–2026):** Multiphase ranking, INT8 ONNX CPU `2.7×–3.4×` speedup at `98%` accuracy, `bge-small-en-v1.5` & `ms-marco-MiniLM-L-6-v2` CPU latency/RAM profiles, ONNX Runtime BFC memory arena mitigation.
9. **Official Hook Specs (2026):** Antigravity `hooks.json` & `mcp_config.json`; Claude Code native `type: "http"` hooks (`code.claude.com` / `docs.anthropic.com`).
