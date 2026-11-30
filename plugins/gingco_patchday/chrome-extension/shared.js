// Gemeinsam genutzt von background.js (importScripts) und batch.html.
// Datenquelle: T3 Watchdock (Plugin gingco_patchday), Ziel: Patchday Protokoll in OpenProject.
const OP = 'op.hub.gingco.de';
const DEF_NAMES = ['Siva', 'Anu BN'], DEF_WD = 'http://127.0.0.1:8787';
const getCfg = async () => {
  const c = Object.assign({ askTime: true, wd: DEF_WD, map: [], auto: false, sched: false, schedDay: 2, schedTime: '09:30', lastRun: 0 },
    await chrome.storage.local.get(['names', 'askTime', 'wd', 'map', 'auto', 'sched', 'schedDay', 'schedTime', 'lastRun']));
  if (!Array.isArray(c.names) || !c.names.length) c.names = DEF_NAMES;
  if (!Array.isArray(c.map)) c.map = [];               // [{domain: Produktiv-Domain der Website, name, op: OpenProject-Link}]
  c.wd = String(c.wd || DEF_WD).trim().replace(/\/+$/, '');
  return c;
};
// Schlüssel der Zuordnung: Produktiv-Domain, klein, ohne "www." (z. B. "https://www.die-region.de/" -> "die-region.de")
const normDomain = s => {
  s = String(s || '').trim().toLowerCase();
  if (/^https?:\/\//.test(s)) { try { s = new URL(s).hostname; } catch (e) { return ''; } }
  s = s.replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/^www\./, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) ? s : '';
};
// Zeitplan: Termin (Wochentag schedDay 0=So…6=Sa, Uhrzeit schedTime) nach (dir=1) bzw. zuletzt vor/gleich (dir=-1) Zeitpunkt from
const schedOcc = (c, from, dir) => {
  const [h, mi] = String(c.schedTime || '09:30').split(':').map(Number);
  const d = new Date(from); d.setHours(h, mi, 0, 0);
  d.setDate(d.getDate() + ((Number(c.schedDay) - d.getDay() + 7) % 7));   // Termin dieser Woche ab heute
  if (dir > 0 && d.getTime() <= from) d.setDate(d.getDate() + 7);
  if (dir < 0 && d.getTime() > from) d.setDate(d.getDate() - 7);
  return d.getTime();
};
const opEditUrl = op => op.trim().replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\/edit$/, '') + '/edit';

// Tab auf URL setzen und warten, bis die Seite geladen ist (max. 60 s); Ergebnis = tatsächliche URL (Login-Umleitung erkennbar)
const openWait = (tabId, url) => new Promise(res => {
  const l = (id, info, tab) => { if (id === tabId && info.status === 'complete') done(tab.url); };
  const done = u => { clearTimeout(to); chrome.tabs.onUpdated.removeListener(l); res(u || ''); };
  const to = setTimeout(() => done(''), 60000);
  chrome.tabs.onUpdated.addListener(l);
  chrome.tabs.update(tabId, { url }).catch(() => done(''));
});
const wdOrigin = wd => { const u = new URL(wd); return u.protocol + '//' + u.hostname + '/*'; };
// Brücke für den Button "Patchday" in T3 Watchdock: Skript auf der T3-Watchdock-Adresse registrieren (nur mit Zugriff)
async function syncBridge(wd) {
  await chrome.scripting.unregisterContentScripts({ ids: ['wd-bridge'] }).catch(() => {});
  const origin = wdOrigin(wd);
  const fixed = chrome.runtime.getManifest().content_scripts.flatMap(c => c.matches);
  if (fixed.includes(origin)) return true;              // Standard-Adresse: Brücke kommt aus manifest.json
  if (!(await chrome.permissions.contains({ origins: [origin] }))) return false;
  await chrome.scripting.registerContentScripts([{ id: 'wd-bridge', matches: [origin], js: ['wd-bridge.js'], runAt: 'document_idle' }]);
  return true;
}

// ---------- läuft im T3-Watchdock-Tab (MAIN world: gleiche Herkunft wie die App) ----------
// Update-Historie eines Projekts: per Domain ("Alle ausführen"), per Projekt-ID (Button) oder Projekt der geöffneten Projektseite (#/p/<id>)
async function readWD(id, domain) {
  id = id || decodeURIComponent((location.hash.match(/^#\/p\/([^/]+)/) || [])[1] || '');
  if (!id && !domain) return { error: 'Bitte auf der Projektseite in T3 Watchdock starten.' };
  try {
    const r = await fetch('/api/plugins/gingco_patchday/data?refresh=1&' + (domain ? 'domain=' + encodeURIComponent(domain) : 'project=' + encodeURIComponent(id)));
    const d = await r.json().catch(() => ({ error: 'Keine T3-Watchdock-Seite (HTTP ' + r.status + ').' }));
    if (r.status === 404) return { error: 'Plugin "gingco_patchday" ist in T3 Watchdock nicht aktiviert (config.json).' };
    return r.ok ? d : { error: d.error || 'HTTP ' + r.status };
  } catch (e) { return { error: 'T3 Watchdock nicht erreichbar: ' + e.message }; }
}
// Alle Projekte (id, name) – für die Projektliste in den Einstellungen
async function listWD() {
  try {
    const r = await fetch('/api/plugins/gingco_patchday/projects');
    const d = await r.json();
    return r.ok ? d : { error: d.error || 'HTTP ' + r.status };
  } catch (e) { return { error: 'T3 Watchdock nicht erreichbar: ' + e.message }; }
}
// ---------- läuft auf OpenProject (MAIN world, braucht ckeditorInstance) ----------
// o.step = "[3/12] " im Lauf "Alle ausführen": Präfix in Dialogen, Rückgabe = Ergebnis für die Fortschrittsseite
// o.auto = Automatik: keine Dialoge (Uhrzeit automatisch, "Keine Updates gefunden" ohne Rückfrage, Speichern ohne Bestätigung, fremde Seite = überspringen)
async function writeOP(data, cfg, o = {}) {
  const S = o.step || '';
  const pad = n => String(n).padStart(2, '0');
  let ed = null;
  for (let i = 0; i < 60 && !ed; i++) {               // bis 30 s auf den Editor warten
    ed = (document.querySelector('.ck-editor__editable') || {}).ckeditorInstance || null;
    if (!ed) await new Promise(r => setTimeout(r, 500));
  }
  if (!ed) { if (!o.auto) alert(S + 'Editor nicht gefunden. Bitte in T3 Watchdock erneut starten.'); return 'noeditor'; }

  const pageKey = 'pd_site_' + location.pathname.replace(/\/edit$/, '');
  const prev = localStorage.getItem(pageKey);
  if (prev && prev !== data.site) {
    if (o.auto) return { res: 'mismatch', info: prev };   // Automatik: nie in ein fremdes Protokoll schreiben
    if (!confirm(S + 'ACHTUNG: Diese Seite wurde bisher für ' + prev +
      ' verwendet, jetzt kommen die Daten von ' + data.site + '.\nTrotzdem fortfahren?')) return 'cancel';
  }

  const doc = new DOMParser().parseFromString('<div id="r">' + ed.getData() + '</div>', 'text/html');
  const root = doc.getElementById('r');
  const tbl = [...root.querySelectorAll('table')].find(t => /Datum/i.test((t.rows[0] || {}).textContent || '')) || root.querySelector('table');
  let tbody = tbl ? (tbl.tBodies[0] || tbl.appendChild(doc.createElement('tbody'))) : null;
  const cellTxt = r => r.cells[0] ? r.cells[0].textContent.trim() : '';
  const iso = s => {
    let m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return m[1] + '-' + pad(m[2]) + '-' + pad(m[3]);
    m = s.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/);
    return m ? m[3] + '-' + pad(m[2]) + '-' + pad(m[1]) : '';
  };
  const exRows = tbl ? [...tbl.rows] : [];

  // Abgleich: neue Daten -> neue Zeile; vorhandene Daten -> nur fehlende Updates ergänzen
  const byD = new Map();
  exRows.forEach(r => { const x = iso(cellTxt(r)); if (x) { if (!byD.has(x)) byD.set(x, []); byD.get(x).push(r); } });
  const dash = v => !v || v === '–' || v === '-';
  const rxE = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const B = '(^|[^a-z0-9_.-])', E = '($|[^a-z0-9_.-])';
  const lns = r => {
    const c = r.cells[1]; if (!c) return [];
    return c.innerHTML.replace(/<br\s*\/?>|<\/(p|li|div)>/gi, '\n').replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').toLowerCase().split('\n');
  };
  const has = (ls, i) => {
    const k = new RegExp(B + rxE(String(i.server ? i.name : i.key).toLowerCase()) + E);
    const v = dash(i.n) ? i.o : i.n;
    const vr = dash(v) ? null : new RegExp(B + 'v?' + rxE(String(v).toLowerCase()) + E);
    return ls.some(l => k.test(l) && (!vr || vr.test(l)));
  };
  const neu = [], add = [];
  for (const g of data.groups) {
    const rs = byD.get(g.d);
    if (!rs) { neu.push(g); continue; }
    const miss = g.items.filter(i => !has(rs.flatMap(lns), i));
    if (miss.length) add.push({ g: { ...g, items: miss }, r: rs[0] });
  }
  const legacy = exRows.some(r => /^\d{1,2}\.\d{1,2}\.\d{4}/.test(cellTxt(r)));
  const fmtD = d => legacy ? d.split('-').reverse().join('.') : d;

  // Uhrzeit: 09:00–12:00 / 13:00–17:00; gleicher Tag -> fortlaufend nach der letzten Website
  const W = [[540, 720], [780, 1020]];
  const toT = m => pad(Math.floor(m / 60)) + ':' + pad(m % 60);
  const toM = t => { const a = t.split(':').map(Number); return a[0] * 60 + a[1]; };
  const ri = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
  const fresh = () => {
    const tot = W.reduce((s, w) => s + w[1] - w[0], 0);
    let x = Math.floor(Math.random() * tot);
    for (const w of W) { const l = w[1] - w[0]; if (x < l) return w[0] + x; x -= l; }
    return W[0][0];
  };
  const rnd = d => {
    const last = localStorage.getItem('pd_t_' + d);
    if (last) {
      let m = toM(last) + ri(8, 25);
      if (m > W[0][1] && m < W[1][0]) m = W[1][0] + ri(0, 15);
      if (m <= W[1][1]) return toT(m);
    }
    return toT(fresh());
  };
  const now = new Date();
  const today = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  const nowT = pad(now.getHours()) + ':' + pad(now.getMinutes());

  // Nichts Neues: nach Zustimmung eine Zeile "Keine Updates gefunden" für heute anlegen (nur wenn heute noch keine Zeile existiert)
  const NONE = 'Keine Updates gefunden';
  if (!neu.length && !add.length) {
    const msg = data.site + ': ' + (data.cnt ? 'Keine neuen Einträge, alles ist schon im Protokoll.' : 'Keine Einträge in der Update-Historie gefunden.');
    if (byD.has(today)) { if (!S) alert(msg); return 'nothing'; }
    if (!o.auto && !confirm(S + msg + '\n\nZeile "' + NONE + '" für ' + fmtD(today) + ' ' + nowT + ' eintragen?')) return 'cancel';
    neu.push({ d: today, items: [], none: true });
  }
  const times = {};
  const od = neu.filter(g => g.d !== today).map(g => g.d);
  if (od.length) {
    let parts = [''];
    if (cfg.askTime && !o.auto) {
      const inp = prompt(S + data.site + ': Uhrzeit (HH:MM) für diese Daten, in dieser Reihenfolge, mit Komma getrennt:\n' + od.map(fmtD).join(', ') +
        '\n\nBeispiel: 14:30, 09:15\nNur eine Zeit = für alle Daten. Leer = automatisch 09:00-17:00 (ohne Mittagspause 12-13 Uhr, gleicher Tag: fortlaufend nach der letzten Website)', '');
      if (inp === null) return 'cancel';
      parts = inp.split(',').map(x => x.trim());
      if (parts.some(x => x && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(x))) { alert('Ungültige Uhrzeit. Bitte HH:MM verwenden, z. B. 09:30.'); return 'error'; }
      if (parts.length > 1 && parts.length !== od.length) { alert('Anzahl der Zeiten (' + parts.length + ') passt nicht zur Anzahl der Daten (' + od.length + ').'); return 'error'; }
    }
    od.forEach((d, i) => { const v = parts.length === 1 ? parts[0] : parts[i]; times[d] = v ? (v.length === 4 ? '0' + v : v) : rnd(d); });
  }
  const tOf = g => g.d === today ? nowT : times[g.d];

  // Ausführung: ausgeglichen verteilen – wer im Protokoll bisher seltener eingetragen ist, kommt zuerst (Gleichstand = zufällig)
  const use = {};
  cfg.names.forEach(n => { use[n] = exRows.filter(r => r.cells[2] && r.cells[2].textContent.trim().toLowerCase() === n.toLowerCase()).length; });
  const pick = () => {
    const min = Math.min(...cfg.names.map(n => use[n]));
    const c = cfg.names.filter(n => use[n] === min);
    const n = c[Math.floor(Math.random() * c.length)];
    use[n]++;
    return n;
  };
  neu.forEach(g => { g.who = pick(); });

  const esc = x => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const line = i => {
    const core = i.key === 'typo3';
    if (i.server) return i.name + ': ' + i.o + (legacy ? ' -> ' : ' to ') + i.n;   // PHP, MySQL, nginx
    if (legacy) {
      const k = core ? 'TYPO3 Core' : i.key;
      if (dash(i.o)) return k + ': neu installiert (' + i.n + ')';
      if (dash(i.n)) return k + ': entfernt (' + i.o + ')';
      return k + ': ' + i.o + ' -> ' + i.n;
    }
    return (core ? 'TYPO3' : i.name + ' (' + i.key + ')') + ' : ' + i.o + ' to ' + i.n;
  };
  // "Update TYPO3 Core:", "Update TYPO3 Core & Plugins:", "Update Plugins & Server:", "Update TYPO3 Core, Plugins & Server:"
  const headOf = (c, o, sv) => {
    const w = [c && 'TYPO3 Core', o && 'Plugins', sv && 'Server'].filter(Boolean);
    return 'Update ' + (w.length > 1 ? w.slice(0, -1).join(', ') + ' & ' + w[w.length - 1] : w[0] || 'Plugins') + ':';
  };
  const kinds = g => [g.items.some(i => i.key === 'typo3'), g.items.some(i => i.key !== 'typo3' && !i.server), g.items.some(i => i.server)];
  const head = g => legacy || kinds(g)[2] ? headOf(...kinds(g)) : 'Update Extensions:';
  const mk = g => {
    const tr = doc.createElement('tr');
    tr.innerHTML = '<td>' + fmtD(g.d) + ' ' + tOf(g) + '</td><td>' + (g.none ? '<p>' + NONE + '</p>' : '<p>' + head(g) + '</p><ul>' +
      g.items.map(i => '<li>' + esc(line(i)) + '</li>').join('') + '</ul>') + '</td><td>' + esc(g.who) + '</td><td>&nbsp;</td>';
    return tr;
  };
  if (!tbody) {
    const w = doc.createElement('div');
    w.innerHTML = '<h2><strong>Übersicht aller vorgenommenen Updates/Patches</strong></h2><figure class="table"><table><thead><tr><th>Datum / Uhrzeit</th><th>Was wurde vorgenommen</th><th>Ausführung</th><th>Anmerkung</th></tr></thead><tbody></tbody></table></figure>';
    root.prepend(...w.childNodes);
    tbody = root.querySelector('tbody');
  }
  for (const g of neu) {
    const tr = mk(g);
    const before = [...tbody.rows].find(r => { const x = iso(cellTxt(r)); return x && x < g.d; });
    if (before) tbody.insertBefore(tr, before); else tbody.appendChild(tr);
  }
  for (const a of add) {
    let c = a.r.cells[1];
    if (!c) { while (a.r.cells.length < 2) a.r.appendChild(doc.createElement('td')); c = a.r.cells[1]; }
    const uls = c.querySelectorAll('ul');
    let ul = uls[uls.length - 1];
    if (!ul) { ul = doc.createElement('ul'); c.appendChild(ul); }
    for (const i of a.g.items) { const li = doc.createElement('li'); li.textContent = line(i); ul.appendChild(li); }
    const p = c.querySelector('p');
    if (p && p.textContent.trim() === NONE) p.textContent = head(a.g); // später doch Updates am selben Tag
    else if (p && /^Update ((TYPO3 Core|Plugins|Server)(, | & )?)+:$/.test(p.textContent.trim())) {
      const t = p.textContent, [c, o, sv] = kinds(a.g);
      p.textContent = headOf(/Core/.test(t) || c, /Plugins/.test(t) || o, /Server/.test(t) || sv);
    }
  }
  const info = neu.map(g => fmtD(g.d) + ' ' + tOf(g) + ' – ' + g.who + ' (' + (g.none ? NONE : g.items.length + ' Updates') + ')')
    .concat(add.map(a => cellTxt(a.r) + ' (+' + a.g.items.length + ' Updates)')).join('; ');
  if (!o.auto && !confirm(S + 'Website: ' + data.site + '\nOpenProject: ' + location.pathname.replace(/\/edit$/, '') +
      '\n\nNeue Zeilen: ' + neu.length + '\n' + neu.map(g => fmtD(g.d) + ' ' + tOf(g) + ' – ' + g.who + ' (' + (g.none ? NONE : g.items.length + ' Updates') + ')').join('\n') +
      (add.length ? '\n\nErgänzte Zeilen: ' + add.length + '\n' + add.map(a => cellTxt(a.r) + ' (+' + a.g.items.length + ' Updates)').join('\n') : '') +
      '\n\nSpeichern?')) return 'cancel';
  ed.setData(root.innerHTML);
  localStorage.setItem(pageKey, data.site);
  for (const g of neu) { const k = 'pd_t_' + g.d, o = localStorage.getItem(k), t = tOf(g); if (!o || toM(t) > toM(o)) localStorage.setItem(k, t); }
  const lim = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
  Object.keys(localStorage).filter(k => k.startsWith('pd_t_') && k.slice(5) < lim).forEach(k => localStorage.removeItem(k));
  const b = [...document.querySelectorAll('button,input[type=submit]')].find(x => /^\s*(Save|Speichern)\s*$/.test(x.innerText || x.value));
  if (!b) { if (!o.auto) alert(S + 'Inhalt eingefügt, bitte selbst speichern.'); return 'manual'; }
  setTimeout(() => b.click(), 50); // erst Ergebnis zurückgeben, dann Seitenwechsel durch Speichern
  return { res: 'saved', info };
}
