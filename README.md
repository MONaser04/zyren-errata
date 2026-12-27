<div align="center">

<img src="public/brand/zyren-mark-2d.png" alt="ŽYREN Errata Emblem" width="88" />

# ŽYREN Errata

**Sovereign Local-First Contextual Failure & Anti-Pattern Registry for Every AI Agent**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-4F46E5?style=for-the-badge&logo=typescript&logoColor=F8FAFC&labelColor=0B101E)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-22.13%2B_node%3Asqlite-6366F1?style=for-the-badge&logo=nodedotjs&logoColor=F8FAFC&labelColor=0B101E)](https://nodejs.org/)
[![SQLite](https://img.shields.io/badge/SQLite_WAL_%2B_FTS5-2050_Archival-4F46E5?style=for-the-badge&logo=sqlite&logoColor=F8FAFC&labelColor=0B101E)](https://www.sqlite.org/)
[![MCP](https://img.shields.io/badge/MCP-5_Tools_Stdio-6366F1?style=for-the-badge&labelColor=0B101E)](https://modelcontextprotocol.io/)
[![Tests](https://img.shields.io/badge/Vitest-12%2F12_Passing-10B981?style=for-the-badge&logo=vitest&logoColor=F8FAFC&labelColor=0B101E)](tests/)
[![Security](https://img.shields.io/badge/Security-OWASP_ASI06%3A2026-8B5CF6?style=for-the-badge&labelColor=0B101E)](https://genai.owasp.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-11182B?style=for-the-badge&labelColor=0B101E)](LICENSE)

*Stop AI coding agents from repeating the exact same mistakes across fresh sessions, spawned subagents, and different IDEs—without blind prohibitions, cloud lock-in, or context bloat.*

</div>

---

## Live Monitoring Dashboard (ŽYREN FRAME)

Served strictly on `127.0.0.1:47821` with **zero `innerHTML`**, strict `Content-Security-Policy`, self-hosted typography (`Space Grotesk`, `Inter`, `JetBrains Mono`), zero external CDNs, single-use bootstrap nonce auth (`303 -> /` + `HttpOnly; SameSite=Strict` + `X-Zyren-CSRF`), and real-time **SSE** interception telemetry.

<p align="center">
  <img src="docs/assets/dashboard-preview.png" alt="ŽYREN Errata Local Monitoring Dashboard showing active context-conditioned errata, pending promotions, live worker states, cached int8 vectors, and real-time SSE retrieval strip" width="100%" />
</p>

---

## Why ŽYREN Errata?

AI coding agents suffer from **cross-session and cross-subagent amnesia for negative knowledge**. An agent can spend twenty minutes diagnosing a subtle OS, shell, runtime, or dependency pitfall—and the next fresh chat, spawned subagent, or IDE tool walks straight into the exact same dead end.

At the same time, storing mistakes as **blind rules** (*"never do X"*) is actively harmful: an approach that failed under Windows PowerShell 5.1 or package `v4.11` may be the exact right fix under Linux Bash or package `v4.12`.

**ŽYREN Errata** borrows the decades-old engineering discipline of **hardware errata sheets**: every defect is recorded strictly in **canonical English** alongside its exact triggering conditions, exclusions, root cause, verified workaround, and dynamic invalidators—shared instantaneously across every AI agent on your machine.

| Capability | **ŽYREN Errata** | Static `AGENTS.md` / `.cursorrules` | General Memory / Vector Dumps |
| :--- | :--- | :--- | :--- |
| **Negative Knowledge Focus** | Dedicated **Context-Conditioned Errata** (`what_failed`, `root_cause`, `verified_fix`, `predicates`, `exclude`) | Manual flat prose; bloats quickly | Mixes personal/chat history with noisy logs |
| **False-Positive Protection** | Deterministic **Tri-State Precondition Gate** (`MATCH` / `MISMATCH` / `UNKNOWN`) + per-workspace semver invalidators | Blind global bans block valid fixes | Semantic-only similarity leaks unrelated traps |
| **Cross-Agent & Subagent Sync** | Single-writer Named Pipe / UDS daemon + **5-tool `stdio` MCP** + native hooks (**Antigravity**, **OpenCode**, **Claude Code**) | Tool-specific files | Often cloud-bound (`20–200ms+` RTT) |
| **Zero-Overlap Semantic Recall** | Multiphase Hybrid (**Tier-0 Fingerprint + FTS5 BM25 + Isolated `int8` ONNX + Adaptive Child-Process Reranker**) | Keyword/prompt only | Slow on-thread ML or cloud API cost |
| **Security (`OWASP ASI06:2026`)** | DB `CHECK` constraints isolate agents to `workspace` scope; split-PEM scrubbing; load-time SHA-256; XML escaping | Unstructured prompt injection surface | Cross-workspace poisoning risk |
| **Multi-Decade Longevity (`2050+`)** | Built-in `node:sqlite` WAL + full-envelope SHA-256 checksummed **JSONL ledger** (`rebuild` bit-for-bit parity) | Manual git edits | Proprietary vector/cloud schema |

---

## System & Multiphase Retrieval Architecture

ŽYREN Errata is engineered as a **Hexagonal Modular Monolith (`Ports & Adapters`)** with zero hardcoded model lock-in. All semantic embeddings and rerankers sit behind swappable port interfaces and run off the daemon's main event loop so real-time IDE hooks stay sub-millisecond inside the server.

```mermaid
flowchart TB
    subgraph Agents["All Local AI Agents & Subagents"]
        AG["Antigravity<br/>5-Tool MCP + curl.exe -K Hooks"]
        OC["OpenCode<br/>5-Tool MCP + In-Process Plugin"]
        CC["Claude Code / Any MCP Client<br/>5-Tool MCP + Native HTTP Hooks"]
    end

    subgraph Daemon["Single-Writer Resident Daemon (127.0.0.1:47821 + Named Pipe / UDS)"]
        IPC["HTTP/1.1 Router & Auth Gate<br/>Bearer Token · Bootstrap Nonce 303 · CSRF · SSE"]
        Norm["Secret-First Normalizer & Canonical English Gate<br/>Stateful PEM Scrub -> Head+Tail -> SHA-256 Fingerprint"]
        Ret["5-Stage Multiphase Adaptive Retrieval<br/>Tier-0 -> FTS5 BM25 -> int8 Vector -> Tri-State Gate -> Adaptive Rerank"]
        Store["Atomic SQLite WAL Engine (node:sqlite)<br/>errata (CHECK guards) · events (Zero-Delete) · ephemeral_candidates"]
    end

    subgraph Workers["Isolated Off-Thread Local ML (Swappable Ports · BELOW_NORMAL)"]
        Emb["worker_threads Embedder<br/>Clean-Prose INT8 ONNX -> int8 (384 B/row)"]
        Rer["Killable Child-Process Reranker<br/>Top-10 Confidence-Gated · 150ms Soft / 1500ms Watchdog · 10m Idle Exit"]
    end

    subgraph Vault["2050+ Sovereign Storage & UI"]
        Ledger["Watermarked JSONL Ledger<br/>Full-Envelope SHA-256 · Crash-Tail Recovery · Bit-for-Bit Rebuild"]
        UI["ŽYREN FRAME Dashboard<br/>Zero innerHTML · Strict CSP · Self-Hosted Fonts · Live SSE"]
    end

    AG & OC & CC --> IPC
    IPC --> Norm --> Ret
    Ret --> Store
    Ret -.->|"Warm-Only / MCP"| Emb
    Ret -.->|"Ambiguous MCP Only"| Rer
    Store -->|"Idempotent Watermark Export"| Ledger
    IPC --> UI
```

### Five-Stage Retrieval Funnel

1. **Stage 0 — Tier-0 Exact Override (`< 2 ms`):** Post-error deterministic SHA-256 fingerprint (independent of ANSI codes, line numbers, PIDs, paths, or outer stack frames) OR Pre-Action safe non-regex command/glob match. Early-exits only when `status === 'active' && !invalidated && fpr < 0.25 && match === 'EXACT'`; `PARTIAL` and dynamically stale hits are carried forward as pinned seeds.
2. **Stage 1 — Pre-Filtered SQLite FTS5 BM25 (`< 2 ms`):** Joins `errata` with upfront `status`, `scope_level`/`workspace_slug`, and coarse OS/shell filtering (`Top-50`) so out-of-OS global entries never starve valid local matches.
3. **Stage 2 — Isolated `int8` Semantic Search (`~11 ms`):** Embeds clean prose (`title + what_failed + root_cause`) inside a `worker_threads` worker using L2-normalized `int8` scalar vectors (`384 B/row`, `0.32%` max error vs `float32`, automatic `1-bit BQ` coarse pre-filter above `50k` rows). On `mode='hook'`, runs strictly when warm (`<= 60 ms`); cold hooks return Stage 0+1 in `< 8 ms` and warm in the background.
4. **Stage 3 — Tri-State Precondition Gate & Dynamic Invalidators (Before Reranking):** Evaluates `os_family`, `shell`, `runtime`, `packages`, `path_globs`, and `exclude` (`MATCH` / `MISMATCH` / `UNKNOWN`) plus cached per-package semver invalidators (`0.08 ms` p95 cache hit) without mutating global DB rows across workspaces.
5. **Stage 4 — Adaptive Killable Child-Process Reranker:** Skips at `0 ms` on hooks, Tier-0 hits, `< 2` survivors, or lexical+semantic consensus. Escalates only on ambiguous MCP queries (`<= 10` length-sorted candidates) with non-destructive confidence-gated boosting, `150 ms` soft RRF fallback, `1,500 ms` hard watchdog, and 10-minute idle OS RAM reclamation.

---

## Verified Empirical Benchmarks

Before writing production code, every core subsystem was empirically benchmarked on **Windows 11 x64 (`AMD Ryzen 5 4600H` 6C/12T, Node.js `v26.12.1`)** with zero mocked vectors or simulated latencies (see [PHASE0_RESULTS.md](docs/benchmarks/PHASE0_RESULTS.md) and [PHASE0_P9_RESULTS.md](docs/benchmarks/PHASE0_P9_RESULTS.md)).

### Core Engine, Concurrency & Security (`P0-1..P0-8` — 8/8 PASS)

| Subsystem Benchmarked | Measured Result |
| :--- | :--- |
| **Post-Error Retrieval (`2,004` errata, mutated 60-line stack trace vs 25 decoys)** | **`4.15 ms` p50 / `5.43 ms` p95** · **100%** Tier-0 #1 · **0%** false-positive leaks |
| **Pre-Action Retrieval (`2,004` errata, command/glob matching)** | **`1.01 ms` p50 / `1.49 ms` p95** · **0%** false-positive leaks |
| **Windows Multi-Process Concurrency (10 cold-start racers, 500 concurrent ops)** | **1** elected daemon PID · **`0`** `SQLITE_BUSY`/`EADDRINUSE` errors · `11.61 ms` `mode=ro` fallback |
| **Per-Package Semver Invalidator (`2.57 MB` `package-lock.json`)** | **`0.08 ms` p95** cached check · **0** global poisoning across workspaces |
| **Canonical English Gate (24 adversarial cases: Arabic, German, French, Franco-Arab, contractions, backticks)** | **`24/24` (100%)** in `2.4 ms` total |
| **Atomic Ledger & Crash Recovery (`42 B` truncated tail + `actor` tamper test)** | **100%** bit-for-bit rebuild parity · envelope tamper rejected via full-envelope `line_sha256` |

### Local Semantic & Isolation Benchmarks (`P0-9`, Real INT8 ONNX Models)

| Metric (Real `2,000` ONNX-Embedded Software Errata) | Measured Result |
| :--- | :--- |
| **Strict 0%-Lexical-Overlap Recall@3 (`20` queries + `20` dense sibling decoys)** | **BM25:** `10.0%` · **1-bit BQ (384-d):** `25.0%` · **`int8` (384 B/row):** **`70.0%`** (`80.0%` R@5, **`7×` BM25**) |
| **Realistic Low-Overlap Developer Queries (1–2 symptom terms)** | **`100%` Recall@1 / `100%` Recall@3** · **`0/10`** unrelated negative leaks |
| **Daemon Main-Thread Isolation Under Active Top-10 Rerank + Async Embeds** | Server processing **`0.17 ms` p50 / `0.28 ms` p95** · Named Pipe **`1.42 ms` p50** · Direct HTTP **`1.94 ms` p50** |
| **200-Query ONNX Memory Stability (`enableCpuMemArena: false`)** | Q1 `360.54 MB` -> Q200 `357.99 MB` (**`-2.55 MB` net drift**, zero BFC creep) |
| **Idle Reranker Child-Process Exit OS RAM Reclamation** | **`161.01 MB`** immediately reclaimed by Windows OS |
| **`Int8Array` Scoped Vector Scan Latency** | **`1.18 ms` p50** (`2k` rows, `0.73 MB`) · **`30.69 ms` p50** (`50k` rows; `1.71 ms` with 1-bit coarse pre-filter) |

---

## Minimal 5-Tool MCP Surface

Designed to stay well below the documented MCP tool-bloat accuracy cliff:

| MCP Tool | Purpose | Required Args |
| :--- | :--- | :--- |
| `errata_check` | Fast pre-action or post-error lookup returning compact XML (`<= 450` tokens) | `query` / `error_text` / `action` |
| `errata_record` | Store a context-conditioned erratum in **canonical English** (auto-deduplicates & queues vector indexing) | `title`, `what_failed`, `root_cause` |
| `errata_verify` | Feedback loop (`confirmed`, `false_positive`, `fixed_upstream`, `attach_fix`) | `id`, `outcome` |
| `errata_inspect` | Progressive-disclosure deep inspection (full scrubbed trace, predicates, event lineage) | `id` |
| `errata_manage` | Bi-temporal `supersede`, `mark_stale`, reversible `archive`, or `restore` (Zero-Delete) | `id`, `operation` |

---

## Security & OWASP `ASI06:2026` Defense-in-Depth

| Layer | Mechanism | File |
| :--- | :--- | :--- |
| **Cross-Workspace Isolation** | SQLite `CHECK` constraints physically enforce `scope_level = 'workspace' OR trust_tier = 'human_verified'` and `enforcement != 'deny' OR trust_tier = 'human_verified'` | [src/schema.ts](src/schema.ts) |
| **Zero-Delete & Append-Only** | Engine-level `BEFORE DELETE` (`ZERO_DELETE_POLICY`) on `errata`/`events` + `BEFORE UPDATE` (`APPEND_ONLY_EVENTS`) on `events`; volatile hook noise isolated in TTL-pruned `ephemeral_candidates` | [src/schema.ts](src/schema.ts) |
| **Secret & Split-PEM Scrubbing** | Stateful line-by-line PEM redaction + API key/JWT/Bearer/URL-cred/home-path scrubbing runs **before** truncation | [src/normalizer.ts](src/normalizer.ts) |
| **Load-Time Model Integrity** | Pinned SHA-256 verification of ONNX model + tokenizer files on **every cold load**; tamper circuit-breaks cleanly to `Noop` | [src/ml/manifest.ts](src/ml/manifest.ts) |
| **XML Breakout Escaping** | Escapes `&`, `<`, `>`, `"`, `'` across every XML card field inside `<zyren_errata trust="advisory_evidence">` | [src/retrieval.ts](src/retrieval.ts) |
| **Localhost Dashboard Auth** | Named-Pipe-minted 60s single-use nonce -> `303 See Other -> /` + `HttpOnly; SameSite=Strict` cookie + `X-Zyren-CSRF` + `Origin` + `Sec-Fetch-Site: same-origin` (browser-safe `EventSource` SSE) | [src/daemon.ts](src/daemon.ts) |

---

## Quick Start

### Prerequisites
- **Node.js `>= 22.13`** (uses built-in flagless `node:sqlite` — zero `node-gyp` native build required)

### 1. Clone, Build & Verify
```bash
git clone https://github.com/MONaser04/zyren-errata.git
cd zyren-errata
npm install
npm run build
npm test
```

### 2. Install Local Quantized ONNX Models (Optional, Recommended)
Downloads and SHA-256 verifies the default local INT8 ONNX embedding and reranking models into `%LOCALAPPDATA%\zyren-errata\models` (Windows) or `~/.zyren-errata/models` (Linux/macOS). If skipped, ŽYREN Errata degrades cleanly to Tier-0 Fingerprint + FTS5 BM25 mode.
```bash
node dist/cli.js models install
```

### 3. Wire Into Your AI Coding Agents
```bash
# Antigravity (registers 5-tool MCP + fast fail-open curl -K hooks)
node dist/cli.js install-antigravity

# OpenCode (registers 5-tool MCP + native in-process plugin)
node dist/cli.js install-opencode
```

### 4. Inspect Telemetry or Open the Dashboard
```bash
node dist/cli.js status
node dist/cli.js ui
```

### Additional CLI Commands
```bash
node dist/cli.js promote <erratum-id> global      # Human-verified scope promotion
node dist/cli.js rebuild                          # Bit-for-bit SQLite rebuild from JSONL ledger
node dist/cli.js shutdown                         # Gracefully stop background daemon
```

---

## Project Layout

```text
zyren-errata/
├── src/
│   ├── config.ts               # Unified data root, port 47821, Named Pipe / UDS paths
│   ├── ports.ts                # Hexagonal domain & provider port interfaces
│   ├── schema.ts               # Hardened SQLite DDL, CHECK invariants, FTS5 & Zero-Delete triggers
│   ├── store.ts                # Single-writer transactional store, watermarked JSONL ledger & rebuild
│   ├── normalizer.ts           # Secret-first ordered error normalizer & deterministic fingerprinting
│   ├── english_gate.ts         # <0.5ms deterministic Canonical English Gate
│   ├── preconditions.ts        # Tri-State Precondition Gate & cached per-package semver invalidators
│   ├── retrieval.ts            # 5-stage Multiphase Adaptive Retrieval Engine & XML formatter
│   ├── daemon.ts               # Single-writer Named Pipe + 127.0.0.1 daemon, auth, hooks & SSE
│   ├── client.ts               # IPC client, atomic spawn lockfile & read-only WAL fallback
│   ├── mcp.ts                  # Zero-dep 5-tool stdio JSON-RPC 2.0 MCP server (eager daemon boot)
│   ├── cli.ts                  # CLI, model installer & Antigravity/OpenCode harness installers
│   ├── ml/                     # SHA-256 manifest, int8 quantization, worker_threads embedder, child reranker
│   └── hooks/opencode_plugin.js# Native OpenCode anti-forgetting guardrail plugin
├── public/                     # Self-hosted ŽYREN FRAME 2-view dashboard (zero innerHTML, strict CSP)
├── tests/                      # 5-phase automated Vitest suite (12/12 passing, including live ONNX E2E)
└── docs/
    ├── architecture/           # CORE_IDEA.md & PLAN.md (hardened v3.1 specification)
    ├── benchmarks/             # Empirical Phase 0 & P0-9 local ONNX benchmark reports
    ├── reviews/                # 3-round independent architecture & readiness critic reviews
    └── assets/                 # Dashboard visual preview assets
```

---

<div align="center">
  <sub>Built with calm, problem-driven craft under <a href="https://zyrenframe.com">ŽYREN FRAME</a> by <a href="https://github.com/MONaser04">Mohamed Abouzaid</a> · MIT License</sub>
</div>
