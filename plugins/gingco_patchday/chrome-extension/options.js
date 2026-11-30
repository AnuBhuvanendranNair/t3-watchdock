const $ = id => document.getElementById(id);
// Zuordnung: Projekt in T3 Watchdock (Name, Projekt-ID) -> OpenProject-Link (Patchday Protokoll)
const row = (m = {}) => {
  const tr = document.createElement('tr');
  tr.innerHTML = '<td><input class="inc" type="checkbox" title="In „Alle ausführen“ einbeziehen"></td><td><input class="domain" placeholder="beispiel.de"></td><td><input class="name"></td><td><input class="op" type="url"></td><td><button class="del" title="Entfernen">✕</button></td>';
  tr.querySelector('.domain').value = m.domain || ''; tr.querySelector('.name').value = m.name || ''; tr.querySelector('.op').value = m.op || '';
  tr.querySelector('.inc').checked = !m.skip;                 // fehlt = einbezogen (abwärtskompatibel)
  tr.querySelector('.del').onclick = () => tr.remove();
  $('map').appendChild(tr);
};
const readMap = () => [...$('map').rows].map(r => {
  const m = { domain: normDomain(r.querySelector('.domain').value) || r.querySelector('.domain').value.trim(),
    name: r.querySelector('.name').value.trim(), op: r.querySelector('.op').value.trim() };
  if (!r.querySelector('.inc').checked) m.skip = true;      // bei "Alle ausführen" überspringen
  return m;
});
const askAccess = wd => chrome.permissions.request({ origins: [wdOrigin(wd)] }).catch(() => false);
const wdValue = () => ($('wd').value.trim() || DEF_WD).replace(/\/+$/, '');

const DAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
const showNext = () => chrome.storage.local.get(['sched', 'schedDay', 'schedTime'], c => {
  $('next').textContent = c.sched ? 'Nächster Lauf: ' + new Date(schedOcc(c, Date.now(), 1)).toLocaleString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
});
chrome.storage.local.get(['names', 'askTime', 'wd', 'map', 'auto', 'sched', 'schedDay', 'schedTime'], c => {
  $('auto').checked = !!c.auto;
  $('sched').checked = !!c.sched;
  $('schedDay').value = String(c.schedDay ?? 2);
  $('schedTime').value = c.schedTime || '09:30';
  showNext();
  $('names').value = ((c.names && c.names.length) ? c.names : DEF_NAMES).join(', ');
  $('askTime').checked = c.askTime !== false;
  $('wd').value = c.wd || DEF_WD;
  (c.map || []).forEach(row);
  if (!(c.map || []).length) row();
});
$('addRow').onclick = () => row();
$('save').onclick = async () => {
  const names = $('names').value.split(',').map(x => x.trim()).filter(Boolean);
  const wd = wdValue();
  try { new URL(wd); } catch (e) { return flash('Ungültige T3-Watchdock-Adresse.'); }
  // Zugriff auf T3 Watchdock für "Alle ausführen" und "Projekte laden" (Klick auf das Symbol braucht ihn nicht)
  const ok = await askAccess(wd);
  await syncBridge(wd).catch(() => {});                 // Button "Patchday" in T3 Watchdock
  const map = readMap().filter(m => m.op);                // Zeilen ohne Link werden nicht gespeichert
  const bad = map.filter(m => !normDomain(m.domain));
  if (bad.length) return flash('Ungültige Domain: ' + bad.map(m => m.domain || m.name || '(leer)').join(', '));
  const dup = map.map(m => m.domain).filter((d, i, a) => a.indexOf(d) !== i);
  if (dup.length) return flash('Domain doppelt: ' + [...new Set(dup)].join(', '));
  const schedTime = /^([01]\d|2[0-3]):[0-5]\d$/.test($('schedTime').value) ? $('schedTime').value : '09:30';
  const late = $('sched').checked && (schedTime < '09:00' || schedTime > '17:00') ? ' Hinweis: Zeitplan außerhalb 09:00–17:00.' : '';
  chrome.storage.local.set({ names, askTime: $('askTime').checked, wd, map, auto: $('auto').checked,
    sched: $('sched').checked, schedDay: Number($('schedDay').value), schedTime }, () => {
    showNext();
    flash((ok ? 'Gespeichert.' : 'Gespeichert – ohne Zugriff auf T3 Watchdock funktionieren „Alle ausführen“ und „Projekte laden“ nicht.') + late);
  });
};
// Projekte aus T3 Watchdock laden: fehlende Projekte als Zeilen ergänzen (vorhandene Links bleiben)
$('loadProjects').onclick = async () => {
  const wd = wdValue();
  try { new URL(wd); } catch (e) { return flash('Ungültige T3-Watchdock-Adresse.'); }
  if (!(await askAccess(wd))) return flash('Kein Zugriff auf ' + wd + '.');
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
  let list;
  try {
    await openWait(tab.id, wd + '/');
    list = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: listWD, world: 'MAIN' }).then(r => r[0] && r[0].result);
  } catch (e) { list = { error: e.message }; }
  chrome.tabs.remove(tab.id).catch(() => {});
  if (!Array.isArray(list)) return flash('Fehler: ' + ((list && list.error) || 'T3 Watchdock nicht lesbar'));
  const cur = readMap(), have = new Set(cur.map(m => m.domain));
  $('map').innerHTML = '';
  cur.filter(m => m.domain || m.op || m.name).forEach(row);
  const add = list.filter(p => p.domain && !have.has(p.domain));
  add.forEach(p => row({ domain: p.domain, name: p.name }));
  if (!$('map').rows.length) row();
  flash(add.length + ' Projekt(e) ergänzt – Links eintragen und „Speichern“ klicken.');
};

// ---------- CSV Export / Import (Spalten: Typ;Website/Wert;Projekt;OpenProject-Link;Alle ausführen) ----------
// Zuordnung: Website/Wert = Produktiv-Domain, Projekt = Name (nur zur Info). Zeilen aus 1.x: übernommen, wenn die Website eine Domain ist.
const CSV_HEAD = ['Typ', 'Website/Wert', 'Projekt', 'OpenProject-Link', 'Alle ausführen']; // alte CSV ohne 5. Spalte = alle einbezogen
const csvCell = v => /[";\r\n]/.test(v = String(v ?? '')) ? '"' + v.replace(/"/g, '""') + '"' : v;
const csvParse = (txt, sep) => { // RFC 4180, Anführungszeichen und Zeilenumbrüche in Feldern erlaubt
  const out = []; let row = [], f = '', q = false;
  for (let i = 0; i < txt.length; i++) {
    const ch = txt[i];
    if (q) { if (ch === '"') { if (txt[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; }
    else if (ch === '"') q = true;
    else if (ch === sep) { row.push(f); f = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && txt[i + 1] === '\n') i++; row.push(f); out.push(row); row = []; f = ''; }
    else f += ch;
  }
  if (f || row.length) { row.push(f); out.push(row); }
  return out.filter(r => r.some(c => c.trim()));
};
const flash = t => { $('msg').textContent = t; setTimeout(() => $('msg').textContent = '', 4000); };
$('exportCsv').onclick = () => {
  const rows = [CSV_HEAD, ['Ausführung', $('names').value.trim(), '', '', ''], ['Uhrzeit abfragen', $('askTime').checked ? 'ja' : 'nein', '', '', ''],
    ['T3 Watchdock', $('wd').value.trim(), '', '', ''], ['Automatik', $('auto').checked ? 'ja' : 'nein', '', '', ''],
    ['Zeitplan', $('sched').checked ? DAYS[$('schedDay').value] + ' ' + $('schedTime').value : 'aus', '', '', '']];
  for (const m of readMap()) if (m.domain || m.op) rows.push(['Zuordnung', m.domain, m.name, m.op, m.skip ? 'nein' : 'ja']);
  const blob = new Blob(['﻿' + rows.map(r => r.map(csvCell).join(';')).join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = 'patchday-einstellungen-' + new Date().toISOString().slice(0, 10) + '.csv';
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('importCsv').onclick = () => $('csvFile').click();
$('csvFile').onchange = async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  const txt = (await file.text()).replace(/^﻿/, '');
  const first = txt.split(/\r?\n/, 1)[0];
  const rows = csvParse(txt, (first.match(/;/g) || []).length >= (first.match(/,/g) || []).length ? ';' : ',');
  if (!rows.length || rows[0][0].trim() !== CSV_HEAD[0]) return flash('Ungültige CSV: Kopfzeile „' + CSV_HEAD.join(';') + '“ erwartet.');
  const map = []; let skipped = 0;
  for (const [typ = '', v = '', name = '', op = '', inc = ''] of rows.slice(1)) {
    const t = typ.trim().toLowerCase();
    if (t === 'ausführung') $('names').value = v.trim();
    else if (t === 'uhrzeit abfragen') $('askTime').checked = /^(ja|true|1|x)$/i.test(v.trim());
    else if (t === 't3 watchdock') $('wd').value = v.trim();
    else if (t === 'automatik') $('auto').checked = /^(ja|true|1|x)$/i.test(v.trim());
    else if (t === 'zeitplan') {   // "Di 09:30" oder "aus"
      const z = v.trim().match(/^(So|Mo|Di|Mi|Do|Fr|Sa)\s+(\d{1,2}:\d{2})$/i);
      $('sched').checked = !!z;
      if (z) { $('schedDay').value = String(DAYS.findIndex(x => x.toLowerCase() === z[1].toLowerCase())); $('schedTime').value = z[2].padStart(5, '0'); }
    }
    else if (t === 'zuordnung') { const d = normDomain(v); if (!d) skipped++; else map.push({ domain: d, name: /^\d*$/.test(name.trim()) ? '' : name.trim(), op: op.trim(), ...(/^(nein|false|0|no)$/i.test(inc.trim()) ? { skip: true } : {}) }); }
  }
  $('map').innerHTML = '';
  map.forEach(row); if (!map.length) row();
  flash(map.length + ' Zuordnung(en) importiert – bitte „Speichern“ klicken.' + (skipped ? ' ' + skipped + ' Zeile(n) ohne gültige Domain ignoriert.' : ''));
};
