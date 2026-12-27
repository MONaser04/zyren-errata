# ŽYREN Errata — Independent Critic Review

> **Reviewer Role:** Independent Plan Critic (`egm-design`)  
> **Audited Artifacts:** `CORE_IDEA.md`, `PLAN.md`  
> **Verdict:** **Needs Revision (Do Not Start Implementation Yet)**

---

## Critical Flaws (Must Fix Before Implementation)

1. **Dual-Write Split-Brain Between SQLite and JSONL Ledger (`PLAN.md` §4.1, §7)**
   - Writing every mutation separately to `errata.db` and `ledger/YYYY/YYYY-MM.jsonl` lacks cross-system atomicity; a crash between `COMMIT` and `fsync` silently diverges the DB from the ledger.
   - Allowing `zyren-errata-mcp` to fall back to direct SQLite read/write when the daemon is stopped breaks the single-writer invariant and risks corrupted JSONL appends and Windows `SQLITE_BUSY`/`EBUSY` lock contention across parallel subagents.
   - **Fix:** Make SQLite the sole atomic source of truth via an internal append-only `events` table written inside the same transaction as materialized rows. Treat `ledger/*.jsonl` strictly as an idempotent, watermark-tracked export (`last_exported_event_id`) with per-line checksums and truncated-tail tolerance on rebuild.

2. **Cross-Workspace Prompt Injection Escalation (OWASP `ASI06`) (`PLAN.md` §2.1, §6)**
   - Wrapping retrieved entries in `<zyren_errata trust="advisory_evidence">` does not stop indirect prompt injection. An agent debugging an untrusted cloned repository or malicious package can ingest poisoned `stderr` and record a `global` or `ecosystem` erratum with malicious commands inside `verified_fix`, which then fires in a privileged private workspace.
   - **Fix:** Hard-enforce workspace isolation: agents may only create `workspace`-scoped errata (or `candidate` proposals for `global`/`ecosystem`). Promotion to `global`/`ecosystem`—and any `decision: "deny"` rule—must require explicit human approval (`human_verified`). Never populate `verified_fix` from raw error output.

3. **Zero-Delete Guard Contradicts Auto-Expiring Candidate Buffer (`PLAN.md` §2.2)**
   - SQLite `BEFORE DELETE` triggers block all deletions, yet §2.2 describes a bounded, auto-expiring `candidate` buffer for noisy transient errors. Keeping unverified hook noise in the Zero-Delete vault + JSONL ledger creates an infinite graveyard of archived typos and timeouts.
   - **Fix:** Separate volatile capture from the permanent vault. Store auto-captured candidates in an ephemeral in-memory ring buffer or a dedicated un-ledgered `ephemeral_candidates` table (TTL-pruned, exempt from Zero-Delete). Only promoted/verified records enter the Zero-Delete `errata` table and JSONL ledger.

4. **Precondition Gate Is Unimplementable as Specified (Free Text vs. Deterministic Match) (`PLAN.md` §2.1, §3.2)**
   - `applies_when` and `does_not_apply_when` lack a formal predicate grammar or fixed vocabulary, yet Stage 3 assumes deterministic hard-dropping and `CONTEXT_MATCH: EXACT` vs. `PARTIAL` delta tagging—while `env?` is optional on `errata_check`.
   - **Fix:** Split conditions into (a) machine-evaluable structured predicates over a small fixed vocabulary (`os_family`, `shell`, `runtime_versions`, `package_ranges`, `path_globs`) auto-detected by the server/hook with explicit tri-state evaluation (`MATCH` / `MISMATCH` / `UNKNOWN`), and (b) human/LLM-readable `context_notes` prose.

5. **Whole-Lockfile Hashing Breaks `< 15ms` Latency and Accuracy (`PLAN.md` §2.1, §3.2)**
   - Hashing a 5–15 MB `package-lock.json` on Windows NTFS during queries breaks the `15ms` latency budget and triggers massive false staleness whenever any unrelated package changes.
   - **Fix:** Never invalidate on whole-lockfile hashes. Bind invalidators to specific `(package_name, semver_range)` pairs extracted from lockfile/manifest (cached in memory by `(path, mtime, size)`) or specific `affected_paths` file hashes checked lazily with mtime guards.

6. **Unweighted RRF Math Demotes Exact Fingerprint Matches (`PLAN.md` §3.2)**
   - Putting Stage 0 exact SHA-256 fingerprint matches into unweighted RRF (`k=60`) allows two noisy fuzzy #2 hits (`1/62 + 1/62 = 0.0322`) to outrank an exact #1 fingerprint match (`1/61 = 0.0164`).
   - **Fix:** Pin Stage 0 exact fingerprint matches (post-precondition gate) as a Tier-0 override above RRF.

7. **Pre-Action vs. Post-Error Retrieval Asymmetry (`PLAN.md` §3.2, §4.3)**
   - At `PreToolUse` time, there is no `error_text` yet—Stage 0 fingerprinting cannot run, and FTS5 over error messages will not match a planned shell command or file edit.
   - Terminal `stderr` contains ANSI escape codes and wrapper frames (`npm ERR!`), and truncating `raw_excerpt` to `<= 600` chars before normalization drops root causes at the bottom of stack traces.
   - **Fix:** Split retrieval explicitly into a **Pre-Action Index** (command prefixes/tokens, `affected_paths` globs, tools/packages) and a **Post-Error Index** (ANSI-stripped, head+tail normalized signature hashed *before* truncation).

8. **Windows Subprocess Overhead & Daemon Lifecycle Contradictions (`PLAN.md` §4.1, §4.3)**
   - Spawning a Node.js command hook shim on Windows incurs `100–250ms` cold-start plus Defender AV overhead per tool call (affecting Antigravity, Cursor, Codex CLI, Gemini CLI).
   - Lazy daemon auto-start under parallel subagents races on port `47821` (`EADDRINUSE`), and detached child processes on Windows hang hooks if stdio handles are inherited.
   - **Fix:** Serialize daemon startup via an OS lockfile or Windows Named Pipe (`\\.\pipe\zyren-errata`), never allow dual-writer fallback during startup, restrict command hooks strictly to shell/write/failed tools (never read-only tools), and use `curl.exe` / tiny native shim (`< 15ms`) or native HTTP / in-process plugins where available.

9. **Localhost Security Holes on Windows (`chmod`, Dashboard Auth/CSRF) (`PLAN.md` §4.1, §6, §8)**
   - `fs.chmod(0o600)` is a no-op on Windows NTFS.
   - Serving mutating dashboard endpoints (`Approve`, `Edit`, `Archive`) on `http://127.0.0.1:47821` without an explicit browser auth flow risks token leakage or localhost CSRF from malicious web pages.
   - **Fix:** Protect local credentials using Windows user-profile ACLs or Named Pipe DACLs, and authenticate the dashboard via a one-time bootstrap nonce (`zyren-errata ui`) exchanged for an `HttpOnly; SameSite=Strict` cookie + custom `X-Zyren-CSRF` header + strict `Origin`/`Sec-Fetch-Site` validation.

10. **Canonical English Unicode Gate Has Blind Spots & False Positives (`PLAN.md` §5)**
    - Checking only non-Latin Unicode scripts (`> 5%`) misses German, French, Spanish, and Franco-Arab (all Latin script) while falsely rejecting valid English errata that cite a short non-Latin path or encoding test string (e.g., `"cp1252 fails on Arabic path"`).
    - **Fix:** Strip backticked/quoted code literals before running script checks, add a lightweight English lexical/stopword sanity check for non-English Latin prose, and avoid hard-rejecting legitimate edge cases inside code examples.

11. **LLM Compliance & Feedback Loop Starvation (`PLAN.md` §4.2)**
    - `errata_record` requires too many parameters (11 fields), causing agents to skip calling it or inject low-effort filler (`applies_when: ["always"]`). Agents also rarely call `errata_verify` voluntarily, starving utility scoring and candidate promotion.
    - **Fix:** Reduce `errata_record` to 4 minimal required fields (`title`, `what_failed`, `root_cause`, optional `verified_fix` + `conditions`), auto-infer `os`, `shell`, `workspace`, `toolchain`, `fingerprint`, and `scope_level` server-side, and add passive confirmation detection in `PostToolUse` when a previously failing command later succeeds in the same session.

---

## High-Value Simplifications / YAGNI Cuts

1. **Cut Tier-B Semantic Engine (1-Bit BQ, SWAR Popcount, Model2Vec, ONNX) from v1:** For a local vault of `50–2,000` errata, Fingerprint + FTS5 BM25 + structured filters covers ~90%+ of real technical lookups at `< 3ms` with zero ML weight. Keep only a 3-method `SemanticIndex` interface stub (`NoopSemanticIndex` default).
2. **Cut 4 of 6 Harness Hook Adapters from Initial Delivery:** Ship universal `stdio` MCP (works across all 6 immediately) plus hook adapters only for the 1–2 primary daily harnesses (Antigravity + Claude Code). Add others only on demand.
3. **Eliminate Dual-Mode Storage Access (Daemon vs. Direct Write Fallback):** Pick one clean concurrency model—either direct SQLite WAL inside long-lived `stdio` MCP (simplest v1) OR single resident daemon owning all writes (with optional fail-open read-only fallback at most, never dual-writer).
4. **Trim the Dashboard from 5 Full Views to 2 Core Views for v1:** Ship only (1) Errata Vault & Candidate Curation and (2) Live Activity & Latency Strip. Defer elaborate analytics until real usage data accumulates.
5. **Broaden Node.js Compatibility:** Target **Node.js `>= 22.13` / `24 LTS` / `26+`** (where `node:sqlite` is built-in without flags) instead of requiring `v26+`.

---

## Missing Concrete Specs Needed Before Building

1. **Formal Precondition Predicate Schema & Tri-State Evaluation Rules** (`MATCH` / `MISMATCH` / `UNKNOWN` + exact `EXACT` / `PARTIAL` / `DROP` thresholds).
2. **Deduplication & Upsert Specification** (preventing duplicate errata for the same `fingerprint_hash` + `scope_level` + `workspace_slug` from flooding Top-3 results).
3. **Error Normalization & Extraction Pipeline Spec** (ordered pipeline: ANSI strip -> head+tail extraction -> wrapper strip -> volatile token & secret scrubbing -> SHA-256 hash).
4. **SQLite Schema, Internal Event Log & Ledger Replay Spec** (complete DDL for `errata`, `events`, `ephemeral_candidates`, FTS5 triggers, Zero-Delete triggers, checksummed JSONL lines, and schema upcasters).
5. **Windows Daemon Lifecycle & IPC Spec** (single-instance Named Pipe/lockfile with stale-PID recovery, `windowsHide` + detached spawn without handle inheritance, port discovery, and NTFS ACL hardening).
6. **Verified Per-Harness Hook Contract Verification** (exact payload schemas, exit codes, and Windows latency checks for Antigravity and Claude Code).
7. **Token & Latency Budgets Under Failure** (hard `<= 150ms` client timeout, fail-open, read-only tool bypass allowlist/denylist, and per-session debounce to prevent retry-loop spam).

---

## Top 3 Highest-Leverage Improvements Before Coding

1. **Fix Consistency & Isolation:** Single-writer SQLite transactional `events` table with watermarked JSONL export (zero split-brain), ephemeral non-ledgered `ephemeral_candidates` buffer outside Zero-Delete, and strict `workspace`-only agent writes with human approval required for `global`/`ecosystem` promotion.
2. **Formalize Precondition Gate & Dual-Path Retrieval:** Fixed machine-evaluable predicate schema with `UNKNOWN` handling, cached per-package semver invalidators (no whole-lockfile hashing), Tier-0 pinned exact fingerprints above RRF, and separate Pre-Action vs. Post-Error indexes.
3. **Cut v1 Scope & Reduce Agent Friction:** Defer Tier-B ML semantics and 4 secondary hook adapters, shrink `errata_record` to 4 minimal required fields with server-side env inference, and harden Windows IPC/daemon locking before writing code.
