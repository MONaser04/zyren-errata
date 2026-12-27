# ŽYREN Errata — Phase 0 Empirical Verification Results

> **Executed:** 2026-12-27T00:56:06.799Z  
> **Platform:** Windows (win32 x64) · Node.js v26.12.1  
> **Overall Verdict:** **ALL 8/8 SUITES PASSED**

---

## Suite Scorecard

| Suite | Description | Status | Duration | Key Empirical Metrics |
| :--- | :--- | :---: | :---: | :--- |
| **P0-1** | Atomic SQLite events, Zero-Delete, Tamper Detection, Crash Recovery & Rebuild Parity | **PASS** | 580.6 ms | `eventsReplayed=6`, `truncatedGarbageBytesRecovered=42`, `ftsTriggerSkippedOnConfirmUpdate=true`, `tamperedEnvelopeRejected=true`, `rebuildParity=100%` |
| **P0-2** | Windows 10-Process Cold-Start Election, 500 Concurrent Ops & mode=ro Fallback | **PASS** | 4805.6 ms | `electedDaemonCount=1`, `totalConcurrentOps=500`, `errors=0`, `spawnParentExitMs=364`, `idleDaemonRssMb=71.81`, `activeDaemonRssMb=85.09`, `roFallbackCheckMs=11.61`, `roRecordRefused=true` |
| **P0-3** | Dual-Path Retrieval & Adversarial False-Positive Benchmark (2,000 Errata) | **PASS** | 741 ms | `corpusSize=2004`, `falsePositiveLeaks=0`, `tier0MutatedTraceRank1=true`, `coldPostMs=5.748`, `warmPostP50Ms=4.15`, `warmPostP95Ms=5.43`, `warmPreP50Ms=1.01`, `warmPreP95Ms=1.49`, `processRssMb=77.46` |
| **P0-4** | Cached Per-Package Semver Invalidator & Zero Global Poisoning | **PASS** | 451.8 ms | `lockfileSizeMb=2.57`, `coldLockParseMs=29.71`, `cacheHitP95Ms=0.08`, `sameLengthVersionBumpDetected=true`, `unrelatedBumpZeroFalseStale=true`, `globalPoisoningPrevented=true` |
| **P0-5** | Windows Hook Transport Latency Reality Check (20 Runs Each + Fail-Open) | **PASS** | 5438.2 ms | `directHttp_coldMs=5.02`, `directHttp_warmP50Ms=1.46`, `directHttp_warmP95Ms=2.18`, `curlShim_coldMs=25.83`, `curlShim_warmP50Ms=18.05`, `curlShim_warmP95Ms=19.55`, `nodeShim_coldMs=103.37`, `nodeShim_warmP50Ms=99.06`, `nodeShim_warmP95Ms=111.66`, `powershell_p50Ms=486.52`, `failOpenNodeMs=97`, `failOpenCurlMs=31.2`, `failOpenCurlExitCode=7` |
| **P0-6** | Hardened Canonical English Gate (24+ Adversarial Cases) | **PASS** | 2.4 ms | `totalCases=24`, `passed=24`, `accuracy=100%` |
| **P0-7** | OWASP ASI06 SQLite CHECKs, Split PEM Scrub, Nonce 303, CSRF & Browser SSE | **PASS** | 816.3 ms | `sqliteCheckGuardsVerified=true`, `splitPemZeroBytesLeaked=true`, `bootstrap303SingleUse=true`, `csrfAndOriginBlockingVerified=true`, `browserEventSourceNoOriginPassed=true` |
| **P0-8** | Context-Aware Deduplication, Ephemeral 500-Cap Pruning & Passive Recovery | **PASS** | 592.3 ms | `distinctPredicatesKeptSeparate=true`, `samePredicatesUpsertedConfirmCount=2`, `ephemeralCappedAt=500`, `recoveredCandidatesPreserved=5`, `permanentEventsAddedByCandidates=0` |

## Cleanup

Temporary Phase-0 scratch databases and pipes under `phase0-verification/.phase0-tmp` are ephemeral and safe to delete after review.
