(function () {
  "use strict";

  let csrfToken = "";
  let currentFilter = "active";

  const pillsEl = document.getElementById("status-pills");
  const metricsEl = document.getElementById("metrics-strip");
  const vaultListEl = document.getElementById("vault-list");
  const activityEl = document.getElementById("activity-list");
  const sseBadgeEl = document.getElementById("sse-badge");
  const rawHealthEl = document.getElementById("raw-health");

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function makeEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  async function apiGet(path) {
    const res = await fetch(path, { credentials: "same-origin" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.json();
  }

  async function apiPost(path, body) {
    const res = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-Zyren-CSRF": csrfToken,
      },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  function renderOverview(data) {
    clearNode(pillsEl);
    pillsEl.appendChild(makeEl("span", "pill ok", "PID " + data.pid));
    pillsEl.appendChild(makeEl("span", "pill", "RSS " + data.rssMb + " MB"));
    pillsEl.appendChild(makeEl("span", "pill", "Embed: " + (data.ml ? data.ml.embedderState : "noop")));
    pillsEl.appendChild(makeEl("span", "pill", "Rerank: " + (data.ml ? data.ml.rerankerState : "noop")));

    const byStatus = {};
    for (const row of data.counts || []) byStatus[row.status] = row.c;

    clearNode(metricsEl);
    const cards = [
      ["Active Errata", byStatus.active || 0],
      ["Pending Promotions", data.pendingPromotions || 0],
      ["Ephemeral Candidates", data.candidateCount || 0],
      ["Verified Confirmations", data.totals ? data.totals.confirms : 0],
      ["False Positives", data.totals ? data.totals.fps : 0],
      ["Cached Vectors", data.ml ? data.ml.vectorCacheSize : 0],
    ];
    for (const [label, val] of cards) {
      const box = makeEl("div", "metric-box");
      box.appendChild(makeEl("div", "metric-label", label));
      box.appendChild(makeEl("div", "metric-val", val));
      metricsEl.appendChild(box);
    }

    rawHealthEl.textContent = JSON.stringify(data, null, 2);
  }

  function prependActivity(ev) {
    const line =
      (ev.ts ? ev.ts.slice(11, 19) + " " : "") +
      "[" + (ev.kind || "event") + "] " +
      (ev.stage ? "stage=" + ev.stage + " " : "") +
      (ev.matched !== undefined ? "matched=" + ev.matched + " " : "") +
      (ev.query_ms !== undefined ? ev.query_ms + "ms " : "") +
      (ev.workspace ? "ws=" + ev.workspace : "");
    const row = makeEl("div", "act-row", line.trim());
    if (activityEl.firstChild) activityEl.insertBefore(row, activityEl.firstChild);
    else activityEl.appendChild(row);
    while (activityEl.childNodes.length > 40) {
      activityEl.removeChild(activityEl.lastChild);
    }
  }

  function renderErrata(items) {
    clearNode(vaultListEl);
    if (!items || items.length === 0) {
      vaultListEl.appendChild(makeEl("div", "empty-slot", "No entries in this view."));
      return;
    }
    for (const item of items) {
      const card = makeEl("div", "item-card");
      card.appendChild(makeEl("div", "item-title", item.title));
      const meta = makeEl("div", "item-meta");
      meta.appendChild(makeEl("span", "", "id=" + item.id.slice(0, 10)));
      meta.appendChild(makeEl("span", "", "scope=" + item.scope_level + (item.proposed_scope !== item.scope_level ? "->" + item.proposed_scope : "")));
      meta.appendChild(makeEl("span", "", "status=" + item.status));
      meta.appendChild(makeEl("span", "", "ws=" + (item.workspace_slug || "global")));
      meta.appendChild(makeEl("span", "", "confirm=" + item.confirm_count + " fp=" + item.false_positive_count));
      card.appendChild(meta);

      card.appendChild(makeEl("div", "item-detail", "Avoid: " + item.what_failed));
      card.appendChild(makeEl("div", "item-detail", "Why: " + item.root_cause));
      if (item.verified_fix) card.appendChild(makeEl("div", "item-fix", "Fix: " + item.verified_fix));

      const actions = makeEl("div", "item-actions");
      if (item.status === "active" && item.scope_level === "workspace") {
        const promoteBtn = makeEl("button", "btn primary", "Promote Global");
        promoteBtn.type = "button";
        promoteBtn.addEventListener("click", async () => {
          await apiPost("/api/dashboard/promote", { id: item.id, scope_level: "global" });
          await refreshAll();
        });
        actions.appendChild(promoteBtn);
      }
      if (item.status === "active") {
        const archBtn = makeEl("button", "btn warn", "Archive");
        archBtn.type = "button";
        archBtn.addEventListener("click", async () => {
          await apiPost("/api/dashboard/manage", { id: item.id, operation: "archive", reason: "Archived via UI" });
          await refreshAll();
        });
        actions.appendChild(archBtn);
      }
      if (item.status === "archived") {
        const restBtn = makeEl("button", "btn primary", "Restore");
        restBtn.type = "button";
        restBtn.addEventListener("click", async () => {
          await apiPost("/api/dashboard/manage", { id: item.id, operation: "restore" });
          await refreshAll();
        });
        actions.appendChild(restBtn);
      }
      card.appendChild(actions);
      vaultListEl.appendChild(card);
    }
  }

  function renderCandidates(items) {
    clearNode(vaultListEl);
    if (!items || items.length === 0) {
      vaultListEl.appendChild(makeEl("div", "empty-slot", "No ephemeral candidates queued."));
      return;
    }
    for (const c of items) {
      const card = makeEl("div", "item-card");
      card.appendChild(makeEl("div", "item-title", c.command_norm || c.tool_name || "Captured Failure"));
      const meta = makeEl("div", "item-meta");
      meta.appendChild(makeEl("span", "", "ws=" + c.workspace_slug));
      meta.appendChild(makeEl("span", "", "hits=" + c.occurrence_count));
      meta.appendChild(makeEl("span", "", "recovered=" + (c.recovered_later ? "yes" : "no")));
      card.appendChild(meta);
      card.appendChild(makeEl("div", "item-detail", c.normalized_signature || c.raw_excerpt));
      const actions = makeEl("div", "item-actions");
      const dismissBtn = makeEl("button", "btn warn", "Dismiss");
      dismissBtn.type = "button";
      dismissBtn.addEventListener("click", async () => {
        await apiPost("/api/dashboard/dismiss-candidate", { id: c.id });
        await refreshAll();
      });
      actions.appendChild(dismissBtn);
      card.appendChild(actions);
      vaultListEl.appendChild(card);
    }
  }

  async function loadVault() {
    if (currentFilter === "candidates") {
      const data = await apiGet("/api/dashboard/candidates");
      renderCandidates(data.items);
      return;
    }
    const qs =
      currentFilter === "pending_promotion"
        ? "pending_promotion=1"
        : "status=" + encodeURIComponent(currentFilter);
    const data = await apiGet("/api/dashboard/errata?" + qs);
    renderErrata(data.items);
  }

  async function refreshAll() {
    const overview = await apiGet("/api/dashboard/overview");
    renderOverview(overview);
    await loadVault();
  }

  function connectSse() {
    const es = new EventSource("/api/events");
    es.addEventListener("hello", (e) => {
      sseBadgeEl.textContent = "LIVE SSE";
      try {
        const d = JSON.parse(e.data);
        clearNode(activityEl);
        for (const ev of (d.recent || []).reverse()) prependActivity(ev);
      } catch {}
    });
    es.addEventListener("activity", (e) => {
      try {
        prependActivity(JSON.parse(e.data));
        void apiGet("/api/dashboard/overview").then(renderOverview).catch(() => {});
      } catch {}
    });
    es.onerror = () => {
      sseBadgeEl.textContent = "Reconnecting…";
    };
  }

  document.getElementById("vault-tabs").addEventListener("click", (e) => {
    const btn = e.target;
    if (!btn || !btn.dataset || !btn.dataset.filter) return;
    currentFilter = btn.dataset.filter;
    for (const b of document.querySelectorAll(".tab")) b.classList.remove("active");
    btn.classList.add("active");
    void loadVault();
  });

  async function boot() {
    try {
      const sess = await apiGet("/api/session");
      csrfToken = sess.csrfToken || "";
      await refreshAll();
      connectSse();
    } catch {
      clearNode(vaultListEl);
      vaultListEl.appendChild(
        makeEl("div", "empty-slot", "Session not authenticated. Launch dashboard via: zyren-errata ui")
      );
      sseBadgeEl.textContent = "Locked";
    }
  }

  for (const card of document.querySelectorAll(".frame-card")) {
    card.addEventListener("pointermove", (e) => {
      const r = card.getBoundingClientRect();
      card.style.setProperty("--mx", (e.clientX - r.left) + "px");
      card.style.setProperty("--my", (e.clientY - r.top) + "px");
    });
  }

  void boot();
})();
