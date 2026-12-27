import http from "node:http";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaths } from "./config.js";
import { InvalidatorCache } from "./preconditions.js";
import {
  captureEphemeralCandidate,
  dismissEphemeralCandidate,
  exportLedgerEvents,
  inspectErratum,
  listEphemeralCandidates,
  listErrata,
  manageErratum,
  markPassiveRecovery,
  openErrataDb,
  promoteErratum,
  recordErratum,
  recordRuntimeMatchStats,
  verifyErratum,
} from "./store.js";
import { MlManager } from "./ml/ml_manager.js";
import { runMultiphaseRetrieval } from "./retrieval.js";
import { detectLocalEnv, normalizeWorkspaceSlug, safeTokenEqual } from "./utils.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = existsSync(join(__dirname, "..", "public"))
  ? join(__dirname, "..", "public")
  : join(__dirname, "public");

const CSP_HEADER =
  "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > 2_000_000) {
        req.destroy(new Error("BODY_TOO_LARGE"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function writeRuntimeAtomic(filePath: string, obj: unknown): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  for (let i = 0; i < 6; i++) {
    try {
      renameSync(tmp, filePath);
      return;
    } catch (e: any) {
      if (e?.code !== "EPERM" && e?.code !== "EBUSY") throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  try { unlinkSync(tmp); } catch {}
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

interface SessionHookState {
  injectedIds: Set<string>;
  turnCount: number;
  lastAnchorTurn: number;
  pendingFailureNotice: string | null;
  pendingRecoveryNudge: string | null;
  failedCommands: Map<string, number>;
  updatedAt: number;
}

export interface DaemonHandle {
  pipePath: string;
  httpPort: number;
  token: string;
  dataDir: string;
  close: () => Promise<void>;
}

export async function startDaemon(opts?: {
  dataDir?: string;
  httpPort?: number;
  pipePath?: string;
  disableMl?: boolean;
  idleUnloadMs?: number;
  exitOnElectionLoss?: boolean;
}): Promise<DaemonHandle> {
  const paths = resolvePaths(opts?.dataDir);
  const httpPort = opts?.httpPort ?? paths.httpPort;
  const pipePath = opts?.pipePath ?? paths.pipePath;
  const disableMl = opts?.disableMl ?? process.env.ZYREN_ERRATA_DISABLE_ML === "1";

  mkdirSync(paths.dataDir, { recursive: true });
  let apiToken: string;
  if (existsSync(paths.tokenFile)) {
    apiToken = readFileSync(paths.tokenFile, "utf8").trim();
  } else {
    apiToken = randomBytes(32).toString("hex");
    writeFileSync(paths.tokenFile, apiToken, { encoding: "utf8", mode: 0o600 });
  }

  const db = openErrataDb(paths.dbPath);
  const invCache = new InvalidatorCache();
  const ml = new MlManager(db, paths.modelsDir, {
    disableMl,
    idleUnloadMs: opts?.idleUnloadMs,
  });

  // In-memory state
  const nonces = new Map<string, number>();
  const sessions = new Map<string, { csrfToken: string; expiresAtMs: number }>();
  const sseClients = new Set<http.ServerResponse>();
  const recentActivity: Array<Record<string, unknown>> = [];
  const hookSessions = new Map<string, SessionHookState>();

  function getHookSession(convId: string): SessionHookState {
    const key = convId || "default";
    let st = hookSessions.get(key);
    if (!st) {
      if (hookSessions.size > 200) {
        const oldest = [...hookSessions.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0];
        if (oldest) hookSessions.delete(oldest[0]);
      }
      st = {
        injectedIds: new Set<string>(),
        turnCount: 0,
        lastAnchorTurn: -99,
        pendingFailureNotice: null,
        pendingRecoveryNudge: null,
        failedCommands: new Map<string, number>(),
        updatedAt: Date.now(),
      };
      hookSessions.set(key, st);
    }
    st.updatedAt = Date.now();
    return st;
  }

  function emitActivity(event: Record<string, unknown>): void {
    const entry = { ts: new Date().toISOString(), ...event };
    recentActivity.unshift(entry);
    if (recentActivity.length > 80) recentActivity.length = 80;
    const wire = `event: activity\ndata: ${JSON.stringify(entry)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(wire);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function checkSessionCookie(req: http.IncomingMessage) {
    const sid = parseCookies(req.headers.cookie).zyren_session;
    const sess = sid ? sessions.get(sid) : undefined;
    if (!sess || Date.now() > sess.expiresAtMs) {
      if (sid) sessions.delete(sid);
      return null;
    }
    return sess;
  }

  function verifyDashboardMutation(req: http.IncomingMessage) {
    const sess = checkSessionCookie(req);
    if (!sess) return { ok: false, status: 401, error: "no_session" };
    if (req.headers["sec-fetch-site"] !== "same-origin") return { ok: false, status: 403, error: "bad_sec_fetch_site" };
    if (req.headers.origin !== `http://127.0.0.1:${httpPort}`) return { ok: false, status: 403, error: "bad_origin" };
    if (!safeTokenEqual(String(req.headers["x-zyren-csrf"] || ""), sess.csrfToken)) {
      return { ok: false, status: 403, error: "bad_csrf" };
    }
    return { ok: true, status: 200 };
  }

  function checkBearer(req: http.IncomingMessage): boolean {
    const auth = req.headers.authorization || "";
    const tok = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    return safeTokenEqual(tok, apiToken);
  }

  function serveStaticAsset(pathname: string, res: http.ServerResponse): boolean {
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    if (rel.includes("..")) return false;
    const full = join(PUBLIC_DIR, rel);
    if (!existsSync(full)) return false;
    const ext = extname(full).toLowerCase();
    const mime = MIME_TYPES[ext];
    if (!mime) return false;
    const buf = readFileSync(full);
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Security-Policy": CSP_HEADER,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": ext === ".woff2" || ext === ".png" ? "public, max-age=31536000, immutable" : "no-store",
    });
    res.end(buf);
    return true;
  }

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse, isPipe: boolean): Promise<void> {
    const url = new URL(req.url || "/", `http://127.0.0.1:${httpPort}`);
    const pathname = url.pathname;
    const method = req.method || "GET";

    const sendJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}) => {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        ...extraHeaders,
      });
      res.end(JSON.stringify(body));
    };

    try {
      // --- 1. Pipe-only internal bootstrap nonce minting ---
      if (isPipe && method === "POST" && pathname === "/internal/auth/bootstrap-nonce") {
        if (!checkBearer(req)) return sendJson(401, { error: "unauthorized" });
        const nonce = randomBytes(32).toString("hex");
        nonces.set(nonce, Date.now() + 60_000);
        return sendJson(200, { nonce, url: `http://127.0.0.1:${httpPort}/auth/bootstrap?nonce=${nonce}` });
      }

      // --- 2. Browser single-use nonce redemption -> 303 See Other -> / ---
      if (!isPipe && method === "GET" && pathname === "/auth/bootstrap") {
        const nonce = url.searchParams.get("nonce") || "";
        const exp = nonces.get(nonce);
        if (!exp || Date.now() > exp) {
          nonces.delete(nonce);
          return sendJson(401, { error: "invalid_or_expired_nonce" });
        }
        nonces.delete(nonce);
        const sessionId = randomBytes(24).toString("hex");
        const csrfToken = randomBytes(24).toString("hex");
        sessions.set(sessionId, { csrfToken, expiresAtMs: Date.now() + 12 * 3600_000 });
        res.writeHead(303, {
          Location: "/",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "Set-Cookie": `zyren_session=${sessionId}; HttpOnly; SameSite=Strict; Path=/`,
        });
        res.end();
        return;
      }

      // --- 3. Static Dashboard Files (GET /, /styles.css, /app.js, /fonts/*, /brand/*) ---
      if (
        !isPipe &&
        method === "GET" &&
        (pathname === "/" ||
          pathname === "/styles.css" ||
          pathname === "/app.js" ||
          pathname.startsWith("/fonts/") ||
          pathname.startsWith("/brand/"))
      ) {
        if (serveStaticAsset(pathname, res)) return;
      }

      // --- 4. Authenticated Browser Dashboard Routes ---
      if (!isPipe && method === "GET" && pathname === "/api/session") {
        const sess = checkSessionCookie(req);
        if (!sess) return sendJson(401, { error: "no_session" });
        return sendJson(200, { ok: true, csrfToken: sess.csrfToken }, { "Cache-Control": "no-store" });
      }

      if (!isPipe && method === "GET" && pathname === "/api/events") {
        const sess = checkSessionCookie(req);
        if (!sess) return sendJson(401, { error: "no_session" });
        if (req.headers["sec-fetch-site"] !== "same-origin") return sendJson(403, { error: "forbidden_fetch_site" });
        const origin = req.headers.origin;
        if (origin && origin !== `http://127.0.0.1:${httpPort}`) return sendJson(403, { error: "forbidden_origin" });

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ pid: process.pid, recent: recentActivity.slice(0, 25) })}\n\n`);
        if (url.searchParams.get("once") === "1") {
          res.end();
          return;
        }
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (!isPipe && pathname.startsWith("/api/dashboard/")) {
        if (method === "GET") {
          const sess = checkSessionCookie(req);
          if (!sess) return sendJson(401, { error: "no_session" });
          if (pathname === "/api/dashboard/overview") {
            const counts = db
              .prepare(
                `SELECT status, COUNT(*) AS c FROM errata GROUP BY status`
              )
              .all() as Array<{ status: string; c: number }>;
            const totals = db
              .prepare(`SELECT COALESCE(SUM(confirm_count), 0) AS confirms, COALESCE(SUM(false_positive_count), 0) AS fps FROM errata`)
              .get() as { confirms: number; fps: number };
            const candCount = Number((db.prepare(`SELECT COUNT(*) AS c FROM ephemeral_candidates`).get() as { c: number }).c);
            const pendingPromos = Number(
              (db.prepare(`SELECT COUNT(*) AS c FROM errata WHERE proposed_scope != scope_level AND status = 'active'`).get() as { c: number }).c
            );
            return sendJson(200, {
              ok: true,
              pid: process.pid,
              port: httpPort,
              rssMb: Number((process.memoryUsage().rss / 1048576).toFixed(2)),
              ml: ml.getHealth(),
              counts,
              totals,
              candidateCount: candCount,
              pendingPromotions: pendingPromos,
              recentActivity: recentActivity.slice(0, 30),
            });
          }
          if (pathname === "/api/dashboard/errata") {
            const status = url.searchParams.get("status") || "all";
            const workspace = url.searchParams.get("workspace") || undefined;
            const pending = url.searchParams.get("pending_promotion") === "1";
            return sendJson(200, {
              ok: true,
              items: listErrata(db, { status, workspace_slug: workspace, pending_promotion: pending, limit: 200 }),
            });
          }
          if (pathname === "/api/dashboard/candidates") {
            return sendJson(200, { ok: true, items: listEphemeralCandidates(db, 100) });
          }
          return sendJson(404, { error: "not_found" });
        }

        // Mutating Dashboard endpoints require Cookie + CSRF + Origin + Sec-Fetch-Site!
        const guard = verifyDashboardMutation(req);
        if (!guard.ok) return sendJson(guard.status, { error: guard.error });
        const body = await readJsonBody(req);

        if (pathname === "/api/dashboard/promote") {
          const r = promoteErratum(db, body, { actor: "human" });
          if (r.ok) {
            exportLedgerEvents(db, paths.ledgerDir);
            emitActivity({ kind: "promote", id: r.id, scope: r.scope_level });
          }
          return sendJson(r.ok ? 200 : 400, r);
        }
        if (pathname === "/api/dashboard/manage") {
          const r = manageErratum(db, body, { actor: "human" });
          if (r.ok) {
            if (r.evictVectorIds?.length) ml.evictIds(r.evictVectorIds);
            if (r.needsEmbedId) ml.enqueueEmbed(r.needsEmbedId);
            exportLedgerEvents(db, paths.ledgerDir);
            emitActivity({ kind: "manage", op: body.operation, id: r.id, status: r.status });
          }
          return sendJson(r.ok ? 200 : 400, r);
        }
        if (pathname === "/api/dashboard/approve-candidate") {
          const r = recordErratum(db, body, { actor: "human" });
          if (r.ok) {
            if (body.candidate_id) dismissEphemeralCandidate(db, body.candidate_id);
            if (r.needsEmbedId) ml.enqueueEmbed(r.needsEmbedId);
            exportLedgerEvents(db, paths.ledgerDir);
            emitActivity({ kind: "approve_candidate", id: r.id });
          }
          return sendJson(r.ok ? 200 : 400, r);
        }
        if (pathname === "/api/dashboard/dismiss-candidate") {
          const ok = dismissEphemeralCandidate(db, String(body.id || ""));
          return sendJson(ok ? 200 : 404, { ok });
        }
        return sendJson(404, { error: "not_found" });
      }

      // --- 5. Bearer-Authenticated API & Hook Routes (Pipe OR Loopback HTTP) ---
      if (!checkBearer(req)) return sendJson(401, { error: "unauthorized" });

      if (method === "GET" && (pathname === "/health" || pathname === "/api/health")) {
        const errataCount = Number((db.prepare(`SELECT COUNT(*) AS c FROM errata WHERE status IN ('active', 'stale')`).get() as { c: number }).c);
        const candidateCount = Number((db.prepare(`SELECT COUNT(*) AS c FROM ephemeral_candidates`).get() as { c: number }).c);
        return sendJson(200, {
          ok: true,
          pid: process.pid,
          port: httpPort,
          pipe: pipePath,
          rssMb: Number((process.memoryUsage().rss / 1048576).toFixed(2)),
          errataCount,
          candidateCount,
          ...ml.getHealth(),
        });
      }

      if (method === "POST" && pathname === "/api/check") {
        const body = await readJsonBody(req);
        const result = await runMultiphaseRetrieval(
          {
            db,
            invalidatorCache: invCache,
            vectorIndex: ml.vectorIndex,
            embedder: ml.embedder,
            reranker: ml.reranker,
          },
          body
        );
        if (result.matches.length > 0) {
          recordRuntimeMatchStats(db, result.matches.map((m) => m.id));
        }
        emitActivity({
          kind: "check",
          mode: body.mode || "mcp",
          path: result.path,
          stage: result.stage_resolved,
          matched: result.matches.length,
          query_ms: result.query_ms,
          workspace: normalizeWorkspaceSlug(body.workspace_slug || body.workspace_path),
        });
        return sendJson(200, { ok: true, pid: process.pid, ...result });
      }

      if (method === "POST" && pathname === "/api/record") {
        const body = await readJsonBody(req);
        const actor = body.actor === "human" && isPipe ? "human" : "agent";
        const result = recordErratum(db, body, { actor });
        if (result.ok) {
          if (result.needsEmbedId) ml.enqueueEmbed(result.needsEmbedId);
          exportLedgerEvents(db, paths.ledgerDir);
          emitActivity({
            kind: "record",
            op: result.op,
            id: result.id,
            scope: result.scope_level,
            proposed_scope: result.proposed_scope,
            workspace: normalizeWorkspaceSlug(body.workspace_slug || body.workspace_path),
          });
        }
        return sendJson(result.ok ? 200 : 400, { pid: process.pid, ...result });
      }

      if (method === "POST" && pathname === "/api/verify") {
        const body = await readJsonBody(req);
        const actor = body.actor === "human" && isPipe ? "human" : "agent";
        const result = verifyErratum(db, body, { actor });
        if (result.ok) {
          exportLedgerEvents(db, paths.ledgerDir);
          emitActivity({ kind: "verify", id: result.id, outcome: body.outcome });
        }
        return sendJson(result.ok ? 200 : 400, { pid: process.pid, ...result });
      }

      if (method === "POST" && pathname === "/api/inspect") {
        const body = await readJsonBody(req);
        const item = inspectErratum(db, String(body.id || ""));
        if (!item) return sendJson(404, { ok: false, error: "not_found" });
        return sendJson(200, { ok: true, pid: process.pid, item });
      }

      if (method === "POST" && pathname === "/api/manage") {
        const body = await readJsonBody(req);
        const actor = body.actor === "human" && isPipe ? "human" : "agent";
        const result = manageErratum(db, body, { actor });
        if (result.ok) {
          if (result.evictVectorIds?.length) ml.evictIds(result.evictVectorIds);
          if (result.needsEmbedId) ml.enqueueEmbed(result.needsEmbedId);
          exportLedgerEvents(db, paths.ledgerDir);
          emitActivity({ kind: "manage", op: body.operation, id: result.id, status: result.status });
        }
        return sendJson(result.ok ? 200 : 400, { pid: process.pid, ...result });
      }

      if (method === "POST" && pathname === "/api/promote") {
        if (!isPipe) return sendJson(403, { ok: false, error: "pipe_or_dashboard_only" });
        const body = await readJsonBody(req);
        const result = promoteErratum(db, body, { actor: "human" });
        if (result.ok) {
          exportLedgerEvents(db, paths.ledgerDir);
          emitActivity({ kind: "promote", id: result.id, scope: result.scope_level });
        }
        return sendJson(result.ok ? 200 : 400, { pid: process.pid, ...result });
      }

      // --- 6. High-Speed In-Daemon Harness Hook Endpoints (Antigravity & Claude Code) ---
      if (method === "POST" && pathname === "/api/hook/antigravity-session-start") {
        const payload = await readJsonBody(req);
        const wsPath = Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]
          ? String(payload.workspacePaths[0])
          : String(payload.cwd || "");
        const wsSlug = normalizeWorkspaceSlug(wsPath);
        const activeCount = Number(
          (
            db
              .prepare(
                `SELECT COUNT(*) AS c FROM errata WHERE status = 'active' AND (scope_level IN ('global','ecosystem') OR workspace_slug = ?)`
              )
              .get(wsSlug) as { c: number }
          ).c
        );
        const msg = `<zyren_errata_policy workspace="${wsSlug || "global"}" active_errata="${activeCount}">Mandatory Engineering Guardrail: Before non-trivial edits/commands, check known pitfalls via zyren-errata errata_check. After resolving any non-trivial error or dead end, record its root cause, conditions, and verified fix in CANONICAL ENGLISH via errata_record (even during Arabic conversations).</zyren_errata_policy>`;
        return sendJson(200, { injectSteps: [{ systemMessage: { systemMessage: msg } }] });
      }

      if (method === "POST" && pathname === "/api/hook/antigravity-pre-invocation") {
        const payload = await readJsonBody(req);
        const convId = String(payload.conversationId || "default");
        const invNum = Number(payload.invocationNum ?? 0);
        const wsPath = Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]
          ? String(payload.workspacePaths[0])
          : String(payload.cwd || "");
        const wsSlug = normalizeWorkspaceSlug(wsPath);
        const st = getHookSession(convId);
        const injectMessages: string[] = [];

        // 1) Immediate post-failure match or capture notice (fires on next model call after PostToolUse error!)
        if (st.pendingFailureNotice) {
          injectMessages.push(st.pendingFailureNotice);
          st.pendingFailureNotice = null;
        }
        if (st.pendingRecoveryNudge) {
          injectMessages.push(st.pendingRecoveryNudge);
          st.pendingRecoveryNudge = null;
        }

        // 2) On EVERY new user message (invocationNum === 0): fast pre-check + token-efficient anti-forgetting anchor!
        if (invNum === 0) {
          st.turnCount += 1;
          const userInput = String(payload.lastUserInput || "").trim();
          let matchedFresh = false;
          if (userInput.length >= 12) {
            const check = await runMultiphaseRetrieval(
              { db, invalidatorCache: invCache, vectorIndex: ml.vectorIndex, embedder: ml.embedder },
              { query: userInput.slice(0, 400), workspace_slug: wsSlug, workspace_path: wsPath, mode: "hook", limit: 3 }
            );
            const unseen = check.matches.filter((m) => !st.injectedIds.has(m.id));
            if (unseen.length > 0) {
              for (const m of unseen) st.injectedIds.add(m.id);
              matchedFresh = true;
              const subsetXml = check.xml;
              injectMessages.push(subsetXml);
              emitActivity({ kind: "hook_pre_invocation", matched: unseen.length, workspace: wsSlug, query_ms: check.query_ms });
            }
          }
          // Token-efficient anti-forgetting recency anchor: every 4 turns (and Turn 1) if no errata injected (~28 tokens!)
          if (!matchedFresh && (st.turnCount === 1 || st.turnCount - st.lastAnchorTurn >= 4)) {
            st.lastAnchorTurn = st.turnCount;
            injectMessages.push(
              `<zyren_errata_guard>Active (0 pre-matched). Before non-trivial commands/edits call errata_check; after any non-trivial failure call errata_record in canonical English.</zyren_errata_guard>`
            );
          }
        }

        if (injectMessages.length === 0) return sendJson(200, { injectSteps: [], terminationBehavior: "" });
        return sendJson(200, {
          injectSteps: [{ systemMessage: { systemMessage: injectMessages.join("\n") } }],
          terminationBehavior: "",
        });
      }

      if (method === "POST" && pathname === "/api/hook/antigravity-post-tool") {
        const payload = await readJsonBody(req);
        const convId = String(payload.conversationId || "default");
        const wsPath = Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]
          ? String(payload.workspacePaths[0])
          : String(payload.cwd || "");
        const wsSlug = normalizeWorkspaceSlug(wsPath);
        const toolName = String(payload.toolCall?.name || "");
        const args = payload.toolCall?.args || {};
        const cmdNorm = String(args.CommandLine || args.Path || "").trim().slice(0, 200);
        const errStr = String(payload.error || "").trim();
        const st = getHookSession(convId);

        if (errStr) {
          captureEphemeralCandidate(db, {
            workspace_slug: wsSlug,
            workspace_path: wsPath,
            tool_name: toolName,
            command_norm: cmdNorm,
            error_text: `${cmdNorm}\n${errStr}`,
            env: detectLocalEnv(),
          });
          if (cmdNorm) st.failedCommands.set(cmdNorm, Date.now());

          const check = await runMultiphaseRetrieval(
            { db, invalidatorCache: invCache, vectorIndex: ml.vectorIndex, embedder: ml.embedder },
            { error_text: `${cmdNorm}\n${errStr}`, action: cmdNorm, workspace_slug: wsSlug, workspace_path: wsPath, mode: "hook", limit: 2 }
          );
          const unseen = check.matches.filter((m) => !st.injectedIds.has(m.id));
          if (unseen.length > 0) {
            for (const m of unseen) st.injectedIds.add(m.id);
            st.pendingFailureNotice = check.xml;
          } else {
            st.pendingFailureNotice = `<zyren_errata_capture tool="${toolName}">Tool failure detected (no known erratum matched). Once you verify the root cause and fix, record it in canonical English via errata_record.</zyren_errata_capture>`;
          }
          emitActivity({ kind: "hook_post_failure", tool: toolName, matched: unseen.length, workspace: wsSlug });
        } else if (cmdNorm && st.failedCommands.has(cmdNorm)) {
          // Passive recovery detection!
          st.failedCommands.delete(cmdNorm);
          const updated = markPassiveRecovery(db, wsSlug, cmdNorm);
          if (updated > 0) {
            st.pendingRecoveryNudge = `<zyren_errata_capture>Previously failing step recovered. If this fixed a non-trivial bug, call errata_record in canonical English so no agent repeats it.</zyren_errata_capture>`;
            emitActivity({ kind: "passive_recovery", tool: toolName, workspace: wsSlug });
          }
        }
        return sendJson(200, {});
      }

      if (method === "POST" && pathname === "/api/hook/claude") {
        const payload = await readJsonBody(req);
        const event = String(payload.hook_event_name || "");
        const wsPath = String(payload.cwd || "");
        const wsSlug = normalizeWorkspaceSlug(wsPath);
        const toolName = String(payload.tool_name || "");
        const toolInput = payload.tool_input || {};
        const cmdOrPath = String(toolInput.command || toolInput.file_path || "");
        const errText = String(payload.error || payload.tool_response || "");

        if (event === "PreToolUse") {
          const check = await runMultiphaseRetrieval(
            { db, invalidatorCache: invCache, vectorIndex: ml.vectorIndex, embedder: ml.embedder },
            {
              action: cmdOrPath,
              files: toolInput.file_path ? [String(toolInput.file_path)] : undefined,
              workspace_slug: wsSlug,
              workspace_path: wsPath,
              mode: "hook",
              limit: 2,
            }
          );
          if (check.matches.length === 0) return sendJson(200, {});
          const denyHit = check.matches.find((m) => m.enforcement === "deny" && m.trust_tier === "human_verified");
          if (denyHit) {
            return sendJson(200, {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: `ŽYREN Errata human-verified deny: ${denyHit.title}. Fix: ${denyHit.verified_fix}`,
              },
            });
          }
          return sendJson(200, {
            hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: check.xml },
          });
        }

        if (event === "PostToolUseFailure") {
          captureEphemeralCandidate(db, {
            workspace_slug: wsSlug,
            workspace_path: wsPath,
            tool_name: toolName,
            command_norm: cmdOrPath,
            error_text: errText,
            env: detectLocalEnv(),
          });
          const check = await runMultiphaseRetrieval(
            { db, invalidatorCache: invCache, vectorIndex: ml.vectorIndex, embedder: ml.embedder },
            { error_text: errText, action: cmdOrPath, workspace_slug: wsSlug, workspace_path: wsPath, mode: "hook", limit: 2 }
          );
          const ctx = check.matches.length > 0
            ? check.xml
            : `<zyren_errata_capture>Failure logged as candidate. Once fixed, record root cause & verified fix in canonical English via errata_record.</zyren_errata_capture>`;
          return sendJson(200, { hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: ctx } });
        }

        return sendJson(200, {});
      }

      if (method === "POST" && pathname === "/internal/flush-vectors") {
        const count = await ml.flushEmbedQueue();
        return sendJson(200, { ok: true, embedded: count, ...ml.getHealth() });
      }

      if (method === "POST" && pathname === "/internal/shutdown") {
        sendJson(200, { ok: true, shuttingDown: true });
        setTimeout(() => {
          void close().finally(() => {
            if (opts?.exitOnElectionLoss !== false) process.exit(0);
          });
        }, 25);
        return;
      }

      sendJson(404, { error: "not_found" });
    } catch (err: any) {
      sendJson(500, { ok: false, error: String(err?.message || err) });
    }
  }

  const pipeServer = http.createServer((req, res) => void handleRequest(req, res, true));
  const httpServer = http.createServer((req, res) => void handleRequest(req, res, false));

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
    await new Promise<void>((r) => httpServer.close(() => r()));
    await new Promise<void>((r) => pipeServer.close(() => r()));
    await ml.shutdown();
    try { db.close(); } catch {}
    if (process.platform !== "win32" && existsSync(pipePath)) {
      try { unlinkSync(pipePath); } catch {}
    }
  };

  await new Promise<void>((resolve, reject) => {
    pipeServer.on("error", (err: any) => {
      if (err?.code === "EADDRINUSE" && opts?.exitOnElectionLoss) {
        process.exit(0);
      }
      reject(err);
    });

    if (process.platform !== "win32" && existsSync(pipePath)) {
      try { unlinkSync(pipePath); } catch {}
    }

    pipeServer.listen(pipePath, () => {
      httpServer.on("error", (err) => {
        pipeServer.close();
        reject(err);
      });
      httpServer.listen(httpPort, "127.0.0.1", () => {
        exportLedgerEvents(db, paths.ledgerDir);
        ml.scheduleStartupCatchup();
        writeRuntimeAtomic(paths.runtimeFile, {
          pid: process.pid,
          pipe: pipePath,
          httpPort,
          startedAt: new Date().toISOString(),
        });
        resolve();
      });
    });
  });

  return { pipePath, httpPort, token: apiToken, dataDir: paths.dataDir, close };
}

// Direct daemon entrypoint when spawned as standalone process
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startDaemon({ exitOnElectionLoss: true }).catch((err) => {
    console.error("[zyren-errata-daemon] fatal:", err);
    process.exit(1);
  });
}
