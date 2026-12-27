# ŽYREN Errata — Final Architecture Critic Review (Round 3 / `PLAN.md` v3.0)

> **Reviewer Role:** Final Architecture Critic (`egm-design`)  
> **Audited Artifacts:** `CORE_IDEA.md`, `PLAN.md` (v3.0), `PHASE0_RESULTS.md`  
> **Verdict:** **CONDITIONAL GO (Apply 3 Surgical Patches + Minor Refinements Before Running `P0-9` / Phase 1)**

---

## Critical Issues Found in v3.0 (Must Fix Before `P0-9` / Phase 1)

1. **Synchronous Main-Thread ONNX Inference Starves Daemon & Breaks Hook SLAs:** `onnxruntime-node` `session.run()` runs C++ synchronously on the calling thread, blocking Node's event loop, breaking `curl.exe --max-time 0.15` hooks, and preventing JS timers from enforcing the `<= 120ms` reranker timeout. Also, in-process `session.release()` does not guarantee Windows CRT RSS reclamation, and WordPiece tokenization + `vcruntime140.dll` load failure fallback were unspecified.
   - **Fix:** Isolate ONNX tokenization/embedding into a dedicated `worker_threads` worker and run the idle-unloading reranker in a killable child process (guaranteeing true wall-clock preemption and 100% Windows OS RSS reclamation on idle exit). Specify the tokenizer package and wrap native ONNX loading in dynamic `import()` -> `Noop` fallback.
2. **`384-dim` 1-Bit Binary Quantization Without Rescoring Degrades Recall on `bge-small-en-v1.5`:** Raw 1-bit BQ on `384-dim` loses `5–10%+` first-pass recall when stored without higher-precision rescoring vectors, and `bge-small-en-v1.5`'s asymmetric query-only prefix (`"Represent this sentence for searching relevant passages: "`) was omitted.
   - **Fix:** Store L2-normalized **`int8` scalar-quantized vectors** (`vec_int8 BLOB`, `384 B/row` -> `3.8 MB` for 10k rows, `38.4 MB` for 100k rows, `~99%+` float32 recall, `< 3ms` scan via `Int8Array` dot-products), reserving 1-bit BQ only as an optional coarse pre-filter *backed by `vec_int8` rescoring* beyond `50k` rows. Add `query_prefix` to `EmbeddingProvider`.
3. **Cold `PostToolUseFailure` Hook Blowup & Pre-Gate `Top-30 RRF` Candidate Starvation:** Lazy-loading ONNX (`150–600ms`) during a `PostToolUseFailure` hook blows the `150ms` `curl.exe` timeout; running `Top-30 RRF` before scope/OS filtering allows out-of-OS global rows to evict valid workspace matches.
   - **Fix:** In `mode='hook'`, invoke Stage 2 only when the embedding worker is **already warm** (`<= 60ms` internal cap); if cold, return Stage 0+1 (`< 5ms`) and warm asynchronously. Push `status`, `scope_level`/`workspace_slug`, and coarse known `os_family`/`shell` filters *before* RRF (`Top-50` per branch -> Stage 3 Gate).
4. **Stage 0 Early-Exit Bugs on `stale` / Dynamically Invalidated & `PARTIAL` Fingerprint Matches:** Early-exiting on a dynamically stale or high-FP fingerprint suppresses newer active errata, while `PARTIAL` fingerprint matches weren't guaranteed to be carried forward.
   - **Fix:** Require `status === 'active' && !invalidated && fpr < 0.25 && match === 'EXACT'` for Stage 0 early-exit; always carry `PARTIAL` or stale Stage 0 hits forward as pinned seeds into Stage 3/4.
5. **Undefined Score-Space Thresholds, Uncalibrated Reranker Logit Floor & `P0-9` Blind Spots:** `ms-marco-MiniLM-L-6-v2` outputs unbounded raw logits (`~ -12..+12`); Early-Exit Rule #4 didn't specify score space; non-escalated queries lacked a relevance floor; `P0-9` missed 4 key stress tests.
   - **Fix:** Define explicit relevance floors for both non-escalated (min BM25 OR cosine) and escalated (calibrated logit/sigmoid) paths, define Early-Exit Rule #4 on normalized BM25 ratio (`s1/s2 >= 1.5`) AND cosine margin (`c1 - c2 >= 0.08`), and add 4 stress tests to `P0-9`: concurrent hook latency under active rerank/embed, `int8` vs `1-bit BQ` recall head-to-head, cold-hook timeout compliance, and 15–20 dense sibling decoys in Top-10.

---

## Important Refinements

1. **Disable ONNX in `mode=ro` Fallback & Cap Async Queue:** Keep `mode=ro` strictly Stage 0 + Stage 1 BM25 + Stage 3 Gate (`~11.6ms`); define startup `embed_pending` catch-up via `LEFT JOIN errata_vectors` drift query, cap in-memory queue (`1,000` coalesced IDs), and circuit-break corrupted models to `Noop`.
2. **Load-Time SHA-256 & XML Breakout Escaping:** Verify pinned SHA-256 of `model.onnx` + `tokenizer.json` + `tokenizer_config.json` on every cold load (`< 25ms`), escape XML special chars / `</zyren_errata>` in outputs, cap per-field embedded/reranked text lengths, and apply `false_positive_rate < 0.25` demotion across all stages.
3. **Evict `archived`/`superseded` Rows from In-Memory Vector Cache** immediately on `errata_manage`, and index only `status IN ('active', 'stale')` in `rebuild-vectors`.
4. **Expose Worker Telemetry on `/api/health`:** Add `embedderState`, `rerankerState`, `workerRssMb`, and `embedQueueDepth` for Dashboard View 2 and `P0-9` assertions.

---

## Top 3 Surgical Patches Before `P0-9` / Phase 1

1. **Worker/Process Isolation for ONNX + Warm-Only Hook Policy** (dedicated `worker_threads` embedder + killable child-process reranker + no ONNX in `mode=ro` + warm-only `<= 60ms` hook fallback).
2. **Switch `384-dim` Vectors from Pure 1-Bit BQ to `int8` Scalar Quantization (`384 B/row`) + BGE Query Prefix + Pre-RRF Scope/OS Filtering (`Top-50` per branch).**
3. **Guard Stage 0 Early-Exit, Calibrate Relevance Floors, Add Load-Time SHA-256 + XML Escaping, & Expand `P0-9` Stress Tests.**
