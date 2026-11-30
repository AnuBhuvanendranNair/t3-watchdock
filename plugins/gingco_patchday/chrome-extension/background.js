// Patchday 2.0 – Ein Klick auf der Projektseite in T3 Watchdock: Daten lesen -> OpenProject öffnen -> automatisch eintragen.
// Chrome: Service Worker lädt shared.js hier; Firefox: Hintergrundskript, shared.js kommt über manifest.json (background.scripts)
if (typeof importScripts === 'function') importScripts('shared.js'); // OP, getCfg, opEditUrl, readWD, writeOP, syncBridge
const LS = chrome.storage.local, SS = chrome.storage.session;
const run = (tabId, func, args = [], world = 'ISOLATED') =>
  chrome.scripting.executeScript({ target: { tabId }, func, args, world }).then(r => r[0] && r[0].result).catch(e => { run.err = e.message; console.warn('Patchday:', e.message); return null; });
// Eingabedialog im Tab; null = Abbrechen. Kann der Dialog nicht gezeigt werden -> Fehler (nicht still als Abbrechen werten)
const ask = async (tabId, msg, def = '') => {
  run.err = '';
  const r = await run(tabId, (m, d) => prompt(m, d), [msg, def]);
  if (r === null && run.err) throw new Error('Eingabedialog nicht möglich: ' + run.err);
  return r;
};
const log = (...a) => console.log('[Patchday]', ...a);
const say = (tabId, msg) => run(tabId, m => alert(m), [msg]);
const hostOf = u => { try { return new URL(u).host; } catch (e) { return ''; } };
const PK = id => 'p' + id;

// Rechtsklick auf das Symbol -> "Alle ausführen" (Fortschrittsseite steuert den Lauf)
chrome.runtime.onInstalled.addListener(async () => {
  chrome.contextMenus.create({ id: 'all', title: 'Alle ausführen', contexts: ['action'] });
  syncBridge((await getCfg()).wd).catch(() => {});      // Button "Patchday" in T3 Watchdock (nach Update/Reload neu registrieren)
  syncAlarm(false);
});
chrome.contextMenus.onClicked.addListener(i => { if (i.menuItemId === 'all') openBatch(''); });

// ---------- Zeitplan: "Alle ausführen" wöchentlich (Einstellungen: sched, schedDay, schedTime) ----------
const BATCH = chrome.runtime.getURL('batch.html');
// Nie zwei Läufe gleichzeitig: offene Fortschrittsseite = läuft bereits
const openBatch = async q => {
  const open = (await chrome.tabs.query({})).find(t => (t.url || '').startsWith(BATCH));
  if (open) { chrome.tabs.update(open.id, { active: true }); chrome.windows.update(open.windowId, { focused: true }); return false; }
  await chrome.tabs.create({ url: 'batch.html' + q, active: true });
  return true;
};
const startScheduled = async () => {
  log('Zeitplan: Start');
  if (await openBatch('?sched=1')) await LS.set({ lastRun: Date.now() });
  syncAlarm(false);
};
// Nächsten Termin setzen (einmaliger Alarm je Woche = Sommer-/Winterzeit korrekt).
// catchUp (Chrome-Start): Termin heute verpasst (Chrome aus) und max. 12 h her -> jetzt nachholen
async function syncAlarm(catchUp) {
  await chrome.alarms.clear('patchday');
  const c = await getCfg(), now = Date.now();
  if (!c.sched) return;
  const prev = schedOcc(c, now, -1);
  if (catchUp && (c.lastRun || 0) < prev && now - prev < 12 * 36e5) return startScheduled();
  const when = schedOcc(c, now, 1);
  chrome.alarms.create('patchday', { when });
  log('Zeitplan: nächster Lauf', new Date(when).toLocaleString());
}
chrome.alarms.onAlarm.addListener(a => {
  if (a.name !== 'patchday') return;
  if (Date.now() - a.scheduledTime > 12 * 36e5) return syncAlarm(false);   // z. B. Rechner lange im Ruhezustand: nicht nachts nachholen
  startScheduled();
});
chrome.runtime.onStartup.addListener(() => syncAlarm(true));
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ['sched', 'schedDay', 'schedTime'].some(k => k in ch)) syncAlarm(false);
});

// Button "Patchday" auf der Projektseite in T3 Watchdock (über wd-bridge.js) = Klick auf das Symbol
// Klick sofort bestätigen (der Lauf kann Minuten dauern: Dialoge); Ergebnis danach per Nachricht an die Seite (Meldung)
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!(msg && msg.type === 'run' && sender.tab)) return;
  const tabId = sender.tab.id, back = r => chrome.tabs.sendMessage(tabId, { type: 'patchday:status', ...r }).catch(() => {});
  log('Button', sender.tab.url, msg.project);
  reply({ started: true });
  start(sender.tab, msg.project).then(r => { log('Ende:', r); if (r) back({ msg: 'Patchday: ' + r }); },
    e => { log('Fehler:', e.message); back({ error: 'Patchday: ' + e.message }); });
});
chrome.action.onClicked.addListener(tab => start(tab));

async function start(tab, project) {
  const host = hostOf(tab.url);
  if (host === OP) { // Fallback: manueller Klick auf OpenProject, falls Auto-Start nicht lief
    const p = (await SS.get(PK(tab.id)))[PK(tab.id)];
    if (!p) return say(tab.id, 'Bitte auf der Projektseite in T3 Watchdock starten.');
    await SS.remove(PK(tab.id));
    return run(tab.id, writeOP, [p.data, p.cfg], 'MAIN');
  }
  if (!/^https?:/.test(tab.url || '')) return 'Seite nicht lesbar (' + (tab.url || 'keine URL – Website-Zugriff prüfen') + ')'; // z. B. chrome://-Seiten

  const d = await run(tab.id, readWD, [project || ''], 'MAIN');
  log('Daten:', d);
  if (d === null) throw new Error('Die Erweiterung kann diese Seite nicht lesen (' + (run.err || 'kein Zugriff') + '). Website-Zugriff der Erweiterung in chrome://extensions prüfen.');      // Projektseite in T3 Watchdock (#/p/<id>)
  if (!d || d.error) return say(tab.id, (d && d.error) || 'Fehler beim Lesen aus T3 Watchdock.');
  const cfg = await getCfg();
  if (!d.domain) return say(tab.id, 'Projekt ' + d.site + ': keine Produktiv-URL (t3monitor) in T3 Watchdock – Zuordnung nicht möglich.');
  const m = cfg.map.find(x => normDomain(x.domain) === d.domain);
  let op = m && m.op;
  if (!op) {   // noch keine Zuordnung: einmal fragen und in den Einstellungen speichern
    op = await ask(tab.id, 'Website: ' + d.domain + ' (' + d.site + ')\n' + d.cnt + ' Einträge an ' + d.groups.length +
      ' Tagen.\n\nKeine Zuordnung in den Einstellungen. OpenProject-Link (Patchday Protokoll):', '');
    if (!op || !op.trim()) return 'abgebrochen (kein OpenProject-Link).';
    op = op.trim();
    if (m) m.op = op; else cfg.map.push({ domain: d.domain, name: d.site, op });
    await LS.set({ map: cfg.map });
  }
  // Wer führt aus? Eingabe = diese Person(en); leer = Namen aus den Einstellungen (ausgeglichen verteilt)
  const who = await ask(tab.id, 'Ausführung: Wer führt aus?\nMehrere Namen mit Komma trennen.\nLeer lassen = aus Einstellungen: ' + cfg.names.join(', '), '');
  if (who === null) return 'abgebrochen.';
  const names = who.split(',').map(x => x.trim()).filter(Boolean);
  if (names.length) cfg.names = names;
  const url = opEditUrl(op);
  // OpenProject in neuem Tab direkt neben T3 Watchdock öffnen; Daten vor dem Laden ablegen, damit der Auto-Start sie sicher findet
  const nt = (await chrome.tabs.create({ url: 'about:blank', windowId: tab.windowId, index: tab.index + 1, openerTabId: tab.id, active: true })).id;
  // Website-Name im Protokoll = Domain (wie T3Monitor in 1.x) -> kein Warnhinweis auf bestehenden Seiten
  await SS.set({ [PK(nt)]: { data: { ...d, site: d.domain }, cfg: { names: cfg.names, askTime: cfg.askTime }, url, ts: Date.now() } });
  chrome.tabs.update(nt, { url });
  log('OpenProject:', url);
  return '';
}

// Sobald die OpenProject-Bearbeitungsseite geladen ist: automatisch eintragen (genau einmal).
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete' || hostOf(tab.url) !== OP) return;
  const p = (await SS.get(PK(tabId)))[PK(tabId)];
  if (!p) return;
  if (Date.now() - p.ts > 600000) return SS.remove(PK(tabId));        // älter als 10 Min. -> verwerfen
  if (tab.url.split(/[?#]/)[0].replace(/\/+$/, '') !== p.url) return;  // z. B. Login-Seite -> warten
  await SS.remove(PK(tabId));                                          // vor dem Start entfernen = kein Doppel-Eintrag
  run(tabId, writeOP, [p.data, p.cfg], 'MAIN');
});
chrome.tabs.onRemoved.addListener(id => SS.remove(PK(id)));

