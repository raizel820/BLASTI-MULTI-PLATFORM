/**
 * Vault admin panel (spec 8.7, 13, 16): single self-contained HTML page
 * served by the vault API. Shows snapshots, jobs, providers, measured
 * RPO/RTO drill results, events and restore actions. Talks to the same
 * bearer-token API - no dependency on the BLASTI web app (spec 1.1).
 */
export function panelHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BLASTI Vault</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: ui-sans-serif, system-ui, sans-serif; background: #0b0f14; color: #dce3ea; margin: 0; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 4px; } .sub { color: #7c8b9c; font-size: 12px; margin-bottom: 20px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; }
  .card { background: #121a23; border: 1px solid #1f2b38; border-radius: 10px; padding: 14px; }
  .card h2 { font-size: 13px; margin: 0 0 10px; color: #8fb3d9; text-transform: uppercase; letter-spacing: .08em; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th { text-align: left; color: #7c8b9c; font-weight: 600; padding: 4px 6px; border-bottom: 1px solid #1f2b38; }
  td { padding: 4px 6px; border-bottom: 1px solid #16212c; }
  .ok { color: #4ade80; } .warn { color: #fbbf24; } .err { color: #f87171; }
  button, select, input { background: #182230; color: #dce3ea; border: 1px solid #2a3846; border-radius: 6px; padding: 5px 9px; font-size: 12px; }
  button { cursor: pointer; } button:hover { background: #1f2c3b; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 8px; }
  #token { width: 220px; }
  pre { font-size: 11px; overflow: auto; max-height: 220px; background: #0d141b; padding: 8px; border-radius: 6px; }
  .badge { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 10px; background: #1d2836; }
</style>
</head>
<body>
<h1>BLASTI Vault</h1>
<div class="sub">standalone backup &amp; disaster recovery - independent of the BLASTI API</div>
<div class="row"><input id="token" placeholder="admin token" type="password"><button onclick="loadAll()">Load</button>
<button onclick="backupNow()">Backup all now</button><button onclick="gcNow()">Run GC</button><button onclick="verifyNow()">Verify providers</button></div>
<div class="grid">
  <div class="card"><h2>Status</h2><div id="status">-</div></div>
  <div class="card"><h2>Providers</h2><div id="providers">-</div></div>
  <div class="card"><h2>Snapshots (latest)</h2><div id="snapshots">-</div></div>
  <div class="card"><h2>Jobs</h2><div id="jobs">-</div></div>
  <div class="card"><h2>Measured RPO / RTO (drills)</h2><div id="drills">-</div></div>
  <div class="card"><h2>Events</h2><pre id="events">-</pre></div>
  <div class="card"><h2>Restore</h2>
    <div class="row"><input id="snapId" placeholder="snapshot id" style="width:200px"><button onclick="restore()">Restore</button></div>
    <div class="row"><label><input type="checkbox" id="dryRun" checked> dry run</label></div>
    <pre id="restoreOut">-</pre></div>
  <div class="card"><h2>Capability matrix</h2><div id="caps">-</div></div>
</div>
<script>
const $ = (id) => document.getElementById(id);
const auth = () => ({ headers: { authorization: 'Bearer ' + $('token').value } });
const fmtBytes = (n) => n == null ? '-' : (n > 1073741824 ? (n/1073741824).toFixed(1)+' GiB' : n > 1048576 ? (n/1048576).toFixed(1)+' MiB' : n > 1024 ? (n/1024).toFixed(1)+' KiB' : n+' B');
async function api(path, opts) {
  const res = await fetch(path, { ...auth(), ...opts, headers: { ...auth().headers, ...(opts && opts.body ? {'content-type':'application/json'} : {}) } });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
function esc(s) { return String(s ?? '').replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])); }
async function loadAll() {
  await Promise.all([loadStatus(), loadProviders(), loadSnapshots(), loadJobs(), loadDrills(), loadEvents(), loadCaps()]);
}
async function loadStatus() {
  const r = await api('/api/status'); if (r.status !== 200) { $('status').textContent = 'auth failed'; return; }
  const s = r.json;
  $('status').innerHTML = '<table>' +
    '<tr><th>host</th><td>' + esc(s.host?.name) + '</td></tr>' +
    '<tr><th>app</th><td>' + esc(s.appVersion) + '</td></tr>' +
    '<tr><th>encryption</th><td>' + esc(s.encryption?.alg) + ' / ' + esc(s.encryption?.keyId) + '</td></tr>' +
    '<tr><th>snapshots</th><td>' + s.snapshots + '</td></tr>' +
    '<tr><th>pending pushes</th><td>' + s.pendingPushes + '</td></tr>' +
    '<tr><th>running</th><td>' + esc((s.running||[]).join(', ') || 'none') + '</td></tr>' +
    Object.entries(s.lastSuccessPerSource || {}).map(([k, v]) => '<tr><th>last ok: ' + esc(k) + '</th><td>' + esc(String(v).replace('T', ' ').slice(0, 19)) + '</td></tr>').join('') +
    '</table>';
}
async function loadProviders() {
  const r = await api('/api/providers');
  $('providers').innerHTML = '<table><tr><th>name</th><th>kind</th><th>state</th><th>usage</th></tr>' +
    r.json.providers.map(p => '<tr><td>' + esc(p.name) + '</td><td>' + esc(p.kind) + '</td><td class="' + (p.lastCheckOk === false ? 'err' : p.lastCheckOk ? 'ok' : 'warn') + '">' + (p.lastCheckOk === false ? esc(p.lastError || 'fail') : p.lastCheckOk ? 'ok' : 'unchecked') + '</td><td>' + fmtBytes(p.usageBytes) + (p.quotaBytes ? ' / ' + fmtBytes(p.quotaBytes) : '') + '</td></tr>').join('') + '</table>';
}
async function loadSnapshots() {
  const r = await api('/api/snapshots?limit=15');
  $('snapshots').innerHTML = '<table><tr><th>id</th><th>created</th><th>status</th><th>components</th><th>size</th><th></th></tr>' +
    r.json.snapshots.map(m => '<tr data-snap="' + esc(m.id) + '"><td title="' + esc(m.id) + '">' + esc(m.id.slice(0, 14)) + '…</td><td>' + esc(m.createdAt.replace('T',' ').slice(0,16)) + '</td><td class="' + (m.status === 'complete' ? 'ok' : m.status === 'failed' ? 'err' : 'warn') + '">' + esc(m.status) + '</td><td>' + m.components.map(c => '<span class="badge">' + esc(c.id) + (c.status !== 'complete' ? ' ' + esc(c.status) : '') + '</span>').join(' ') + '</td><td>' + fmtBytes(m.totals?.plainBytes) + '</td><td><button class="protect-btn">protect</button></td></tr>').join('') + '</table>';
  // no inline onclick with interpolated ids - ids are never executable markup
  document.querySelectorAll('#snapshots .protect-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const tr = btn.closest('tr');
      if (tr) protect(tr.getAttribute('data-snap'));
    });
  });
}
async function loadJobs() {
  const r = await api('/api/jobs?limit=15');
  $('jobs').innerHTML = '<table><tr><th>kind</th><th>state</th><th>attempts</th><th>created</th><th>error</th></tr>' +
    r.json.jobs.map(j => '<tr><td>' + esc(j.kind) + '</td><td class="' + (j.state === 'succeeded' ? 'ok' : j.state === 'failed' ? 'err' : 'warn') + '">' + esc(j.state) + '</td><td>' + j.attempts + '/' + j.maxAttempts + '</td><td>' + esc(String(j.createdAt).replace('T',' ').slice(0,16)) + '</td><td title="' + esc(j.error || '') + '">' + esc((j.error || '').slice(0, 60)) + '</td></tr>').join('') + '</table>';
}
async function loadDrills() {
  const r = await api('/api/drills?limit=20');
  $('drills').innerHTML = '<table><tr><th>when</th><th>scenario</th><th>RPO</th><th>RTO</th><th>result</th></tr>' +
    r.json.drills.map(d => '<tr><td>' + esc(String(d.ran_at).replace('T',' ').slice(0,16)) + '</td><td>' + esc(d.scenario) + '</td><td>' + (d.rpo_seconds != null ? d.rpo_seconds + 's' : '-') + '</td><td>' + (d.rto_seconds != null ? Number(d.rto_seconds).toFixed(1) + 's' : '-') + '</td><td class="' + (d.result === 'success' ? 'ok' : 'warn') + '">' + esc(d.result) + '</td></tr>').join('') + '</table>';
}
async function loadEvents() {
  const r = await api('/api/events?limit=40');
  $('events').textContent = r.json.events.map(e => '[' + e.level + '] ' + e.at.slice(11, 19) + ' ' + e.scope + '/' + e.code + ' ' + e.message).join('\\n');
}
async function loadCaps() {
  const r = await api('/api/capabilities');
  $('caps').innerHTML = '<table><tr><th>engine</th><th>implemented</th><th>hot</th><th>consistent</th><th>incr</th><th>pitr</th></tr>' +
    r.json.adapters.map(a => '<tr><td>' + esc(a.label) + '</td><td class="' + (a.implemented ? 'ok' : 'warn') + '">' + (a.implemented ? 'yes' : 'registered') + '</td><td>' + esc(a.caps.hotBackup) + '</td><td>' + esc(a.caps.consistentSnapshot) + '</td><td>' + esc(a.caps.incremental) + '</td><td>' + esc(a.caps.pitr) + '</td></tr>').join('') + '</table>';
}
async function backupNow() { await api('/api/backups', { method: 'POST', body: JSON.stringify({ source: 'all' }) }); setTimeout(loadAll, 1500); }
async function gcNow() { await api('/api/gc', { method: 'POST' }); setTimeout(loadAll, 1500); }
async function verifyNow() { await api('/api/verify', { method: 'POST', body: JSON.stringify({}) }); setTimeout(loadAll, 1500); }
async function restore() {
  const dry = $('dryRun').checked;
  const r = await api('/api/restore', { method: 'POST', body: JSON.stringify({ snapshotId: $('snapId').value.trim(), dryRun: dry, components: 'all' }) });
  $('restoreOut').textContent = JSON.stringify(r, null, 2);
  setTimeout(loadAll, 2000);
}
async function protect(id) { await api('/api/snapshots/' + id + '/protect', { method: 'POST', body: JSON.stringify({ tag: 'important' }) }); loadSnapshots(); }
</script>
</body>
</html>`
}
