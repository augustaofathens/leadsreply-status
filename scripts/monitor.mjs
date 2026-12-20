#!/usr/bin/env node
// LeadsReply external uptime monitor. Runs on GitHub Actions (outside Cloudflare).
// Checks each public endpoint, keeps history in data/history.json, builds a static
// status page in _site/, and opens/closes a GitHub issue per outage (GitHub emails
// the repository owner about new issues).
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cfg = JSON.parse(fs.readFileSync(path.join(root, "monitor.config.json"), "utf8"));
const dataDir = path.join(root, "data");
const siteDir = path.join(root, "_site");
const histFile = path.join(dataDir, "history.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probe(site) {
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    const res = await fetch(site.url, {
      signal: ctrl.signal,
      redirect: "follow",
      headers: { "user-agent": "LeadsReply-Status-Monitor (+https://github.com/augustaofathens/leadsreply-status)", "cache-control": "no-cache" },
    });
    const body = await res.text();
    const ms = Date.now() - t0;
    if (res.status !== 200) return { ok: false, ms, code: res.status, reason: "HTTP " + res.status };
    if (site.expectJson) {
      let j;
      try { j = JSON.parse(body); } catch { return { ok: false, ms, code: res.status, reason: "Health response was not JSON" }; }
      for (const [k, v] of Object.entries(site.expectJson)) {
        if (j[k] !== v) return { ok: false, ms, code: res.status, reason: "Health check reported " + k + "=" + JSON.stringify(j[k]) };
      }
    }
    if (site.expectText && !body.includes(site.expectText)) return { ok: false, ms, code: res.status, reason: "Page content missing" };
    return { ok: true, ms, code: res.status, reason: "" };
  } catch (e) {
    const ms = Date.now() - t0;
    const reason = e && e.name === "AbortError" ? "Timed out after " + cfg.timeoutMs / 1000 + "s" : "Connection failed: " + String((e && e.cause && e.cause.code) || (e && e.message) || e);
    return { ok: false, ms, code: 0, reason };
  } finally {
    clearTimeout(timer);
  }
}

async function check(site) {
  let r;
  for (let i = 0; i <= cfg.retries; i++) {
    r = await probe(site);
    if (r.ok) break;
    if (i < cfg.retries) await sleep(cfg.retryDelayMs);
  }
  return r;
}

function loadHistory() {
  try { return JSON.parse(fs.readFileSync(histFile, "utf8")); } catch { return { sites: {} }; }
}

function dayKey(d) { return d.toISOString().slice(0, 10); }

function uptimePct(days, sinceDays) {
  const cutoff = dayKey(new Date(Date.now() - sinceDays * 86400000));
  let up = 0, total = 0;
  for (const [day, v] of Object.entries(days || {})) {
    if (day < cutoff) continue;
    up += v.up; total += v.total;
  }
  return total ? (100 * up) / total : null;
}

function fmtPct(p) { return p === null ? "n/a" : p.toFixed(2) + "%"; }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function etTime(iso) {
  return new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
}

// ---------- GitHub issues (skipped when no token, e.g. local runs) ----------
const ghToken = process.env.GITHUB_TOKEN || "";
const ghRepo = process.env.GITHUB_REPOSITORY || "";
async function gh(method, p, body) {
  const res = await fetch("https://api.github.com/repos/" + ghRepo + p, {
    method,
    headers: { authorization: "Bearer " + ghToken, accept: "application/vnd.github+json", "user-agent": "leadsreply-status", "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error("GitHub " + method + " " + p + " -> " + res.status + " " + (await res.text()).slice(0, 200));
  return res.status === 204 ? null : res.json();
}
async function findOpenIncident(site) {
  const issues = await gh("GET", "/issues?state=open&labels=outage&per_page=100");
  return issues.find((i) => !i.pull_request && (i.title || "").startsWith("[" + site.id + "]"));
}
async function openIncident(site, r, since) {
  const existing = await findOpenIncident(site);
  if (existing) return existing.number;
  const owner = ghRepo.split("/")[0];
  const body = [
    "**" + site.name + "** is DOWN.",
    "",
    "- URL: " + site.url,
    "- Reason: " + r.reason,
    "- First detected: " + etTime(since),
    "- Confirmed after " + (cfg.retries + 1) + " attempts from GitHub Actions (outside Cloudflare).",
    "",
    "@" + owner + " - automated alert from the LeadsReply status monitor.",
  ].join("\n");
  const issue = await gh("POST", "/issues", { title: "[" + site.id + "] " + site.name + " is down", body, labels: ["outage", site.id === "staging-api" ? "staging" : "production"] });
  return issue.number;
}
async function closeIncident(site, state) {
  const existing = await findOpenIncident(site);
  if (!existing) return null;
  const mins = state.downSince ? Math.max(1, Math.round((Date.now() - Date.parse(state.downSince)) / 60000)) : null;
  await gh("POST", "/issues/" + existing.number + "/comments", { body: "**" + site.name + "** is back UP as of " + etTime(new Date().toISOString()) + (mins ? " (down about " + mins + " min)" : "") + ". Closing." });
  await gh("PATCH", "/issues/" + existing.number, { state: "closed" });
  return existing.number;
}
async function ensureLabels() {
  for (const [name, color] of [["outage", "d73a4a"], ["production", "0e8a16"], ["staging", "fbca04"]]) {
    try { await gh("POST", "/labels", { name, color }); } catch { /* exists */ }
  }
}

// ---------- main ----------
const now = new Date();
const nowIso = now.toISOString();
const hist = loadHistory();
hist.sites ||= {};
const results = [];
if (ghToken && ghRepo) await ensureLabels().catch((e) => console.error(e.message));

for (const site of cfg.sites) {
  const r = await check(site);
  const st = (hist.sites[site.id] ||= { status: "unknown", since: nowIso, downSince: null, days: {}, incidents: [], recent: [] });
  const dk = dayKey(now);
  st.days[dk] ||= { up: 0, total: 0 };
  st.days[dk].total++;
  if (r.ok) st.days[dk].up++;
  for (const day of Object.keys(st.days)) if (day < dayKey(new Date(Date.now() - cfg.historyDays * 86400000))) delete st.days[day];
  st.recent.push({ t: nowIso, ok: r.ok, ms: r.ms });
  if (st.recent.length > 288) st.recent = st.recent.slice(-288);

  const newStatus = r.ok ? "up" : "down";
  const changed = st.status !== newStatus;
  if (changed) {
    if (newStatus === "down") {
      st.downSince = nowIso;
      st.incidents.push({ start: nowIso, end: null, reason: r.reason });
      if (ghToken && ghRepo) st.issue = await openIncident(site, r, nowIso).catch((e) => { console.error(e.message); return st.issue; });
    } else {
      const inc = st.incidents[st.incidents.length - 1];
      if (inc && !inc.end) inc.end = nowIso;
      if (ghToken && ghRepo && st.status === "down") await closeIncident(site, st).catch((e) => console.error(e.message));
      st.downSince = null;
      st.issue = null;
    }
    st.status = newStatus;
    st.since = nowIso;
  } else if (newStatus === "down" && ghToken && ghRepo && !st.issue) {
    st.issue = await openIncident(site, r, st.downSince || nowIso).catch((e) => { console.error(e.message); return null; });
  }
  if (st.incidents.length > 200) st.incidents = st.incidents.slice(-200);
  st.last = { t: nowIso, ok: r.ok, ms: r.ms, code: r.code, reason: r.reason };
  results.push({ site, r, st });
  console.log((r.ok ? "UP  " : "DOWN") + " " + site.name + " " + r.ms + "ms" + (r.reason ? " - " + r.reason : ""));
}
hist.updated = nowIso;
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(histFile, JSON.stringify(hist, null, 1) + "\n");

// ---------- status page ----------
const allUp = results.every((x) => x.r.ok);
const anyDown = results.some((x) => !x.r.ok);
const banner = allUp ? "All systems operational" : "Some systems are experiencing problems";
const rows = results.map(({ site, r, st }) => {
  const degraded = r.ok && r.ms > cfg.degradedMs;
  const label = !r.ok ? "Down" : degraded ? "Degraded" : "Operational";
  const cls = !r.ok ? "down" : degraded ? "degraded" : "up";
  const bars = st.recent.map((p) => '<i class="' + (p.ok ? "u" : "d") + '" title="' + esc(etTime(p.t)) + " - " + (p.ok ? p.ms + " ms" : "down") + '"></i>').join("");
  return '<section class="svc"><div class="row"><div><div class="name">' + esc(site.name) + '</div><div class="url">' + esc(site.url) + '</div></div><div class="pill ' + cls + '">' + label + '</div></div>' +
    '<div class="bars">' + bars + '</div>' +
    '<div class="meta"><span>Response ' + r.ms + ' ms</span><span>24h ' + fmtPct(uptimePct(st.days, 1)) + '</span><span>7d ' + fmtPct(uptimePct(st.days, 7)) + '</span><span>30d ' + fmtPct(uptimePct(st.days, 30)) + '</span><span>90d ' + fmtPct(uptimePct(st.days, 90)) + '</span></div>' +
    (!r.ok ? '<div class="reason">' + esc(r.reason) + ' (since ' + esc(etTime(st.downSince || nowIso)) + ')</div>' : "") +
    '</section>';
}).join("\n");

const incidents = results.flatMap(({ site, st }) => st.incidents.map((i) => ({ site: site.name, ...i }))).sort((a, b) => b.start.localeCompare(a.start)).slice(0, 20);
const incHtml = incidents.length ? incidents.map((i) => "<li><b>" + esc(i.site) + "</b>: down " + esc(etTime(i.start)) + (i.end ? ", back up " + esc(etTime(i.end)) : " (ongoing)") + " - " + esc(i.reason) + "</li>").join("") : "<li>No incidents recorded.</li>";

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="300"><title>${esc(cfg.title)}</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f6f8f7;color:#1d2b24;margin:0}
main{max-width:820px;margin:0 auto;padding:28px 16px}
h1{font-size:26px;margin:0 0 16px}
.banner{padding:18px 20px;border-radius:10px;color:#fff;font-size:20px;font-weight:600;background:${anyDown ? "#c62828" : "#2e7d32"}}
.svc{background:#fff;border:1px solid #e1e6e3;border-radius:10px;padding:16px 18px;margin-top:14px}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px}
.name{font-weight:600}.url{font-size:13px;color:#5d6b64}
.pill{padding:4px 12px;border-radius:999px;font-size:13px;font-weight:600;color:#fff}
.pill.up{background:#2e7d32}.pill.degraded{background:#ef6c00}.pill.down{background:#c62828}
.bars{display:flex;gap:2px;margin:12px 0 8px;height:30px}.bars i{flex:1;background:#e0e0e0;border-radius:2px}
.bars i.u{background:#4caf50}.bars i.d{background:#e53935}
.meta{display:flex;flex-wrap:wrap;gap:14px;font-size:13px;color:#45544c}
.reason{margin-top:8px;color:#c62828;font-size:14px}
h2{font-size:18px;margin-top:28px}li{margin:4px 0;font-size:14px}
footer{margin-top:28px;font-size:12px;color:#6b7770}
</style></head><body><main>
<h1>${esc(cfg.title)}</h1>
<div class="banner">${banner}</div>
${rows}
<h2>Recent incidents</h2><ul>${incHtml}</ul>
<footer>Checked every 5 minutes from GitHub Actions, independent of Cloudflare. Last check: ${esc(etTime(nowIso))}. <a href="status.json">status.json</a></footer>
</main></body></html>
`;

fs.mkdirSync(siteDir, { recursive: true });
fs.writeFileSync(path.join(siteDir, "index.html"), html);
fs.writeFileSync(path.join(siteDir, ".nojekyll"), "");
const pub = {
  updated: nowIso,
  overall: allUp ? "operational" : "outage",
  sites: results.map(({ site, r, st }) => ({ id: site.id, name: site.name, url: site.url, status: r.ok ? (r.ms > cfg.degradedMs ? "degraded" : "operational") : "down", responseMs: r.ms, reason: r.reason || undefined, since: st.since, uptime: { "24h": uptimePct(st.days, 1), "7d": uptimePct(st.days, 7), "30d": uptimePct(st.days, 30), "90d": uptimePct(st.days, 90) } })),
};
fs.writeFileSync(path.join(siteDir, "status.json"), JSON.stringify(pub, null, 1) + "\n");

// README summary (public repo landing page)
const readme = [
  "# LeadsReply Status",
  "",
  "**" + banner + "**",
  "",
  "| Service | Status | Response | 24h | 7d | 30d |",
  "|---|---|---|---|---|---|",
  ...results.map(({ site, r, st }) => "| [" + site.name + "](" + site.url + ") | " + (r.ok ? "Operational" : "Down") + " | " + r.ms + " ms | " + fmtPct(uptimePct(st.days, 1)) + " | " + fmtPct(uptimePct(st.days, 7)) + " | " + fmtPct(uptimePct(st.days, 30)) + " |"),
  "",
  "Last checked: " + etTime(nowIso) + ". Checks run every 5 minutes on GitHub Actions.",
  "",
].join("\n");
fs.writeFileSync(path.join(root, "README.md"), readme);
