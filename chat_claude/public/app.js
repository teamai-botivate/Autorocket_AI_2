"use strict";
/* AutoRocket AI Chat - talks to chat_claude (see chat_claude/docs/API_DOCUMENTATION.md).
   Auth: the main AutoRocket app opens this page as  <this-site>/?token=<JWT from /api/auth/boardroom-token>.
   The token is kept in sessionStorage (this tab only) and removed from the address bar. */

const API = (window.CHAT_API_URL || "").replace(/\/$/, "");
const KEY = "ar_chat_token";
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

const ctx = { company: "", domains: [] };
let token = "", agents = [], convs = [], current = null, messages = [], attachments = [], busy = false, abortCtl = null, charts = [];

/* ---------- token ---------- */
function initToken() {
  const u = new URL(location.href);
  const t = u.searchParams.get("token");
  if (t) {
    try { sessionStorage.setItem(KEY, t); } catch (e) { /* storage blocked */ }
    u.searchParams.delete("token");
    history.replaceState(null, "", u.pathname + (u.search || "") + u.hash);
  }
  try { token = sessionStorage.getItem(KEY) || ""; } catch (e) { token = ""; }
  return !!token;
}
const KEYSTORE = "ar_chat_access_key";
// No login screen: the site's own server signs in with the one configured account (server env) and hands back a chat token.
// If the server has an access key set, the visitor must enter it once (kept in this tab only).
async function getSession() {
  let key = ""; try { key = sessionStorage.getItem(KEYSTORE) || ""; } catch (e) { key = ""; }
  const r = await fetch("/api/session", { headers: key ? { "x-access-key": key } : {} });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) { const err = new Error("ACCESS_KEY"); err.needKey = true; throw err; }
  if (!r.ok || !j.token) throw new Error(j.message || "Could not start the session");
  ctx.company = j.company || "";
  return j.token;
}
async function boot() {
  try {
    token = await getSession();
    try { sessionStorage.setItem(KEY, token); } catch (e) { /* ignore */ }
    $("gate").hidden = true; $("status").textContent = "";
    await start();
  } catch (e) {
    if (e.needKey) { $("gate").hidden = false; if ($("keyIn").value) $("keyErr").textContent = "Wrong access key"; }
    else $("status").textContent = e.message;
  }
}
let reauth = false;
function logout(msg) {
  try { sessionStorage.removeItem(KEY); } catch (e) { /* ignore */ }
  token = "";
  if (reauth) { $("status").textContent = msg || "Session expired. Reload the page."; return; }
  reauth = true; setTimeout(() => { reauth = false; }, 5000); // one automatic re-login, then stop (avoids loops)
  boot();
}

/* ---------- http ---------- */
async function api(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = null;
  try { j = await res.json(); } catch (e) { /* no body */ }
  if (res.status === 401) { logout("Session expired. Open the chat again from AutoRocket."); throw new Error("401"); }
  if (!res.ok || (j && j.success === false)) throw new Error((j && j.message) || "Request failed (" + res.status + ")");
  return j ? j.data : null;
}

/* ---------- safe markdown ---------- */
function esc(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>");
}
function md(src) {
  const lines = String(src || "").replace(/\r/g, "").split("\n");
  let out = "", i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.startsWith("```")) {
      const buf = []; i++;
      while (i < lines.length && !lines[i].startsWith("```")) buf.push(lines[i++]);
      i++; out += "<pre><code>" + esc(buf.join("\n")) + "</code></pre>"; continue;
    }
    if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
      const row = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const head = row(l); i += 2; const body = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) body.push(row(lines[i++]));
      out += "<table><thead><tr>" + head.map((c) => "<th>" + inline(c) + "</th>").join("") + "</tr></thead><tbody>" +
        body.map((r) => "<tr>" + r.map((c) => "<td>" + inline(c) + "</td>").join("") + "</tr>").join("") + "</tbody></table>";
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
      const ord = /^\s*\d+\./.test(l); const items = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, ""));
      out += (ord ? "<ol>" : "<ul>") + items.map((x) => "<li>" + inline(x) + "</li>").join("") + (ord ? "</ol>" : "</ul>"); continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(l);
    if (h) { out += "<h" + (h[1].length + 2) + ">" + inline(h[2]) + "</h" + (h[1].length + 2) + ">"; i++; continue; }
    if (l.trim() === "") { i++; continue; }
    const p = []; while (i < lines.length && lines[i].trim() !== "" && !/^(```|#{1,4}\s|\s*([-*]|\d+\.)\s+|\s*\|)/.test(lines[i])) p.push(lines[i++]);
    if (!p.length) { p.push(lines[i++]); }
    out += "<p>" + inline(p.join("\n")).replace(/\n/g, "<br>") + "</p>";
  }
  return out;
}

/* ---------- rendering ---------- */
function renderBlocks(blocks, into) {
  (blocks || []).forEach((b) => {
   try {
    if (b.type === "kpi") {
      const g = el("div", "kpis");
      (b.items || []).forEach((k) => {
        const c = el("div", "kpi"); c.append(el("div", "l", k.label), el("div", "v", k.value));
        if (k.delta) c.append(el("div", "d " + (k.trend || ""), (k.trend === "up" ? "▲ " : k.trend === "down" ? "▼ " : "") + k.delta));
        g.append(c);
      });
      into.append(g);
    } else if (b.type === "chart" && window.Chart && Array.isArray(b.series) && Array.isArray(b.labels) && ["bar", "line", "pie", "doughnut"].includes(b.chart)) {
      const box = el("div", "chartbox"), cv = el("canvas"); box.append(cv); into.append(box);
      const pie = b.chart === "pie";
      const palette = ["#4f46e5", "#06b6d4", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#14b8a6", "#64748b"];
      charts.push(new Chart(cv, {
        type: b.chart,
        data: { labels: b.labels, datasets: b.series.map((s, n) => ({ label: s.name, data: s.data, backgroundColor: pie ? palette : palette[n % palette.length], borderColor: pie ? "#fff" : palette[n % palette.length], tension: 0.25 })) },
        options: { responsive: true, maintainAspectRatio: false, plugins: { title: { display: !!b.title, text: b.title || "" } } },
      }));
    }
   } catch (e) { into.append(el("div", "stopped", "(block unavailable)")); }
  });
}
function toolRow(trace) {
  const w = el("div", "tools");
  (trace || []).forEach((t) => w.append(el("span", "tool " + (t.ok ? "ok" : "bad"), friendly(t.label || t.name))));
  return w;
}
// Explains where an answer came from: who was signed in, which company, which data areas, which database,
// which lookups/tables ran and (for admins, when the server sends it) the exact SQL. Result rows are never sent to the browser.
function jwtClaims() { try { return JSON.parse(decodeURIComponent(escape(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))))); } catch (e) { return {}; } }
function tablesOf(used) {
  const set = new Set();
  used.forEach((t) => {
    (t.sql || []).forEach((q) => { const re = /\b(?:FROM|JOIN)\s+"?([A-Za-z0-9_]+)"?/gi; let m; while ((m = re.exec(q))) set.add(m[1]); });
    const lab = String(t.label || ""); const m = /·\s*([A-Za-z0-9_]+)\s*$/.exec(lab);
    if (m && /Reading table|Counting|Searching|Grouping|Opening|Summing|Averaging/i.test(lab)) set.add(m[1]);
  });
  return [...set];
}
function whyPanel(m, question) {
  const box = el("div", "whybox"), row = (k, v) => { const r = el("div", "wrow"); r.append(el("b", null, k), el("span", null, v)); box.append(r); };
  const used = m.toolTrace || [], c = jwtClaims();
  box.append(el("div", "wtitle", "Why you got this answer"));
  if (question) row("Your question", question.length > 160 ? question.slice(0, 160) + "…" : question);
  row("1. Login", "Signed in to AutoRocket as " + (c.name || "your account") + (c.role ? " (" + String(c.role).toLowerCase() + ")" : "") + ".");
  row("2. Company", (ctx.company || "Your company") + (c.tenantId ? " (id " + String(c.tenantId).slice(0, 8) + "…)" : "") + ". Every lookup is limited to this one company.");
  const ag = agents.find((a) => a.key === (current && current.agent));
  row("3. Access", (ag ? ag.label : "AI Assistant") + " · allowed data areas: " + (ctx.domains.length ? ctx.domains.join(", ") : "per your role") + ".");
  row("4. Database", "AutoRocket live database, through a read-only connection (nothing was changed).");
  if (used.length) {
    const l = el("div", "wrow"); l.append(el("b", null, "5. Lookups"));
    const ul = el("ul"); used.forEach((t) => {
      const li = el("li", null, (t.ok ? "✓ " : "✗ ") + friendly(t.label || t.name) + (t.ms != null ? " · " + (t.ms / 1000).toFixed(1) + " s" : ""));
      (t.sql || []).forEach((q) => { const d = el("details", "sqld"), sm = el("summary", null, "Show SQL"), pre = el("pre"); pre.textContent = q; d.append(sm, pre); li.append(d); });
      ul.append(li);
    });
    l.append(ul); box.append(l);
    const tb = tablesOf(used); if (tb.length) row("6. Tables read", tb.join(", "));
    row("How", "The numbers come from those lookups on your live data; the wording of the answer was written from the results.");
    if (used.some((t) => !t.ok)) row("Note", "A lookup failed, so part of the answer may be incomplete. Try asking again.");
    if (c.role && !/ADMIN/i.test(String(c.role)) && !used.some((t) => t.sql)) row("SQL", "The exact SQL is shown to admins only.");
  } else {
    row("How", "No company data was looked up for this reply. It comes from the conversation and general knowledge, so do not treat it as a figure from your records.");
  }
  if (m.status === "stopped") row("Note", "You stopped this answer before it finished.");
  if (m.status === "error") row("Note", "This answer ended with an error.");
  const bits = []; if (m.model) bits.push(m.model); if (m.inputTokens || m.outputTokens) bits.push((m.inputTokens || 0) + " in / " + (m.outputTokens || 0) + " out tokens");
  if (m.createdAt) { try { bits.push(new Date(m.createdAt).toLocaleString()); } catch (e) { /* ignore */ } }
  if (bits.length) box.append(el("div", "wfoot", bits.join(" · ")));
  return box;
}
function renderMessages() {
  charts.forEach((c) => c.destroy()); charts = [];
  const box = $("messages"); box.textContent = "";
  if (!messages.length) { renderWelcome(box); return; }
  messages.forEach((m, idx) => {
    const row = el("div", "msg " + m.role), b = el("div", "bubble");
    if (m.role === "user") {
      b.textContent = m.content || "";
      if (m.attachments && m.attachments.length) b.append(el("div", "files", "📎 " + m.attachments.map((a) => a.name).join(", ")));
    } else {
      if (m.status === "error") b.classList.add("err");
      if (m.toolTrace && m.toolTrace.length) b.append(toolRow(m.toolTrace));
      const body = el("div"); body.innerHTML = md(m.content); b.append(body);
      renderBlocks(m.blocks, b);
      if (m.status === "stopped") b.append(el("div", "stopped", "(stopped)"));
      if (m.id) { // saved answers only (not while still streaming)
        const a = el("div", "acts"), w = el("button", "why", "ⓘ Why this answer?"), panel = whyPanel(m, idx > 0 && messages[idx - 1].role === "user" ? messages[idx - 1].content : "");
        panel.hidden = true; w.onclick = () => { panel.hidden = !panel.hidden; w.classList.toggle("on", !panel.hidden); $("messages").scrollTop += panel.hidden ? 0 : 120; };
        a.append(w);
        if (idx === messages.length - 1 && !busy) { const r = el("button", null, "↻ Regenerate"); r.onclick = () => stream("/chat/conversations/" + current.id + "/regenerate", null, true); a.append(r); }
        b.append(a, panel);
      }
    }
    row.append(b); box.append(row);
  });
  box.scrollTop = box.scrollHeight;
}
function renderWelcome(box) {
  const ag = agents.find((a) => a.key === (current ? current.agent : $("agentSel").value)) || agents[0];
  const w = el("div", "welcome");
  w.append(el("h2", null, ag ? ag.title || ag.label : "AutoRocket AI"), el("p", null, ag ? ag.description || "" : "Ask about your business data."));
  const s = el("div", "sugs");
  ((ag && ag.suggestions) || []).forEach((q) => { const b = el("button", null, q); b.onclick = () => { $("input").value = q; send(); }; s.append(b); });
  w.append(s); box.append(w);
}
function renderConvs() {
  const box = $("convList"); box.textContent = "";
  convs.forEach((c) => {
    const row = el("div", "conv" + (current && current.id === c.id ? " on" : ""));
    const t = el("span", "t", c.title || "New chat"); row.append(t);
    if (c.agent && c.agent !== "general") row.append(el("span", "a", c.agent));
    const ren = el("button", null, "✎"), del = el("button", null, "🗑");
    ren.title = "Rename"; del.title = "Delete";
    ren.onclick = async (e) => { e.stopPropagation(); const n = prompt("Rename chat", c.title); if (n && n.trim()) { await api("PATCH", "/chat/conversations/" + c.id, { title: n.trim() }); await loadConvs(); } };
    del.onclick = async (e) => { e.stopPropagation(); if (!confirm("Delete this chat?")) return; await api("DELETE", "/chat/conversations/" + c.id); if (current && current.id === c.id) { current = null; messages = []; } await loadConvs(); renderMessages(); $("chatTitle").textContent = "AutoRocket AI"; };
    row.onclick = () => openConv(c.id);
    row.append(ren, del); box.append(row);
  });
}

/* ---------- data ---------- */
async function loadConvs() {
  const q = $("search").value.trim();
  convs = await api("GET", "/chat/conversations" + (q ? "?q=" + encodeURIComponent(q) : "")) || [];
  renderConvs();
}
async function openConv(id) {
  const d = await api("GET", "/chat/conversations/" + id);
  current = d.conversation; messages = d.messages || [];
  $("chatTitle").textContent = current.title || "Chat"; $("sidebar").classList.remove("open");
  renderConvs(); renderMessages();
}
async function newChat() {
  current = null; messages = []; $("chatTitle").textContent = "AutoRocket AI"; $("status").textContent = "";
  renderConvs(); renderMessages(); $("sidebar").classList.remove("open"); $("input").focus();
}

/* ---------- streaming ---------- */
function setBusy(b) { busy = b; $("sendBtn").hidden = b; $("stopBtn").hidden = !b; $("input").disabled = b; }
async function send() {
  const text = $("input").value.trim();
  if (busy || (!text && !attachments.length)) return;
  $("status").textContent = "";
  if (!current) current = await api("POST", "/chat/conversations", { agent: $("agentSel").value || "general" });
  const body = { content: text || undefined, attachments: attachments.length ? attachments : undefined };
  messages.push({ role: "user", content: text, attachments: attachments.map((a) => ({ name: a.name })) });
  $("input").value = ""; autosize(); attachments = []; renderChips();
  await stream("/chat/conversations/" + current.id + "/messages", body, false);
}
// "Calculating business metric · hr.employee_count" -> "Calculating business metric: employee count (hr)"
function friendly(label) {
  const [a, b] = String(label || "Working").split("·").map((x) => x.trim());
  if (!b) return a;
  const p = b.split("."), nice = (p.length > 1 ? p.slice(1).join(" ") : p[0]).replace(/_/g, " ");
  return a + ": " + nice + (p.length > 1 ? " (" + p[0] + ")" : "");
}
async function stream(path, body, isRegen) {
  setBusy(true);
  if (isRegen && messages.length && messages[messages.length - 1].role === "assistant") messages.pop();
  const live = { role: "assistant", content: "", blocks: [], toolTrace: [], status: "complete" };
  const run = {}; messages.push(live); renderMessages();
  // typewriter: text arrives in bursts, so we reveal it smoothly; the saved (database) message is the final truth
  let shown = 0, finished = false, timer = null, drainResolve = null;
  const calm = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const tick = () => {
    const len = live.content.length, backlog = len - shown;
    if (backlog > 0) {
      if (calm) shown = len;
      else { // reveal whole words, a few per tick; speeds up by itself when far behind (so it never lags the server)
        let n = 1 + Math.floor(backlog / 90); const re = /\S+\s*/g; re.lastIndex = shown;
        while (n-- > 0) { const m = re.exec(live.content); if (!m) { shown = len; break; } shown = re.lastIndex; }
      }
      paint();
    }
    if (shown >= len && finished) { clearInterval(timer); timer = null; paint(); if (drainResolve) drainResolve(); }
  };
  const kick = () => { if (!timer) timer = setInterval(tick, 32); };
  const drain = () => new Promise((ok) => { finished = true; if (shown >= live.content.length) { if (timer) { clearInterval(timer); timer = null; } paint(); ok(); } else { drainResolve = ok; kick(); } });
  const bubbleEl = () => $("messages").lastElementChild && $("messages").lastElementChild.querySelector(".bubble");
  const paint = () => {
    const b = bubbleEl(); if (!b) return; b.textContent = "";
    const tr = Object.values(run); if (tr.length) { const w = el("div", "tools"); tr.forEach((t) => w.append(el("span", "tool " + (t.done ? (t.ok ? "ok" : "bad") : "run"), friendly(t.label)))); b.append(w); }
    if (!shown && !live.content) { // nothing to type yet: show that work is happening
      const running = tr.find((t) => !t.done);
      const th = el("div", "thinking"); th.append(el("span", "dots"), el("span", "tl", running ? friendly(running.label) : "Thinking…"));
      th.firstChild.innerHTML = "<i></i><i></i><i></i>"; b.append(th); $("messages").scrollTop = $("messages").scrollHeight; return;
    }
    const typing = !finished || shown < live.content.length;
    let part = live.content.slice(0, shown);
    if (typing) { if ((part.match(/\*\*/g) || []).length % 2) part += "**"; if ((part.match(/`/g) || []).length % 2 && !/```/.test(part)) part += "`"; } // never show half-open bold/code markers
    let html = md(part) || (tr.length ? "" : "<p>…</p>");
    if (typing) html = /<\/(p|li|td|th|h\d)>$/.test(html) ? html.replace(/(<\/(p|li|td|th|h\d)>)$/, '<span class="cursor"></span>$1') : html + '<span class="cursor"></span>';
    const d = el("div"); d.innerHTML = html; b.append(d);
    $("messages").scrollTop = $("messages").scrollHeight;
  };
  abortCtl = new AbortController();
  try {
    const res = await fetch(API + path, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: abortCtl.signal });
    if (res.status === 401) { logout("Session expired. Open the chat again from AutoRocket."); throw new Error("401"); }
    if (!res.ok) { let m = "Request failed (" + res.status + ")"; try { m = (await res.json()).message || m; } catch (e) { /* none */ } throw new Error(m); }
    const rd = res.body.getReader(), dec = new TextDecoder(); let buf = "";
    for (;;) {
      const { value, done } = await rd.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let k; while ((k = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, k); buf = buf.slice(k + 2);
        const dl = chunk.split("\n").find((x) => x.startsWith("data:")); if (!dl) continue;
        let ev; try { ev = JSON.parse(dl.slice(5)); } catch (e) { continue; }
        if (ev.type === "text_delta") { live.content += ev.text; kick(); }
        else if (ev.type === "text_reset") { live.content = ""; shown = 0; paint(); }
        else if (ev.type === "tool_start") { run[ev.id] = { label: ev.label || ev.name, done: false }; paint(); }
        else if (ev.type === "tool_end") { if (run[ev.id]) { run[ev.id].done = true; run[ev.id].ok = ev.ok; paint(); } }
        else if (ev.type === "error") { live.content = live.content || ev.message; live.status = "error"; $("status").textContent = ev.message; }
        else if (ev.type === "done") { messages[messages.length - 1] = ev.message; if (ev.message && typeof ev.message.content === "string") { live.content = ev.message.content; kick(); } }
      }
    }
    await drain(); // let the typing finish before the final render
  } catch (e) {
    if (e.name !== "AbortError" && e.message !== "401") { live.status = "error"; live.content = live.content || e.message; $("status").textContent = e.message; }
  } finally {
    finished = true; shown = live.content.length; if (timer) { clearInterval(timer); timer = null; }
    abortCtl = null; setBusy(false);
    renderMessages(); loadConvs().catch(() => {});
    if (current) api("GET", "/chat/conversations/" + current.id).then((d) => { current = d.conversation; $("chatTitle").textContent = current.title || "Chat"; messages = d.messages; renderMessages(); }).catch(() => {});
  }
}
async function stop() { if (current) { try { await api("POST", "/chat/conversations/" + current.id + "/stop"); } catch (e) { /* ignore */ } } if (abortCtl) abortCtl.abort(); }

/* ---------- attachments / input ---------- */
function renderChips() {
  const c = $("chips"); c.textContent = "";
  attachments.forEach((a, i) => { const x = el("span", "chip", a.name), b = el("b", null, "×"); b.onclick = () => { attachments.splice(i, 1); renderChips(); }; x.append(b); c.append(x); });
}
function readFile(f) {
  return new Promise((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok({ name: f.name, mime: f.type || "application/octet-stream", data: String(r.result).split(",")[1] });
    r.onerror = () => no(new Error("Could not read " + f.name)); r.readAsDataURL(f);
  });
}
function autosize() { const t = $("input"); t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, 160) + "px"; }

/* ---------- start ---------- */
async function start() {
  try {
    const [st, ag] = await Promise.all([api("GET", "/chat/status"), api("GET", "/chat/agents")]);
    $("modelTag").textContent = st && st.model ? st.model : "";
    if (st && st.configured === false) $("status").textContent = "AI is not configured on the server yet.";
    agents = ag || []; ctx.domains = (st && st.domains) || [];
    const sel = $("agentSel"); sel.textContent = "";
    agents.forEach((a) => { const o = el("option", null, a.label || a.key); o.value = a.key; sel.append(o); });
    await loadConvs(); renderMessages();
  } catch (e) { if (e.message !== "401") $("status").textContent = "Cannot reach the chat service: " + e.message; }
}
document.addEventListener("DOMContentLoaded", () => {
  $("newBtn").onclick = newChat;
  $("menuBtn").onclick = () => $("sidebar").classList.toggle("open");
  $("agentSel").onchange = () => { if (!current) renderMessages(); };
  let tm; $("search").oninput = () => { clearTimeout(tm); tm = setTimeout(() => loadConvs().catch(() => {}), 250); };
  $("composer").onsubmit = (e) => { e.preventDefault(); send().catch((er) => { $("status").textContent = er.message; setBusy(false); }); };
  $("stopBtn").onclick = stop;
  $("input").oninput = autosize;
  $("input").onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("composer").requestSubmit(); } };
  $("file").onchange = async (e) => {
    try { for (const f of e.target.files) { if (attachments.length >= 3) break; if (f.size > 5 * 1024 * 1024) { $("status").textContent = f.name + " is over 5 MB"; continue; } attachments.push(await readFile(f)); } } catch (er) { $("status").textContent = er.message; }
    e.target.value = ""; renderChips();
  };
  $("keyBtn").onclick = () => { const v = $("keyIn").value.trim(); if (!v) return; try { sessionStorage.setItem(KEYSTORE, v); } catch (e) { /* ignore */ } $("keyErr").textContent = ""; boot(); };
  $("keyIn").onkeydown = (e) => { if (e.key === "Enter") $("keyBtn").click(); };
  boot();
});
