# ŽYREN Errata — Round-2 Readiness Critic Review

> **Reviewer Role:** Round-2 Implementation Readiness Critic (`egm-implementation-readiness`)  
> **Audited Artifacts:** `CORE_IDEA.md`, `PLAN.md` (v2.0), `CRITIC_REVIEW.md`  
> **Verdict:** **GO for Phase 0 ONLY AFTER patching 13 remaining flaws into `PLAN.md` (v2.1) and closing Phase 0 blind-spot assertions.**

---

## Remaining Flaws Found in v2.0 (All Resolved in `PLAN.md` v2.1)

1. **Claude Code Static HTTP Hook URL vs. Ephemeral Port & Auth:** Pin deterministic loopback port `47821` (overridable via config/env) and specify `Authorization: Bearer $ZYREN_ERRATA_TOKEN` (`allowedEnvVars`).
2. **Browser `EventSource` SSE Blocked by Mandatory `Origin` + Nonce Redirect/Minting Gaps:** Require `Origin` + `Sec-Fetch-Site: same-origin` + `X-Zyren-CSRF` + cookie on mutating requests; on `GET` SSE require cookie + `Sec-Fetch-Site: same-origin` (rejecting `Origin` only if present and mismatched). Mint 60s single-use nonce via daemon Named Pipe `POST /internal/auth/bootstrap-nonce`; `GET /auth/bootstrap?nonce=...` sets `HttpOnly; SameSite=Strict; Path=/` cookie and returns `303 See Other -> /` with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`; deliver CSRF token via authenticated `GET /api/session`.
3. **Global/Ecosystem Erratum Poisoning via Per-Workspace Invalidator Mutation:** Never mutate `status='stale'` on `global`/`ecosystem` rows from a workspace package check; evaluate `package_version` invalidators dynamically per query context.
4. **SQLite Schema Missing OWASP `ASI06` `CHECK` Constraints, `proposed_scope`, `events_no_update`, & `last_matched_at` Parity:** Add `proposed_scope`, add `CHECK` constraints (`scope_level='workspace' OR trust_tier='human_verified'`, `enforcement!='deny' OR trust_tier='human_verified'`), add `BEFORE UPDATE` guard on `events`, move `last_matched_at` to non-ledgered `errata_runtime_stats`, remove orphaned `refute_count`.
5. **`line_sha256` Tamper Scope & Partial-Line Glue Bug:** Hash full canonical envelope + key-sorted payload `[seq, event_id, schema_version, ts, actor, op, erratum_id, payload_json]`. On startup before resuming export, truncate active JSONL back to the last valid `\n`-terminated checksum-verified line and advance `last_exported_seq`.
6. **Inverted Tri-State Truth Table for `exclude` & Duplicate `path_globs`:** Remove `path_globs` from `predicates_json` (keep `path_globs_json`). Specify exact AND/OR tri-state semantics for positive predicates vs `exclude` predicates (`MATCH -> DROP`, `UNKNOWN -> PARTIAL`, `MISMATCH -> satisfied`).
7. **Windows Named Pipe Election, Wire Protocol, & Unified Data Root:** Use HTTP/1.1 over Named Pipe/UDS sharing one authenticated handler; treat `EADDRINUSE` on pipe bind as atomic election loss -> client mode; unify Windows data root to `%LOCALAPPDATA%\zyren-errata` (overridable via `ZYREN_ERRATA_HOME`).
8. **PEM Key Leakage Across Truncation Boundary & Deterministic Core Extraction:** Run secret scrubbing (including line-stateful unclosed PEM redaction) *before* Head+Tail window extraction; define deterministic `error_class`, `error_code`, and stack-independent `normalized_core` extraction.
9. **Deduplication Merging Distinct Precondition Contexts:** Require canonicalized `predicates_json` equality before upserting in place.
10. **Canonical English Gate Apostrophe Bypass & Tech Identifier False Rejections:** Strip single-quoted literals only on strict non-alphanumeric boundaries (`<= 64` chars), support short `< 6`-word non-English detection (`>= 2` unambiguous stopwords), and allowlist standard tech identifiers (`uint8array`, `utf8mb4`, `k8s`, `e2e`, `h264`, `p95`, `win32api`, etc.).
11. **Pre-Action Matcher & ReDoS Safety:** Use safe non-regex tokenized command prefix/subsequence/operator matching + linear-time glob matching cached in daemon memory.
12. **Antigravity & Claude Code Hook Contracts:** Add explicit payload/stdout/exit-code contract table.
13. **`ephemeral_candidates` Eviction Order & Index:** Add `idx_cand_prune(expires_at, recovered_later, last_seen_at)` and deterministic eviction (`expires_at < now`, then `recovered_later ASC, last_seen_at ASC` to cap at `500`).
