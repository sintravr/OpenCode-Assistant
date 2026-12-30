/* OpenCode-Assistant — Electron main process
 * Live voice + screen assistant that projects your active OpenCode chat (DeepSeek 4.1).
 * "Madara" wakes it, conversation stays live until you say stop, it can see the screen on demand,
 * and it is a real-time, token-free mirror of the OpenCode session you are viewing.
 */
const { app, BrowserWindow, ipcMain, desktopCapturer, screen, Menu, shell, Tray, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { pathToFileURL } = require('url');
const http = require('http');
const https = require('https');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.setName('OpenCode-Assistant');
app.setAppUserModelId('com.opencodeassistant.app');

const APP_DIR = __dirname;
const USER_DIR = app.getPath('userData');
const LOG_DIR = path.join(USER_DIR, 'logs');
const SETTINGS_FILE = path.join(USER_DIR, 'settings.json');
const OS_TMP = path.join(os.tmpdir(), 'opencode-assistant');
const PW_FILE = path.join(os.homedir(), '.config', 'opencode', 'service.json');
const CLI_CANDIDATES = [
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'ai.opencode.desktop', 'opencode-cli.exe'),
  'opencode-cli.exe',
  'opencode',
];

for (const d of [USER_DIR, LOG_DIR, OS_TMP]) {
  try { fs.mkdirSync(d, { recursive: true }); } catch (e) {}
}

function scrubLog(text) {
  // never write credentials to the log (OpenCode basic-auth user:password, Basic <base64>, password fields)
  return String(text)
    .replace(/(opencode:)[^\s"'\\]+/gi, '$1***')
    .replace(/Basic\s+[A-Za-z0-9+/=]{8,}/g, 'Basic ***')
    .replace(/("password"\s*:\s*")[^"]*(")/gi, '$1***$2')
    .replace(/(authorization["':\s=]+)[^\s"',}]+/gi, '$1***');
}

function logLine(...args) {
  try {
    const msg = args.map((a) => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    fs.appendFileSync(path.join(LOG_DIR, 'main.log'), `[${new Date().toISOString()}] ${scrubLog(msg)}\n`);
  } catch (e) {}
}

function startupHousekeeping() {
  for (const name of ['main.log', 'engine.log']) {
    try {
      const p = path.join(LOG_DIR, name);
      if (fs.existsSync(p) && fs.statSync(p).size > 2 * 1024 * 1024) {
        const old = p + '.old';
        try { fs.unlinkSync(old); } catch (e) {}
        fs.renameSync(p, old);
      }
    } catch (e) {}
  }
  // privacy: a leftover live screen frame from the last run is never kept
  try { fs.unlinkSync(path.join(OS_TMP, 'live-screen.png')); } catch (e) {}
  try {
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const f of fs.readdirSync(OS_TMP)) {
      const p = path.join(OS_TMP, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch (e) {}
    }
  } catch (e) {}
}

// ------------------------------------------------------------------ settings
const DEFAULTS = {
  voice: 'k_am_fenrir',   // built-in Kokoro voice (local, natural, no warm-up)
  rate: '+0%',
  pitch: '-10Hz',
  wakeEnabled: true,
  screenEnabled: false,
  speakEnabled: true,
  muted: false,
  workspace: '',   // '' = <user>\Documents of whoever runs it (portable across PCs)
  modelId: 'deepseek-v4.1-flash',
  providerId: 'opencode-go',
  variant: 'high',
  window: null,
  overlay: null,         // {x, y} remembered overlay position
  micGain: 1.0,          // microphone gain multiplier (0.5 .. 3)
  micDeviceId: '',       // preferred input device id ('' = system default)
  screenDisplayId: '',   // display to share ('' = primary)
  overlayEnabled: true,  // show the floating pill overlay (can be toggled off with the top-bar button)
};
let settings = { ...DEFAULTS };
const workspaceDir = () => settings.workspace || path.join(os.homedir(), 'Documents');

function migrateLegacyUserData() {
  // The app was called "Deepseek-Assistant" before -> its settings lived in %APPDATA%\Deepseek-Assistant.
  try {
    if (!fs.existsSync(SETTINGS_FILE)) {
      const oldFile = path.join(app.getPath('appData'), 'Deepseek-Assistant', 'settings.json');
      if (fs.existsSync(oldFile)) { fs.copyFileSync(oldFile, SETTINGS_FILE); logLine('migrated settings from Deepseek-Assistant'); }
    }
  } catch (e) {}
}

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8').replace(/^\uFEFF/, ''));
    settings = { ...DEFAULTS, ...raw };
  } catch (e) { settings = { ...DEFAULTS }; }
  // Goku/RVC voices were removed -> old settings fall back to the built-in Kokoro voice
  if (/^(goku|rvc|k_goku)/i.test(String(settings.voice || ''))) settings.voice = DEFAULTS.voice;
}
let saveTimer = null;
function saveSettings() {
  try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); } catch (e) { logLine('saveSettings', e); }
}
function saveSettingsSoon() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = null; saveSettings(); }, 400);
}

// ------------------------------------------------------------- opencode API
let oc = null;
let win = null;
let overlayWin = null;
let appState = 'idle'; // idle | speaking
let activeSpeech = null;
let engineProc = null;
let engineBuf = '';
let engineReady = false;
let selftestSessionId = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sendToRenderer(channel, payload) {
  for (const w of [win, overlayWin]) {
    if (w && !w.isDestroyed()) {
      try { w.webContents.send(channel, payload); } catch (e) {}
    }
  }
}

function setAppState(st) {
  appState = st;
  sendToRenderer('app-state', { state: st });
}

function runCli(exe, args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024 * 16 }, (err, stdout, stderr) => {
      if (err) reject(new Error(((stderr || '') + ' ' + (err.message || '')).toString().slice(0, 300)));
      else resolve(stdout.toString());
    });
  });
}

async function discoverOpenCode(force = false) {
  if (oc && !force) return oc;
  let lastErr = null;
  for (const exe of CLI_CANDIDATES) {
    try {
      const out = await runCli(exe, ['api', 'get', '/api/info'], 12000);
      const info = JSON.parse(out);
      const url = (info.urls && info.urls[0]) || 'http://127.0.0.1:28894';
      const pw = JSON.parse(fs.readFileSync(PW_FILE, 'utf8')).password;
      const auth = 'Basic ' + Buffer.from('opencode:' + pw).toString('base64');
      oc = { base: url.replace(/\/$/, ''), auth };
      logLine('OpenCode discovered at', oc.base);
      return oc;
    } catch (e) { lastErr = e; }
  }
  throw new Error('OpenCode is not running (or the opencode CLI was not found). Start OpenCode and try again.');
}

async function ocFetch(pathname, { method = 'GET', body, timeout = 30000 } = {}) {
  const attempt = async () => {
    const c = await discoverOpenCode();
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await fetch(c.base + pathname, {
        method,
        headers: { Authorization: c.auth, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctl.signal,
      });
      const txt = await r.text();
      let j = null;
      try { j = txt ? JSON.parse(txt) : null; } catch (e) {}
      if (!r.ok) {
        const err = new Error(`OpenCode API ${r.status}: ${(j && (j.message || j._tag)) || txt.slice(0, 200)}`);
        err.status = r.status;
        throw err;
      }
      return j;
    } finally { clearTimeout(t); }
  };
  try {
    return await attempt();
  } catch (e) {
    if (!e.status) {
      oc = null;
      try { await discoverOpenCode(true); return await attempt(); } catch (e2) { throw e2; }
    }
    throw e;
  }
}

// ------------------------------------------------------- model catalog (any OpenCode model works)
// Names + effort variants of every model OpenCode offers (/api/model). The header shows the real
// model name and the effort chip only offers variants the current model actually supports.
const modelCatalog = { byKey: new Map(), list: [], at: 0, busy: false };
function modelKey(providerID, modelId) { return String(providerID || '') + '/' + String(modelId || ''); }
async function refreshModelCatalog(force = false) {
  if (modelCatalog.busy) return modelCatalog;
  if (!force && modelCatalog.at && Date.now() - modelCatalog.at < 60000) return modelCatalog;
  modelCatalog.busy = true;
  try {
    const r = await ocFetch('/api/model', { timeout: 10000 });
    const list = Array.isArray(r) ? r : ((r && (r.data || r.list)) || []);
    const byKey = new Map();
    for (const m of list) {
      if (!m || !m.id) continue;
      const variants = Array.isArray(m.variants)
        ? m.variants.map((v) => (typeof v === 'string' ? v : v && v.id)).filter(Boolean)
        : [];
      byKey.set(modelKey(m.providerID, m.id), { id: m.id, name: m.name || m.id, providerID: m.providerID || '', variants });
    }
    modelCatalog.byKey = byKey;
    modelCatalog.list = Array.from(byKey.values());
  } catch (e) { /* keep old catalog */ }
  finally { modelCatalog.at = Date.now(); modelCatalog.busy = false; }
  return modelCatalog;
}
async function modelInfo(providerID, modelId) {
  if (!modelCatalog.at) await refreshModelCatalog(true);
  else if (Date.now() - modelCatalog.at > 60000) refreshModelCatalog(true).catch(() => {});
  let info = modelCatalog.byKey.get(modelKey(providerID, modelId));
  if (!info) {
    await refreshModelCatalog(true); // model just appeared / renamed -> refresh once
    info = modelCatalog.byKey.get(modelKey(providerID, modelId));
  }
  return info || { id: modelId, name: modelId, providerID, variants: [] };
}
function pickModelForNewSession() {
  // catalog-backed model for app-created sessions (first chat / selftest): never sends an unsupported variant
  let info = modelCatalog.byKey.get(modelKey(settings.providerId, settings.modelId));
  if (!info && modelCatalog.list.length) info = modelCatalog.list.find((m) => m.variants && m.variants.length) || modelCatalog.list[0];
  if (!info) return { id: settings.modelId, providerID: settings.providerId, variant: settings.variant };
  const want = String(settings.variant || '').toLowerCase();
  const variant = info.variants.includes(want) ? want : (info.variants[0] || undefined);
  const m = { id: info.id, providerID: info.providerID };
  if (variant) m.variant = variant;
  return m;
}

// ------------------------------------------------------- live session mirror
// The app mirrors whichever OpenCode chat you are viewing (most recently viewed session).
// Reading it via the local API costs NO tokens — it is just the same conversation, displayed live.
const live = { sessionId: null, title: '', busy: false, tool: null, items: [], sig: '' };
const rawImages = new Map(); // messageId -> [dataUrl] (from the latest live tick) - capped below
const rawVideos = new Map(); // messageId -> [{url, name}] (from the latest live tick) - capped below
function capSet(map, key, val, max) {
  map.set(key, val);
  while (map.size > max) {
    const k = map.keys().next().value;
    if (k === undefined || k === key) break;
    map.delete(k);
  }
}
const mediaCache = new Map(); // "sessionId|messageId" -> [dataUrl]
let liveBusy = false;
let livePrimed = false;
let lastAssistantText = '';
// Streaming speech state for a spoken (voice) prompt: its reply is read aloud sentence by
// sentence WHILE it streams in, so the voice starts almost together with the text.
let voiceTurn = null; // { userId, offset, done, createdAt }
let lastSpokenText = ''; // most recent spoken text (echo guard)
let lastSpokenAt = 0;

function vscore(s) {
  const t = s.time || {};
  return t.viewed || t.updated || t.created || 0;
}

function pickActive(list) {
  let best = null;
  let bs = -1;
  for (const s of list) {
    const v = vscore(s);
    if (v > bs) { bs = v; best = s; }
  }
  return best;
}

let selectedSessionId = null; // tab chosen inside the app (overrides "most recently viewed")
let selectedAt = 0;

async function getSessions() {
  const r = await ocFetch('/api/session', { timeout: 12000 });
  return (r && r.data) || [];
}

async function resolveSessionFrom(list) {
  if (selftestSessionId) return selftestSessionId;
  if (selectedSessionId) {
    const sel = list.find((s) => s.id === selectedSessionId);
    if (sel) {
      const nat = pickActive(list);
      // if the user opened another chat in OpenCode Desktop after choosing a tab here, follow OpenCode
      if (nat && nat.id !== selectedSessionId && vscore(nat) > selectedAt) {
        selectedSessionId = null;
      } else {
        return selectedSessionId;
      }
    } else {
      selectedSessionId = null;
    }
  }
  const best = pickActive(list);
  if (best) return best.id;
  // no conversations exist at all -> create one
  if (!modelCatalog.at) await refreshModelCatalog(true);
  const body = {
    title: 'OpenCode-Assistant',
    model: pickModelForNewSession(),
    location: { directory: workspaceDir() },
  };
  const c = await ocFetch('/api/session', { method: 'POST', body });
  return c.data.id;
}

async function resolveSession() {
  return resolveSessionFrom(await getSessions());
}

function _base(p) {
  const s = String(p || '').replace(/\\/g, '/');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

function summarizeTools(tools) {
  const edited = new Set();
  let runs = 0;
  let reads = 0;
  const other = new Map();
  for (const t of tools) {
    const name = String(t.name || '').toLowerCase();
    const inp = (t.state && t.state.input) || {};
    if (name === 'edit' || name === 'write' || name === 'apply_patch' || name === 'multiedit' || name === 'patch' || name === 'create') {
      const b = _base(inp.path || inp.filePath || inp.file || inp.filename || '');
      if (b) edited.add(b);
    } else if (name === 'shell' || name === 'bash' || name === 'run_command' || name === 'powershell' || name === 'terminal' || name === 'exec') {
      runs++;
    } else if (name === 'read' || name === 'view' || name === 'view_file') {
      reads++;
    } else {
      const disp = t.name || 'tool';
      other.set(disp, (other.get(disp) || 0) + 1);
    }
  }
  const parts = [];
  if (edited.size === 1) parts.push('Edited ' + Array.from(edited)[0]);
  else if (edited.size === 2) parts.push('Edited ' + Array.from(edited).join(', '));
  else if (edited.size > 2) parts.push(`Edited ${edited.size} files`);
  if (runs) parts.push(runs === 1 ? 'Ran 1 command' : `Ran ${runs} commands`);
  if (reads) parts.push(reads === 1 ? 'Read 1 file' : `Read ${reads} files`);
  for (const [k, v] of other) parts.push(v === 1 ? `Used ${k}` : `Used ${k} ×${v}`);
  return parts.join(' · ');
}

const msgItemsCache = new Map(); // message id -> display items (completed messages are immutable -> cached)

function buildItemsForMessage(m) {
  if (m.type === 'user') {
    let txt = (m.text || '').trim();
    if (!txt && Array.isArray(m.content)) txt = m.content.filter((c) => c.type === 'text').map((c) => c.text || '').join('').trim();
    // hide the app's own "[Live screen: ...]" / "[Live mouse: ...]" pointer-context lines in the chat view
    if (txt) {
      let prevTxt;
      do { prevTxt = txt; txt = txt.replace(/\n*\[Live (?:screen|mouse):[^\]]*\]\s*$/i, '').trim(); } while (txt !== prevTxt);
    }
    const files = Array.isArray(m.files) ? m.files : [];
    const imgs = files.filter((f) => f && String(f.mime || '').startsWith('image/') && f.data);
    const vids = files.filter((f) => f && String(f.mime || '').startsWith('video/') && f.data);
    if (imgs.length) capSet(rawImages, m.id, imgs.map((f) => 'data:' + (f.mime || 'image/png') + ';base64,' + f.data), 120);
    if (vids.length) capSet(rawVideos, m.id, vids.map((f) => ({ url: 'data:' + (f.mime || 'video/mp4') + ';base64,' + f.data, name: f.name || 'video' })), 60);
    if (!txt && !imgs.length && !vids.length) return [];
    return [{ id: m.id, role: 'user', text: txt, images: imgs.map((f) => f.name || 'image'), videos: vids.map((f) => f.name || 'video') }];
  }
  if (m.type === 'assistant') {
    const parts = m.content || [];
    const txt = parts.filter((p) => p.type === 'text').map((p) => p.text || '').join('').trim();
    if (txt) return [{ id: m.id, role: 'assistant', text: txt, working: false, waiting: false, tool: null }];
  }
  return [];
}

function buildLiveItems(raw) {
  // The WHOLE chat dialogue (every user message + every assistant reply, oldest -> newest),
  // without the noisy history of "Edited … / Ran 1 command": only the currently running tool
  // activity is shown (as one live "act_current" line).
  const asc = [...raw].sort((a, b) => ((a.time && a.time.created) || 0) - ((b.time && b.time.created) || 0));
  const items = [];
  let runningTool = null;
  const lastId = asc.length ? asc[asc.length - 1].id : null;
  for (const m of asc) {
    const completed = !!(m.time && m.time.completed);
    const isLast = m.id === lastId;
    if (m.type !== 'assistant') {
      let arr = msgItemsCache.get(m.id);
      if (!arr || !completed) {
        arr = buildItemsForMessage(m);
        if (completed) msgItemsCache.set(m.id, arr);
      }
      for (const it of arr) items.push(it);
      continue;
    }
    const parts = m.content || [];
    const txt = parts.filter((p) => p.type === 'text').map((p) => p.text || '').join('').trim();
    const tools = parts.filter((p) => p.type === 'tool');
    const running = tools.filter((p) => p.state && (p.state.status === 'running' || p.state.status === 'pending')).map((p) => p.name || 'tool');
    if (completed && !isLast) {
      let arr = msgItemsCache.get(m.id);
      if (!arr) {
        arr = txt ? [{ id: m.id, role: 'assistant', text: txt, working: false, waiting: false, tool: null }] : [];
        msgItemsCache.set(m.id, arr);
      }
      for (const it of arr) items.push(it);
      continue;
    }
    // last / in-progress message
    if (txt) {
      items.push({ id: m.id, role: 'assistant', text: txt, working: !completed, waiting: false, tool: !completed && running.length ? running[0] : null });
    } else if (!completed && !tools.length) {
      items.push({ id: m.id, role: 'assistant', text: '', working: true, waiting: true, tool: running.length ? running[0] : null });
    }
    if (tools.length && !completed) {
      const summary = summarizeTools(tools) || String(running[0] || 'tool');
      items.push({ id: 'act_current', role: 'activity', text: summary, working: true, waiting: false, tool: running.length ? running[0] : null });
    }
    if (running.length) runningTool = running[0];
    if (completed) {
      const arr = txt ? [{ id: m.id, role: 'assistant', text: txt, working: false, waiting: false, tool: null }] : [];
      msgItemsCache.set(m.id, arr);
    }
  }
  return { items, runningTool };
}

function itemsEqual(a, b) {
  if (!a || !b) return false;
  return (
    a.id === b.id && a.role === b.role && a.text === b.text &&
    !!a.working === !!b.working && !!a.waiting === !!b.waiting &&
    (a.tool || null) === (b.tool || null) &&
    ((a.images && a.images.length) || 0) === ((b.images && b.images.length) || 0) &&
    ((a.videos && a.videos.length) || 0) === ((b.videos && b.videos.length) || 0)
  );
}

// ---- full chat history: fetch all pages of messages (oldest -> newest), cursor paging
async function fetchAllHistory(sid) {
  const map = new Map();
  let cursor = null;
  for (let page = 0; page < 40; page++) {
    const q = cursor ? `limit=200&cursor=${encodeURIComponent(cursor)}` : 'limit=200&order=asc';
    const r = await ocFetch(`/api/session/${encodeURIComponent(sid)}/message?${q}`, { timeout: 25000 });
    const data = (r && r.data) || [];
    for (const m of data) map.set(m.id, m);
    const next = r && r.cursor && r.cursor.next;
    if (!next || next === cursor || !data.length) break;
    cursor = next;
  }
  return map;
}

// ---- the OPEN tabs of OpenCode Desktop (from its state db) so we show the same tabs, not every session.
// Read in the background (spawning Python takes a few hundred ms) - NEVER awaited by the live tick.
let openTabs = [];      // [sessionId] in tab order
let openTabActive = null;
let openTabsAt = 0;
let tabsBusy = false;
function kickRefreshTabs(force = false) {
  if (tabsBusy) return;
  if (!force && Date.now() - openTabsAt < 3000) return;
  openTabsAt = Date.now();
  tabsBusy = true;
  try {
    const py = path.join(APP_DIR, '.venv', 'Scripts', 'python.exe');
    const script = path.join(APP_DIR, 'engine', 'read_tabs.py');
    execFile(py, [script], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      tabsBusy = false;
      if (err || !stdout) return;
      try {
        const j = JSON.parse(String(stdout));
        if (Array.isArray(j.tabs)) {
          const next = j.tabs.filter((x) => typeof x === 'string' && x.startsWith('ses_'));
          openTabs = next;
          openTabActive = j.active || null;
        }
      } catch (e) { /* keep old */ }
    });
  } catch (e) { tabsBusy = false; }
}

// session list (titles + viewed times) - cached briefly so the tick stays light
let sessionsCache = { list: [], at: 0 };
async function getSessionsCached(force = false) {
  if (!force && sessionsCache.list.length && Date.now() - sessionsCache.at < 5000) return sessionsCache.list;
  const list = await getSessions();
  sessionsCache = { list, at: Date.now() };
  return list;
}

let historyMsgs = new Map();
let historySession = null;
let lastStateSig = '';
let wasBusy = false;
let liveDirty = false;

const TICKLOG = !!process.env.DA_TICKLOG;
async function liveTick(force = false) {
  if (liveBusy) return;
  liveBusy = true;
  const __t0 = Date.now();
  let __sent = 'none';
  let __info = '';
  try {
    const list = await getSessionsCached(force);
    kickRefreshTabs(force);
    const sid = await resolveSessionFrom(list);
    syncLiveScreenInstruction(sid);
    const sres = await ocFetch('/api/session/' + encodeURIComponent(sid), { timeout: 8000 });
    const sdata = (sres && sres.data) || {};
    const t = sdata.time || {};
    const busy = !!(t.busy && (!t.idle || t.busy > t.idle));
    const switched = historySession !== sid;

    // Fast path: when the session has not changed and is not running, do nothing at all.
    const stateSig = [t.updated || 0, t.busy || 0, busy ? 1 : 0, sid].join('|');
    const needMessages = force || switched || busy || wasBusy || liveDirty || stateSig !== lastStateSig;
    wasBusy = busy;
    lastStateSig = stateSig;
    liveDirty = false;
    if (!needMessages) return;

    if (switched || force) {
      historyMsgs = await fetchAllHistory(sid);
      historySession = sid;
    } else {
      // while streaming only the newest message(s) can change -> fetch just 2 (tiny + fast).
      // When a message id we don't know yet shows up, pull a few more to fill any gap.
      const lim = busy ? 2 : 6;
      const recent = await ocFetch(`/api/session/${encodeURIComponent(sid)}/message?limit=${lim}&order=desc`, { timeout: 8000 });
      const arr = (recent && recent.data) || [];
      let unknown = false;
      for (const m of arr) if (!historyMsgs.has(m.id)) unknown = true;
      if (unknown && lim < 6) {
        const more = await ocFetch(`/api/session/${encodeURIComponent(sid)}/message?limit=6&order=desc`, { timeout: 8000 });
        for (const m of ((more && more.data) || [])) historyMsgs.set(m.id, m);
      } else {
        for (const m of arr) historyMsgs.set(m.id, m);
      }
    }
    const built = buildLiveItems(Array.from(historyMsgs.values()));
    const items = built.items;
    __info = 'sid=' + sid.slice(-6) + ' busy=' + (busy ? 1 : 0) + ' items=' + items.length;

    // tabs = only the tabs currently open in OpenCode Desktop (fallback: most recent sessions)
    const titleOf = new Map(list.map((s) => [s.id, s.title || 'Untitled']));
    let tabIds = openTabs.slice();
    if (!tabIds.includes(sid) && selftestSessionId) tabIds.push(sid);
    const tabs = tabIds.map((id) => ({ id, title: titleOf.get(id) || (id === sid ? (sdata.title || 'Untitled') : 'Untitled') }));
    if (!tabs.length) {
      for (const s of list.slice().sort((a, b) => vscore(b) - vscore(a)).slice(0, 6)) tabs.push({ id: s.id, title: s.title || 'Untitled' });
    }
    const curModelId = (sdata.model && sdata.model.id) || settings.modelId;
    const curProviderId = (sdata.model && sdata.model.providerID) || settings.providerId;
    const curInfo = await modelInfo(curProviderId, curModelId);
    const meta = {
      sessionId: sid,
      title: sdata.title || 'Untitled',
      busy,
      tool: built.runningTool || null,
      tabs: tabs.map((x) => ({ id: x.id, title: x.title, active: x.id === sid })),
      variant: (sdata.model && sdata.model.variant) || null,
      modelId: curModelId,
      providerId: curProviderId,
      modelName: curInfo.name || curModelId,
      variants: curInfo.variants || [],
    };
    const metaSig = JSON.stringify([sid, busy, meta.tool, meta.title, meta.variant, meta.modelId, meta.providerId, meta.modelName, (meta.variants || []).join(','), meta.tabs.map((x) => x.id + ':' + x.title + (x.active ? '*' : '')).join('|')]);

    if (switched || force) {
      live.items = items;
      live.metaSig = metaSig;
      live.sessionId = sid;
      sendToRenderer('live-reset', { ...meta, items });
      __sent = 'reset';
    } else {
      const prev = live.items || [];
      // minimal splice diff: common prefix (same id AND same content), common suffix, middle replaced
      let p = 0;
      while (p < prev.length && p < items.length && prev[p].id === items[p].id && itemsEqual(prev[p], items[p])) p++;
      let s = 0;
      while (s < prev.length - p && s < items.length - p && prev[prev.length - 1 - s].id === items[items.length - 1 - s].id && itemsEqual(prev[prev.length - 1 - s], items[items.length - 1 - s])) s++;
      const prevMid = prev.slice(p, prev.length - s);
      const nextMid = items.slice(p, items.length - s);
      const prevMidIds = new Set(prevMid.map((x) => x.id));
      const nextMidIds = new Set(nextMid.map((x) => x.id));
      const removed = prevMid.filter((x) => !nextMidIds.has(x.id)).map((x) => x.id);
      const inserted = nextMid.filter((x) => !prevMidIds.has(x.id));
      const updated = [];
      for (const it of nextMid) {
        if (prevMidIds.has(it.id)) {
          const old = prevMid.find((x) => x.id === it.id);
          if (!itemsEqual(old, it)) updated.push(it);
        }
      }
      const insertBeforeId = s > 0 ? items[items.length - s].id : null;
      const metaChanged = metaSig !== live.metaSig;
      if (removed.length || inserted.length || updated.length) {
        live.items = items;
        live.metaSig = metaSig;
        live.sessionId = sid;
        sendToRenderer('live-delta', { ...meta, updated, removed, inserted, insertBeforeId });
        __sent = 'delta(tool=' + (meta.tool || '-') + ')';
      } else if (metaChanged) {
        live.metaSig = metaSig;
        live.sessionId = sid;
        sendToRenderer('live-meta', meta);
        __sent = 'meta(tool=' + (meta.tool || '-') + ')';
      }
    }

    // --- read replies aloud: streamed sentence by sentence for voice prompts (no extra tokens, just playback)
    if (!livePrimed) livePrimed = true;
    speakStreamTick(built, switched, busy);
  } catch (e) {
    // OpenCode offline: just retry next tick
    if (TICKLOG) logLine('tick error', e && e.message);
  } finally {
    liveBusy = false;
    if (TICKLOG && (__sent !== 'none' || Date.now() - __t0 > 250)) logLine('tick', __info, 'sent=' + __sent, 'ms=' + (Date.now() - __t0));
  }
}

// ---- OpenCode event stream (SSE /api/event): tokens, tool calls and session changes trigger an
// instant live tick (the slow poll above is only a fallback if the stream is down).
let evReq = null;
let evRetryTimer = null;
let evTickTimer = null;
let evConnected = false;
let evReconnectAt = 0;
const OC_TICK_TYPES = new Set([
  'session.step.started', 'session.step.first-token', 'session.step.streamed', 'session.step.ended', 'session.step.failed',
  'session.text.started', 'session.text.delta', 'session.text.ended',
  'session.reasoning.started', 'session.reasoning.ended',
  'session.tool.called', 'session.tool.success', 'session.tool.failed', 'session.tool.progress',
  'session.shell.started', 'session.shell.ended', 'session.status', 'session.idle',
  'session.execution.started', 'session.execution.succeeded', 'session.execution.interrupted', 'session.execution.failed',
  'session.message.content.updated', 'session.synthetic', 'session.compaction.started', 'session.compaction.ended',
  'session.instructions.updated', 'session.asset.added',
]);
const OC_SESSION_TYPES = new Set(['session.viewed', 'session.created', 'session.deleted', 'session.renamed', 'session.model.selected', 'session.archived', 'session.unarchived', 'session.moved', 'session.forked', 'session.agent.selected']);
function scheduleLiveFromEvent(forceSessions) {
  if (forceSessions) sessionsCache.at = 0;
  if (evTickTimer) return;
  evTickTimer = setTimeout(() => { evTickTimer = null; liveTick(false); }, 55);
}
function handleOcEvent(ev) {
  if (!ev || !ev.type) return;
  const t = String(ev.type);
  const d = ev.data || ev.properties || {};
  if (t === 'server.connected') { evConnected = true; scheduleLiveFromEvent(true); return; }
  if (OC_SESSION_TYPES.has(t)) { scheduleLiveFromEvent(true); return; }
  if (OC_TICK_TYPES.has(t)) {
    const sid = d.sessionID || d.sessionId || null;
    if (!sid || sid === live.sessionId) scheduleLiveFromEvent(false);
  }
}
function startEventStream() {
  if (evReq) { try { evReq.destroy(); } catch (e) {} evReq = null; }
  clearTimeout(evRetryTimer);
  evConnected = false;
  const scheduleReconnect = () => {
    if (evReq) { try { evReq.destroy(); } catch (e) {} evReq = null; }
    evConnected = false;
    oc = null; // force rediscovery (OpenCode may have restarted on a new port)
    clearTimeout(evRetryTimer);
    evRetryTimer = setTimeout(connect, 3000);
  };
  const connect = async () => {
    try {
      const c = await discoverOpenCode();
      const u = new URL(c.base + '/api/event');
      const mod = u.protocol === 'https:' ? https : http;
      const req = mod.get(u, { headers: { Authorization: c.auth, Accept: 'text/event-stream' } }, (res) => {
        if (res.statusCode !== 200) { res.resume(); scheduleReconnect(); return; }
        evConnected = true;
        logLine('event stream connected');
        res.setEncoding('utf8');
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk;
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line.startsWith('data:')) continue;
            let ev = null;
            try { ev = JSON.parse(line.slice(5).trim()); } catch (e) { continue; }
            handleOcEvent(ev);
          }
          if (buf.length > 2 * 1024 * 1024) buf = '';
        });
        res.on('end', scheduleReconnect);
        res.on('error', scheduleReconnect);
      });
      req.on('error', scheduleReconnect);
      req.setTimeout(0);
      evReq = req;
    } catch (e) { scheduleReconnect(); }
  };
  connect();
}

// ---------------------------------------------------------- slash commands
let commandsCache = { list: [], dir: null, at: 0 };
async function getCommands(force = false) {
  const now = Date.now();
  if (!force && commandsCache.list.length && now - commandsCache.at < 15000) return commandsCache.list;
  try {
    const sid = await resolveSession();
    let dir = workspaceDir();
    try {
      const s = await ocFetch('/api/session/' + encodeURIComponent(sid), { timeout: 8000 });
      dir = (s.data && s.data.location && s.data.location.directory) || dir;
    } catch (e) {}
    const r = await ocFetch('/api/command?location%5Bdirectory%5D=' + encodeURIComponent(dir), { timeout: 10000 });
    commandsCache = { list: (r && r.data) || [], dir, at: now };
  } catch (e) {
    logLine('getCommands failed', e.message);
  }
  return commandsCache.list;
}

// ------------------------------------------------------------------ screenshot
// display chosen in Settings ('' = primary), used for both screenshots and the live screen share
function getShareDisplay() {
  const all = screen.getAllDisplays();
  let disp = screen.getPrimaryDisplay();
  if (settings.screenDisplayId) {
    const f = all.find((d) => String(d.id) === String(settings.screenDisplayId));
    if (f) disp = f;
  }
  return disp;
}

// UI element / window under the mouse cursor (PowerShell + UI Automation, ~0.6 s, cached briefly).
let uiCtxCache = { at: 0, data: null, busy: false };
function getUiContext() {
  return new Promise((resolve) => {
    if (Date.now() - uiCtxCache.at < 2500 || uiCtxCache.busy) return resolve(uiCtxCache.data);
    uiCtxCache.busy = true;
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFile(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(APP_DIR, 'engine', 'ui_context.ps1')], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      uiCtxCache.busy = false;
      if (!err && stdout) {
        try {
          const s = String(stdout).trim().split(/\r?\n/).pop();
          const j = JSON.parse(s);
          uiCtxCache = { at: Date.now(), data: j, busy: false };
        } catch (e) {}
      }
      resolve(uiCtxCache.data);
    });
  });
}

async function captureScreenshot(width = 1280) {
  const disp = getShareDisplay();
  const sz = disp.size;
  const tw = width;
  const th = Math.max(2, Math.round((tw * sz.height) / sz.width));
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: tw, height: th }, fetchWindowIcons: false });
  if (!sources || !sources.length) throw new Error('no screen source found');
  let src = sources.find((s) => String(s.display_id) === String(disp.id));
  if (!src) {
    const all = screen.getAllDisplays();
    const idx = Math.max(0, all.findIndex((d) => d.id === disp.id));
    src = sources[idx] || sources[0];
  }
  const png = src.thumbnail.toPNG();
  if (!png || !png.length) throw new Error('empty screenshot');
  let dataUrl = 'data:image/png;base64,' + png.toString('base64');
  // desktopCapturer never includes the mouse cursor -> draw it (with a highlight ring) onto the shot,
  // so "here, this looks weird" + pointing at something is understood by the model.
  try {
    if (win && !win.isDestroyed()) {
      const cp = screen.getCursorScreenPoint();
      const b = disp.bounds;
      if (cp.x >= b.x && cp.x < b.x + b.width && cp.y >= b.y && cp.y < b.y + b.height) {
        const ts = src.thumbnail.getSize();
        const w = ts.width || tw;
        const h = ts.height || th;
        const cx = Math.round(((cp.x - b.x) / b.width) * w);
        const cy = Math.round(((cp.y - b.y) / b.height) * h);
        const composed = await win.webContents.executeJavaScript(
          `(window.__composeShot ? window.__composeShot(${JSON.stringify(dataUrl)}, ${cx}, ${cy}, ${w}, ${h}) : null)`
        );
        if (typeof composed === 'string' && composed.startsWith('data:image/png')) dataUrl = composed;
      }
    }
  } catch (e) {
    logLine('cursor compose failed', e.message);
  }
  return dataUrl;
}

// --------------------------------------------------------------- prompts & voice
function cleanForSpeech(text) {
  // Keep only natural spoken content: no markdown, no code, no emojis, no symbols/dashes/bullets.
  let t = String(text || '');
  t = t.replace(/```[\s\S]*?```/g, ' ');          // code blocks: skip
  t = t.replace(/`([^`]*)`/g, ' $1 ');            // inline code -> words
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');    // images
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');  // links -> link text
  t = t.replace(/https?:\/\/\S+/g, ' ');
  t = t.replace(/<[^>]+>/g, ' ');
  t = t.replace(/\|/g, ', ');
  t = t.replace(/^\s*\d+[.)]\s+/gm, '');          // numbered list markers
  t = t.replace(/^[\s]*[-*+•]\s*/gm, '');         // bullet markers
  t = t.replace(/[*_~#>`]+/g, ' ');               // markdown emphasis / headings / quotes
  t = t.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{1F1E6}-\u{1F1FF}]/gu, ' ');
  t = t.replace(/\s*&\s*/g, ' and ');
  t = t.replace(/\s*%\s*/g, ' percent ');
  t = t.replace(/→|=>/g, ' to ');
  t = t.replace(/[•·]/g, ', ');
  t = t.replace(/\s+[—–-]\s+/g, ', ');            // spaced dashes -> natural pause
  t = t.replace(/["“”„()\[\]{}]/g, ' ');
  t = t.replace(/…/g, '. ');
  t = t.replace(/\s+/g, ' ');
  t = t.replace(/\s+([,.;:!?])/g, '$1');
  t = t.replace(/([,;:])(\s*[,;:])+/g, '$1');
  t = t.replace(/\.{2,}/g, '.');
  t = t.replace(/,\s*\./g, '.');
  t = t.replace(/(^|[.!?]\s+)[,;:]\s*/g, '$1');
  t = t.replace(/\s+/g, ' ').trim();
  if (t.length > 650) {
    const cut = t.slice(0, 650);
    const i = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    t = (i > 180 ? cut.slice(0, i + 1) : cut) + ' …';
  }
  return t;
}

// ---- speech pipeline: one "job" = one spoken reply, made of several TTS segments that are
// synthesized in the background (engine) and played back-to-back (renderer queue).
let speechSeq = 0;

function finishSpeech(job) {
  if (!job || activeSpeech !== job) return;
  activeSpeech = null;
  job.segIds.clear();
  lastSpokenAt = Date.now();
  engineSend({ cmd: 'listen_resume' });
  if (appState === 'speaking') setAppState('idle');
}

function maybeFinishSpeech(job) {
  if (!job || activeSpeech !== job) return;
  if (job.ended && job.pending <= 0 && job.queued <= 0) finishSpeech(job);
}

function stopSpeech(silent) {
  const job = activeSpeech;
  if (!job) return false;
  activeSpeech = null;
  job.segIds.clear();
  if (!silent) sendToRenderer('tts-stop', {});
  engineSend({ cmd: 'listen_resume' });
  return true;
}

function ensureSpeechJob() {
  if (activeSpeech) return activeSpeech;
  const job = { id: 'spk_' + Date.now(), segIds: new Set(), pending: 0, queued: 0, ended: false, started: false, spokenText: '', turn: null };
  activeSpeech = job;
  engineSend({ cmd: 'listen_pause' });
  setAppState('speaking');
  return job;
}

// Enqueue one already-cleaned chunk into the job's TTS pipeline (engine synthesizes in order).
function enqueueSpeechChunk(job, clean) {
  clean = String(clean || '').trim();
  if (!clean) return;
  const segId = 'seg_' + (++speechSeq) + '_' + Date.now();
  job.segIds.add(segId);
  job.pending++;
  job.spokenText = (job.spokenText + ' ' + clean).trim();
  if (job.spokenText.length > 4000) job.spokenText = job.spokenText.slice(-4000);
  lastSpokenText = job.spokenText;
  lastSpokenAt = Date.now();
  engineSend({
    cmd: 'speak', id: segId, text: clean, voice: settings.voice, rate: settings.rate, pitch: settings.pitch,
    out: path.join(OS_TMP, `tts_${Date.now()}_${speechSeq}`), append: job.started, long: true,
  });
  job.started = true;
}

// Split clean text into sentence-sized TTS chunks so audio can start after the FIRST sentence.
function splitSpeechChunks(text, maxLen = 220) {
  const out = [];
  const sentences = String(text || '').match(/[^.!?]+[.!?]+(?:\s|$)|[^.!?]+$/g) || [];
  let cur = '';
  const push = () => { const s = cur.trim(); if (s) out.push(s); cur = ''; };
  for (let s of sentences) {
    s = s.trim();
    if (!s) continue;
    while (s.length > maxLen) {
      let cut = s.lastIndexOf(', ', maxLen);
      if (cut < 60) cut = s.lastIndexOf(' ', maxLen);
      if (cut < 40) cut = maxLen;
      if (cur) push();
      const take = s[cut] === ',' ? cut + 1 : cut;
      out.push(s.slice(0, take).trim());
      s = s.slice(take).trim();
    }
    if (!s) continue;
    if (cur && cur.length + 1 + s.length > maxLen) push();
    cur = cur ? cur + ' ' + s : s;
  }
  push();
  return out;
}

// One-shot speech (Speak button, voice test, selftest).
function speakText(text, force) {
  if (!settings.speakEnabled && !force) { setAppState('idle'); return; }
  const clean = cleanForSpeech(text);
  if (!clean) { setAppState('idle'); return; }
  endVoiceTurn(); // pressing Speak cancels an automatic streamed reply
  if (stopSpeech(true)) { /* old job cancelled */ }
  const job = ensureSpeechJob();
  for (const chunk of splitSpeechChunks(clean)) enqueueSpeechChunk(job, chunk);
  job.ended = true;
  if (appState !== 'speaking') setAppState('speaking');
  maybeFinishSpeech(job);
}

// Where can we cut a speakable chunk out of freshly streamed text? Complete sentences first;
// never cut inside a ``` code fence. Returns 0 while nothing complete has arrived yet.
function findSpeechCut(newPart) {
  let lastBoundary = 0;
  let fenceOpen = false;
  for (let i = 0; i < newPart.length; i++) {
    const ch = newPart[i];
    if (ch === '`' && newPart.slice(i, i + 3) === '```') { fenceOpen = !fenceOpen; i += 2; continue; }
    if (fenceOpen) continue;
    if (ch === '\n') { lastBoundary = i + 1; continue; }
    if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
      const nx = newPart[i + 1];
      if (nx === undefined) continue; // wait for the next token (could be "3.14" or end of sentence)
      if (/\s/.test(nx)) {
        lastBoundary = i + 1;
        while (lastBoundary < newPart.length && /\s/.test(newPart[lastBoundary])) lastBoundary++;
      }
    }
  }
  if (lastBoundary > 0) return lastBoundary;
  // no completed sentence yet: start speaking on the first clause so the voice begins together with the text
  if (newPart.length >= 36) {
    let cut = -1;
    for (let i = 26; i < newPart.length; i++) {
      if (newPart[i] === ',' || newPart[i] === ';' || newPart[i] === ':') cut = i + 1;
    }
    if (cut > 0) return cut;
    // long run-on sentence without punctuation: cut at a word boundary so speech doesn't wait for the full stop
    if (newPart.length >= 80) {
      const sp = newPart.lastIndexOf(' ', 72);
      if (sp >= 36) return sp + 1;
    }
  }
  return 0;
}

// Called on every live tick. For a reply to a spoken (voice) prompt: enqueue each finished
// sentence to TTS as soon as it appears in the stream, so speaking starts with the text.
function speakStreamTick(built, switched, busy) {
  const items = (built && built.items) || [];
  const lastA = [...items].reverse().find((i) => i.role === 'assistant');
  if (lastA && lastA.text) lastAssistantText = lastA.text;
  if (switched) {
    if (voiceTurn && activeSpeech && activeSpeech.turn === voiceTurn) stopSpeech();
    if (voiceTurn) endVoiceTurn();
    return;
  }
  if (!voiceTurn) return;
  if (Date.now() - voiceTurn.createdAt > 240000) {
    if (activeSpeech && activeSpeech.turn === voiceTurn) { activeSpeech.ended = true; maybeFinishSpeech(activeSpeech); }
    endVoiceTurn();
    return;
  }
  const lastUser = [...items].reverse().find((i) => i.role === 'user');
  if (!lastUser || lastUser.id !== voiceTurn.userId) {
    // the voice prompt is no longer the latest message (typed message / newer prompt): drop this stream
    if (activeSpeech && activeSpeech.turn === voiceTurn) stopSpeech();
    endVoiceTurn();
    return;
  }
  const ui = items.indexOf(lastUser);
  let turnText = '';
  for (let i = ui + 1; i < items.length; i++) {
    const it = items[i];
    if (it.role === 'assistant' && it.text) turnText += (turnText ? '\n' : '') + it.text;
  }
  if (!settings.speakEnabled) {
    if (!busy && (turnText || voiceTurn.offset > 0)) endVoiceTurn();
    return;
  }
  const fresh = turnText.slice(voiceTurn.offset);
  const cut = busy ? findSpeechCut(fresh) : fresh.length;
  if (cut <= 0) {
    if (!busy) {
      // reply finished but nothing new to say -> close the job so it can end after playback drains
      voiceTurn.done = true;
      if (activeSpeech && activeSpeech.turn === voiceTurn) { activeSpeech.ended = true; maybeFinishSpeech(activeSpeech); }
      endVoiceTurn();
    }
    return;
  }
  const chunk = fresh.slice(0, cut);
  const clean = cleanForSpeech(chunk);
  const finishedNow = !busy && cut >= fresh.length;
  if (clean) {
    const job = ensureSpeechJob();
    job.turn = voiceTurn;
    enqueueSpeechChunk(job, clean);
    if (finishedNow) { job.ended = true; lastSpokenAt = Date.now(); }
  }
  voiceTurn.offset += cut;
  if (finishedNow) {
    voiceTurn.done = true;
    if (activeSpeech && activeSpeech.turn === voiceTurn) {
      activeSpeech.ended = true;
      maybeFinishSpeech(activeSpeech);
    }
    endVoiceTurn();
  }
}

// Belt-and-braces main-process echo guard: a voice transcript that is mostly words we just
// spoke (within the last few seconds) is never sent as a user message.
function isOwnEcho(text) {
  if (!lastSpokenText || Date.now() - lastSpokenAt > 4500) return false;
  const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9\s']/g, ' ').split(/\s+/).filter((w) => w.length > 1);
  const tw = words(text);
  if (tw.length < 2) return false;
  const pool = new Set(words(lastSpokenText));
  let hit = 0;
  for (const w of tw) if (pool.has(w)) hit++;
  return hit / tw.length >= 0.55;
}

// ---- LIVE screen sharing: while the Screen button is ON, capture about once a second (with the
// mouse cursor drawn on it) -> a live preview in the app + latest frame saved to LIVE_SCREEN_PATH so
// the assistant can look at the screen at ANY time while it works (not only once per message).
const LIVE_SCREEN_PATH = path.join(OS_TMP, 'live-screen.png');
let liveScreenBusy = false;
let liveScreenAt = 0;
async function liveScreenTick() {
  if (liveScreenBusy || !settings.screenEnabled) return;
  ensureMouseWatch();
  if (!win || win.isDestroyed()) return;
  liveScreenBusy = true;
  try {
    const dataUrl = await captureScreenshot(800);
    try { fs.writeFileSync(LIVE_SCREEN_PATH, Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')); } catch (e) {}
    liveScreenAt = Date.now();
    sendToRenderer('screen-frame', { url: dataUrl, at: liveScreenAt });
  } catch (e) { /* skip a bad frame */ }
  finally { liveScreenBusy = false; }
}

// ---- LIVE mouse tracker: while Screen sharing is ON a low-level mouse hook (engine/mouse_watch.ps1)
// streams the cursor ~12x per second together with clicks, drags and wheel activity. Everything is
// condensed into a rolling activity log at LIVE_MOUSE_PATH, so the assistant can tell what the user is
// DOING with the mouse right now (moving which way & how fast, hovering, dragging, just clicked, idle
// for N seconds) instead of guessing from one still screenshot.
const LIVE_MOUSE_PATH = path.join(OS_TMP, 'live-mouse.txt');
let mouseProc = null;
let mouse = null;              // latest sample from the hook
let mouseSamples = [];         // rolling cursor path: {t, x, y} (last ~6.5 s)
let mouseActions = [];         // clicks / drags / wheel: {t, text} (last ~25 s)
let mouseLastWrite = 0;
let mouseLastSaved = '';

function stopMouseWatch() {
  const p = mouseProc;
  mouseProc = null;
  if (p) { try { p.kill(); } catch (e) {} }
  mouse = null; mouseSamples = []; mouseActions = []; mouseLastWrite = 0; mouseLastSaved = '';
  try { fs.unlinkSync(LIVE_MOUSE_PATH); } catch (e) {}
}

function ensureMouseWatch() {
  if (mouseProc || !settings.screenEnabled) return;
  try {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const p = spawn(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(APP_DIR, 'engine', 'mouse_watch.ps1')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    mouseProc = p;
    let buf = '';
    p.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) onMouseSample(line);
      }
    });
    p.stderr.on('data', () => {});
    p.on('exit', () => {
      if (mouseProc === p) { mouseProc = null; mouse = null; mouseSamples = []; mouseActions = []; try { fs.unlinkSync(LIVE_MOUSE_PATH); } catch (e) {} }
    });
    logLine('mouse watcher started');
  } catch (e) { mouseProc = null; logLine('mouse watcher failed', e.message); }
}

function mouseDir(ref, x, y) {
  if (!ref) return '';
  const dx = x - ref.x, dy = y - ref.y;
  if (Math.abs(dx) + Math.abs(dy) < 6) return '';
  const h = Math.abs(dx) < Math.abs(dy) * 0.35 ? '' : (dx > 0 ? 'right' : 'left');
  const v = Math.abs(dy) < Math.abs(dx) * 0.35 ? '' : (dy > 0 ? 'down' : 'up');
  return [v, h].filter(Boolean).join('-');
}

function onMouseSample(line) {
  let j;
  try { j = JSON.parse(line); } catch (e) { return; }
  if (!j || typeof j.x !== 'number') return;
  const now = Date.now();
  const prev = mouse;
  const m = {
    at: now, x: j.x, y: j.y, moving: !!j.moving, idle: Number(j.idle) || 0, speed: Number(j.speed) || 0,
    left: !!j.left, right: !!j.right,
    drag: j.drag ? { from: j.drag.from, to: j.drag.to, sec: Number(j.drag.sec) || 0 } : null,
    click: j.click ? { button: String(j.click.button), ago: Number(j.click.ago) || 0, x: j.click.x, y: j.click.y } : null,
    wheelAgo: Number(j.wheelAgo),
  };
  const addAction = (text) => { mouseActions.push({ t: now, text }); if (mouseActions.length > 40) mouseActions.shift(); };
  if (m.click && (!prev || !prev.click || m.click.ago < prev.click.ago - 0.04)) addAction(`${m.click.button} click at (${m.click.x},${m.click.y})`);
  if (m.drag && (!prev || !prev.drag)) addAction(`drag started at (${m.drag.from[0]},${m.drag.from[1]})`);
  if (prev && prev.left && !m.left) addAction(`left button released at (${m.x},${m.y})${prev.drag ? ` after dragging ${prev.drag.sec.toFixed(1)} s from (${prev.drag.from[0]},${prev.drag.from[1]}) to (${prev.drag.to[0]},${prev.drag.to[1]})` : ''}`);
  if (prev && Number.isFinite(m.wheelAgo) && m.wheelAgo < prev.wheelAgo - 0.04) addAction(`mouse wheel at (${m.x},${m.y})`);
  mouse = m;
  mouseSamples.push({ t: now, x: m.x, y: m.y });
  while (mouseSamples.length && now - mouseSamples[0].t > 6500) mouseSamples.shift();
  while (mouseActions.length && now - mouseActions[0].t > 25000) mouseActions.shift();
  if (now - mouseLastWrite >= 240) writeLiveMouse(now);
}

// one-line "what is the mouse doing right now" for the chat context attached to each message
function mouseActivitySummary() {
  if (!mouse) return '';
  const now = Date.now();
  if (now - mouse.at > 2500) return '';
  const parts = [];
  const ref = mouseSamples.find((s) => now - s.t <= 400) || mouseSamples[0];
  if (mouse.moving || mouse.speed > 40) {
    const dir = mouseDir(ref, mouse.x, mouse.y);
    parts.push(`cursor MOVING${dir ? ' ' + dir : ''} at ~${Math.round(mouse.speed)} px/s`);
  } else {
    parts.push(`cursor idle for ${mouse.idle.toFixed(1)} s`);
  }
  parts.push(`at (${mouse.x},${mouse.y})`);
  if (mouse.drag) parts.push(`dragging from (${mouse.drag.from[0]},${mouse.drag.from[1]}) to (${mouse.drag.to[0]},${mouse.drag.to[1]}) for ${mouse.drag.sec.toFixed(1)} s`);
  if (mouse.click && mouse.click.ago <= 3) parts.push(`last ${mouse.click.button} click ${mouse.click.ago.toFixed(1)} s ago at (${mouse.click.x},${mouse.click.y})`);
  return parts.join(', ');
}

function writeLiveMouse(now) {
  if (!mouse || !settings.screenEnabled) return;
  const age = (now - mouse.at) / 1000;
  const ref = mouseSamples.find((s) => now - s.t <= 400) || mouseSamples[0] || mouse;
  const moving = mouse.moving || mouse.speed > 40;
  const dir = moving ? mouseDir(ref, mouse.x, mouse.y) : '';
  const d = getShareDisplay();
  const lines = [];
  lines.push('LIVE MOUSE TRACKER - rewritten about 4x per second while Screen sharing is ON');
  lines.push(`updated: ${new Date(mouse.at).toLocaleTimeString()} (${age.toFixed(1)} s ago)   display: ${d.size.width}x${d.size.height}`);
  lines.push(`cursor: x=${mouse.x} y=${mouse.y}`);
  lines.push(moving
    ? `motion: MOVING${dir ? ' toward ' + dir : ''} at ~${Math.round(mouse.speed)} px/s`
    : `motion: IDLE / hovering (no movement for ${mouse.idle.toFixed(1)} s)`);
  lines.push(`buttons: left=${mouse.left ? 'DOWN' : 'up'} right=${mouse.right ? 'DOWN' : 'up'}`);
  lines.push(mouse.drag ? `drag: IN PROGRESS from (${mouse.drag.from[0]},${mouse.drag.from[1]}) to (${mouse.drag.to[0]},${mouse.drag.to[1]}), ${mouse.drag.sec.toFixed(1)} s so far` : 'drag: none');
  lines.push(mouse.click && mouse.click.ago < 12 ? `last click: ${mouse.click.button} at (${mouse.click.x},${mouse.click.y}), ${mouse.click.ago.toFixed(1)} s ago` : 'last click: none in the last 12 s');
  lines.push(`wheel: ${Number.isFinite(mouse.wheelAgo) && mouse.wheelAgo < 60 ? mouse.wheelAgo.toFixed(1) + ' s ago' : 'not recently'}`);
  lines.push('');
  lines.push('cursor path (oldest -> newest, x,y about every 0.25 s, last 5 s):');
  const trail = [];
  let lastT = 0;
  for (const s of mouseSamples) {
    if (now - s.t > 5000) continue;
    if (s === mouseSamples[mouseSamples.length - 1] || s.t - lastT >= 250) { trail.push(`(${s.x},${s.y})`); lastT = s.t; }
  }
  if (!trail.length) trail.push(`(${mouse.x},${mouse.y})`);
  lines.push(trail.join(' '));
  const acts = mouseActions.filter((a) => now - a.t <= 20000);
  lines.push('');
  lines.push('recent mouse actions (last 20 s, newest last):');
  if (acts.length) for (const a of acts) lines.push(`- ${((now - a.t) / 1000).toFixed(1)} s ago: ${a.text}`);
  else lines.push('- none yet');
  const out = lines.join('\n') + '\n';
  if (out === mouseLastSaved) return;
  mouseLastSaved = out; mouseLastWrite = now;
  try { fs.writeFileSync(LIVE_MOUSE_PATH, out); } catch (e) {}
}

// The screen is only attached when the Screen button is ON, or when the message itself
// asks Madara to look (one-shot), e.g. "what's on my screen?".
const SCREEN_HINT_RE = /\b(screen|screens|screenshot|screen ?shot|monitor|display|look at|take a look|have a look|what do you see|can you see|do you see|see this|watch this|look here|look what|showing|show you)\b/i;
function wantsScreen(text) {
  return SCREEN_HINT_RE.test(String(text || ''));
}

async function waitSessionIdle(sid, timeoutMs = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const s = await ocFetch('/api/session/' + encodeURIComponent(sid), { timeout: 8000 });
      const tt = (s.data && s.data.time) || {};
      const busy = !!(tt.busy && (!tt.idle || tt.busy > tt.idle));
      if (!busy) return true;
    } catch (e) {}
    await sleep(450);
  }
  return false;
}

// ---- natural "voice mode" for spoken prompts: a temporary durable session instruction (OpenCode
// instructions API) makes the model answer like in a real conversation instead of writing an essay.
// It is removed again right after the voice turn, so typed chats keep the normal OpenCode style.
const VOICE_INSTRUCTION = 'The user just talked to you by voice (speech-to-text). Answer like in a real spoken conversation: warm, natural, direct, short — usually 1-3 spoken sentences — no markdown, no lists, no headings, no code blocks, no emojis. Say the useful answer straight away. Tool use is fine, but keep your spoken text short and conversational.';
const VOICE_FALLBACK_PREFIX = '[Voice message — answer naturally and briefly for speech, no markdown or lists] ';
let voiceInstSid = null;
let instChain = Promise.resolve();
function setVoiceInstruction(sid, on) {
  let ok = true;
  instChain = instChain.then(async () => {
    try {
      if (on) {
        if (voiceInstSid === sid) return;
        if (voiceInstSid) {
          const old = voiceInstSid;
          voiceInstSid = null;
          await ocFetch(`/api/experimental/session/${encodeURIComponent(old)}/instructions/entries/voice-mode`, { method: 'DELETE', timeout: 8000 }).catch(() => {});
        }
        await ocFetch(`/api/experimental/session/${encodeURIComponent(sid)}/instructions/entries/voice-mode`, { method: 'PUT', body: { value: VOICE_INSTRUCTION }, timeout: 8000 });
        voiceInstSid = sid;
      } else if (voiceInstSid) {
        const old = voiceInstSid;
        voiceInstSid = null;
        await ocFetch(`/api/experimental/session/${encodeURIComponent(old)}/instructions/entries/voice-mode`, { method: 'DELETE', timeout: 8000 });
      }
    } catch (e) {
      ok = false;
      logLine('voice instruction failed:', e && e.message);
    }
  }).catch(() => { ok = false; });
  return instChain.then(() => ok);
}

function endVoiceTurn() {
  voiceTurn = null;
  setVoiceInstruction(null, false);
}

// Live screen sharing instruction (temporary per-session entry, like voice-mode): tells the model a
// fresh live frame with the cursor ring is at LIVE_SCREEN_PATH and can be looked at any time.
let liveScreenInstSid = null;
const liveScreenCleared = new Set();
function setLiveScreenInstruction(sid, on) {
  instChain = instChain.then(async () => {
    try {
      if (on) {
        const value = `Live screen sharing is ON. Each user message gets a fresh screenshot attached, where the mouse cursor is drawn as a white arrow inside a red ring ("here" / "this" = that spot). In addition, two live files are refreshed continuously while sharing: (1) a LIVE frame of the user's screen about once per second at ${LIVE_SCREEN_PATH} - view/read that image whenever you need to see the user's current screen (even in the middle of a task) to check where they point or whether something looks right now; (2) a LIVE MOUSE TRACKER at ${LIVE_MOUSE_PATH}, rewritten about 4 times per second, with the cursor position, whether it is MOVING (direction + speed) or IDLE, clicks, drags, mouse wheel and the recent cursor path. Whenever the user asks what they or the mouse are doing right now, or while following along with their actions, read ${LIVE_MOUSE_PATH} to see the actual movement (and read it again a moment later to see how it changed) - never guess motion from a single still screenshot. A one-line mouse summary of the moment a message was sent is also appended to the message as "[Live mouse: ...]".`;
        await ocFetch(`/api/experimental/session/${encodeURIComponent(sid)}/instructions/entries/live-screen`, { method: 'PUT', body: { value }, timeout: 8000 });
        liveScreenInstSid = sid;
        liveScreenCleared.delete(sid);
        logLine('live-screen instruction ON', sid.slice(-8));
      } else {
        const old = liveScreenInstSid || sid;
        liveScreenInstSid = null;
        if (old) {
          await ocFetch(`/api/experimental/session/${encodeURIComponent(old)}/instructions/entries/live-screen`, { method: 'DELETE', timeout: 8000 }).catch(() => {});
          liveScreenCleared.add(old);
          logLine('live-screen instruction OFF', old.slice(-8));
        }
      }
    } catch (e) { logLine('live-screen instruction failed:', e && e.message); }
  }).catch(() => {});
  return instChain;
}
function syncLiveScreenInstruction(sid) {
  if (!sid) return;
  if (settings.screenEnabled) {
    if (liveScreenInstSid !== sid) setLiveScreenInstruction(sid, true);
  } else if (liveScreenInstSid || !liveScreenCleared.has(sid)) {
    setLiveScreenInstruction(sid, false);
  }
}

async function handleUserPrompt(text, opts = {}) {
  text = (text || '').trim();
  const extra = Array.isArray(opts.files) ? opts.files : [];
  const isVoice = !!opts.voice;
  if (!text && !extra.length) return;
  const attach = opts.screenshot !== undefined ? opts.screenshot : (!!settings.screenEnabled || wantsScreen(text));
  if (stopSpeech()) { /* main resumed listening via stopSpeech */ }
  if (appState === 'speaking') setAppState('idle');
  if (voiceTurn) endVoiceTurn(); // a new prompt supersedes a reply that was still being streamed/spoken

  try {
    const sid = await resolveSession();
    // don't steer/interrupt a running turn with half-heard fragments: wait until the chat is idle
    await waitSessionIdle(sid, 120000);
    const files = [];
    for (const f of extra) {
      if (f && f.dataUrl) files.push({ uri: String(f.dataUrl), source: { type: 'inline' }, name: f.name || 'image' });
    }
    let screenCtx = null;
    if (attach) {
      try {
        // grab the screenshot (with cursor ring) and what the pointer is on at the same time
        const [dataUrl, ui] = await Promise.all([captureScreenshot(), getUiContext().catch(() => null)]);
        files.push({ uri: dataUrl, source: { type: 'inline' }, name: 'screen.png' });
        screenCtx = ui;
      } catch (e) {
        logLine('screenshot failed', e.message);
        sendToRenderer('chat-event', { kind: 'notice', text: 'Screen capture failed: ' + e.message });
      }
    }
    let sentText = text;
    if (isVoice) {
      const okInst = await setVoiceInstruction(sid, true);
      if (!okInst) sentText = VOICE_FALLBACK_PREFIX + text;
    } else {
      await setVoiceInstruction(null, false); // typed message -> back to normal OpenCode style
    }
    // "here / this" context: which window and which UI element the mouse is pointing at
    if (attach && screenCtx) {
      const bits = [];
      if (screenCtx.window) bits.push('window "' + String(screenCtx.window).slice(0, 80) + '"');
      if (screenCtx.element) bits.push('pointer on "' + String(screenCtx.element).slice(0, 80) + '"' + (screenCtx.type ? ' (' + screenCtx.type + ')' : ''));
      else if (screenCtx.x || screenCtx.y) bits.push('pointer at ' + screenCtx.x + ',' + screenCtx.y);
      if (bits.length) sentText = (sentText ? sentText + '\n\n' : '') + '[Live screen: ' + bits.join('; ') + ']';
    }
    if (attach) {
      const ms = mouseActivitySummary();
      if (ms) sentText = (sentText ? sentText + '\n\n' : '') + '[Live mouse: ' + ms + ']';
    }
    const body = files.length ? { text: sentText, files } : { text: sentText };
    const resp = await ocFetch(`/api/session/${encodeURIComponent(sid)}/prompt`, { method: 'POST', body, timeout: 60000 });
    if (isVoice && resp && resp.data && resp.data.id) {
      voiceTurn = { userId: resp.data.id, offset: 0, done: false, createdAt: Date.now() };
    }
    liveDirty = true;
    setTimeout(() => liveTick(false), 150);
  } catch (e) {
    logLine('prompt failed', e.message);
    sendToRenderer('chat-event', { kind: 'notice', text: 'Could not reach OpenCode: ' + e.message });
  }
}

let promptChain = Promise.resolve();
function enqueuePrompt(text, opts) {
  promptChain = promptChain
    .then(() => handleUserPrompt(text, opts || {}))
    .catch((e) => logLine('prompt queue error', e && e.message));
  return promptChain;
}

// ------------------------------------------------------------------ engine
const STT_MODEL = 'distil-large-v3'; // faster-whisper model (runs on GPU when available, otherwise CPU)

function engineSend(obj) {
  if (engineProc && engineProc.stdin && !engineProc.stdin.destroyed) {
    try { engineProc.stdin.write(JSON.stringify(obj) + '\n'); } catch (e) {}
  }
}

function startEngine() {
  const py = path.join(APP_DIR, '.venv', 'Scripts', 'python.exe');
  const script = path.join(APP_DIR, 'engine', 'voice_engine.py');
  if (!fs.existsSync(py)) { logLine('python venv missing', py); sendToRenderer('chat-event', { kind: 'notice', text: 'Voice engine not installed (.venv missing).' }); return; }
  const errStream = fs.createWriteStream(path.join(LOG_DIR, 'engine.log'), { flags: 'a' });
  const engineArgs = ['-u', script, '--model', STT_MODEL, '--ext-mic'];
  engineProc = spawn(py, engineArgs, {
    cwd: APP_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  });
  engineProc.stdout.setEncoding('utf8');
  engineProc.stdout.on('data', (chunk) => {
    engineBuf += chunk;
    let i;
    while ((i = engineBuf.indexOf('\n')) >= 0) {
      const line = engineBuf.slice(0, i).trim();
      engineBuf = engineBuf.slice(i + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch (e) { continue; }
      onEngineEvent(ev);
    }
  });
  engineProc.stderr.on('data', (d) => { try { errStream.write(d); } catch (e) {} });
  engineProc.on('exit', (code) => {
    logLine('engine exited with code', code);
    engineProc = null;
    engineReady = false;
    sendToRenderer('engine-event', { type: 'exit', code });
  });
  engineSend({ cmd: 'set_wake', enabled: !!settings.wakeEnabled });
  engineSend({ cmd: 'set_muted', muted: !!settings.muted });
  engineSend({ cmd: 'set_gain', gain: Number(settings.micGain) || 1.0 });
}

let engConvActive = false;   // snapshot state for lazily (re)created overlay windows
let engStateCur = 'idle_wake';
let voiceLoadingCur = null;  // 'ears' while Whisper loads

function onEngineEvent(ev) {
  if (ev.type === 'ready') { engineReady = true; }
  if (ev.type === 'state') engStateCur = ev.state || engStateCur;
  if (ev.type === 'conversation') engConvActive = !!ev.active;
  if (ev.type === 'voice_loading') voiceLoadingCur = ev.on ? (ev.what || 'ears') : null;
  if (ev.type === 'tts') {
    const job = activeSpeech;
    const mine = !!(ev.ok && job && job.segIds.has(ev.id));
    if (mine) {
      // one sentence is ready -> renderer plays it right away (queues the next ones)
      job.pending = Math.max(0, job.pending - 1);
      job.queued++;
      lastSpokenAt = Date.now();
      sendToRenderer('tts-play', { id: ev.id, url: pathToFileURL(ev.path).href });
    } else {
      if (job && job.segIds.has(ev.id)) job.pending = Math.max(0, job.pending - 1);
      try { if (ev.path) fs.unlinkSync(ev.path); } catch (e) {}
      if (!ev.ok) {
        logLine('tts failed', ev.error || '');
        if (job && job.segIds.has(ev.id)) { job.segIds.delete(ev.id); maybeFinishSpeech(job); }
      }
    }
    return;
  }
  if (ev.type === 'barge_in') {
    // user started talking over Madara -> cut the audio; the engine is already listening again
    if (activeSpeech) {
      activeSpeech.segIds.clear();
      activeSpeech = null;
      sendToRenderer('tts-stop', {});
      setAppState('idle');
    }
    sendToRenderer('engine-event', ev);
    return;
  }
  if (ev.type === 'transcript') {
    sendToRenderer('engine-event', ev);
    // belt-and-braces: never send our own just-spoken words back as a user message
    if (isOwnEcho(ev.text)) { logLine('echo transcript dropped:', String(ev.text).slice(0, 80)); return; }
    enqueuePrompt(ev.text, { voice: true });
    return;
  }
  sendToRenderer('engine-event', ev);
}

// ------------------------------------------------------------------ system tray
let tray = null;
let trayTip = '';
function trayIconImage() {
  try {
    const p = path.join(APP_DIR, 'assets', 'icon.png');
    if (fs.existsSync(p)) {
      const img = nativeImage.createFromPath(p);
      const r = img.resize({ width: 32, height: 32 });
      return r.isEmpty() ? img : r;
    }
  } catch (e) {}
  return nativeImage.createEmpty();
}
function refreshTray() {
  if (!tray || tray.isDestroyed()) return;
  try {
    const tip = 'OpenCode-Assistant' + (settings.screenEnabled ? ' — screen sharing ON' : '') + (settings.muted ? ' (muted)' : '');
    if (tip !== trayTip) { tray.setToolTip(tip); trayTip = tip; }
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open OpenCode-Assistant', click: () => { try { if (win) { win.show(); win.focus(); } } catch (e) {} } },
      { type: 'separator' },
      { label: 'Mute microphone', type: 'checkbox', checked: !!settings.muted, click: () => applySettings({ muted: !settings.muted }) },
      { label: 'Live screen share', type: 'checkbox', checked: !!settings.screenEnabled, click: () => applySettings({ screenEnabled: !settings.screenEnabled }) },
      { label: 'Floating pill overlay', type: 'checkbox', checked: !!settings.overlayEnabled, click: () => applySettings({ overlayEnabled: !settings.overlayEnabled }) },
      { label: 'Wake words ("Madara" / "Goku")', type: 'checkbox', checked: !!settings.wakeEnabled, click: () => applySettings({ wakeEnabled: !settings.wakeEnabled }) },
      { type: 'separator' },
      { label: 'Quit', click: () => { app.quit(); } },
    ]));
  } catch (e) {}
}
function createTray() {
  try {
    if (tray) return;
    tray = new Tray(trayIconImage());
    tray.setToolTip('OpenCode-Assistant');
    tray.on('click', () => { try { if (win) { if (win.isVisible() && win.isFocused()) win.hide(); else { win.show(); win.focus(); } } } catch (e) {} });
    tray.on('double-click', () => { try { if (win) { win.show(); win.focus(); } } catch (e) {} });
    refreshTray();
  } catch (e) { logLine('tray failed', e && e.message); }
}

// ------------------------------------------------------------------ window
function loadWindowBounds() {
  try {
    const w = settings.window;
    if (!w || !Number.isFinite(w.width) || !Number.isFinite(w.height)) return null;
    if (w.width < 460 || w.height < 640) return null;
    const displays = screen.getAllDisplays();
    const visible = displays.some((d) => {
      const a = d.workArea;
      return w.x < a.x + a.width - 80 && w.x + w.width > a.x + 80 && w.y < a.y + a.height - 40 && w.y + w.height > a.y + 40;
    });
    if (!visible) return null;
    return { x: Math.round(w.x), y: Math.round(w.y), width: Math.round(w.width), height: Math.round(w.height) };
  } catch (e) { return null; }
}

function createWindow() {
  const bounds = loadWindowBounds();
  win = new BrowserWindow({
    width: bounds ? bounds.width : 620,
    height: bounds ? bounds.height : 860,
    ...(bounds ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: 460,
    minHeight: 640,
    center: !bounds,
    title: 'OpenCode-Assistant',
    backgroundColor: '#0b0910',
    show: false,
    autoHideMenuBar: true,
    icon: path.join(APP_DIR, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(APP_DIR, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(APP_DIR, 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    setTimeout(() => { try { logLine('gpu', JSON.stringify(app.getGPUFeatureStatus())); } catch (e) {} }, 2000);
  });
  try {
    win.webContents.on('console-message', (...a) => {
      try {
        const d = a[0] && typeof a[0] === 'object' && 'message' in a[0] ? a[0] : null;
        const lvl = d ? d.level : a[1];
        const msg = d ? d.message : a[2];
        const line = d ? d.lineNumber : a[3];
        const src = d ? d.sourceId : a[4];
        const isErr = lvl === 'error' || lvl === 'warning' || lvl === 3 || lvl === 2;
        if (isErr) logLine('renderer:', String(lvl), String(msg).slice(0, 300), '@', String(src || '').split(/[\\/]/).pop() + ':' + line);
      } catch (e) {}
    });
  } catch (e) {}
  win.on('resize', saveSettingsSoon);
  win.on('move', saveSettingsSoon);
  win.on('close', () => {
    try { if (win && !win.isDestroyed()) { settings.window = win.getBounds(); saveSettings(); } } catch (e) {}
  });
  win.on('closed', () => {
    win = null;
    // closing the main window ends the app (don't leave the overlay/voice engine running orphaned)
    try { if (overlayWin && !overlayWin.isDestroyed()) overlayWin.destroy(); } catch (e) {}
    app.quit();
  });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
}

// ------------------------------------------------------------------ overlay widget
// Created lazily (only when it actually needs to be shown) and destroyed when switched off ->
// no hidden overlay renderer process sitting in RAM.
function ensureOverlay() {
  if (overlayWin && !overlayWin.isDestroyed()) return overlayWin;
  createOverlay();
  return overlayWin;
}
function sendOverlaySnapshot(ow) {
  if (!ow || ow.isDestroyed()) return;
  try {
    const send = (ch, p) => { try { ow.webContents.send(ch, p); } catch (e) {} };
    send('settings-changed', { ...settings, engineReady });
    send('app-state', { state: appState });
    send('live-meta', { busy: live.busy, tool: live.tool });
    send('engine-event', { type: 'conversation', active: engConvActive });
    send('engine-event', { type: 'state', state: engStateCur });
    send('engine-event', { type: 'voice_loading', on: !!voiceLoadingCur, what: voiceLoadingCur || '' });
  } catch (e) {}
}
function createOverlay() {
  const disp = screen.getPrimaryDisplay();
  const w = 392, h = 96;
  let x = Math.round(disp.workArea.x + (disp.workArea.width - w) / 2);
  let y = disp.workArea.y + 10;
  try {
    const s = settings.overlay;
    if (s && Number.isFinite(s.x) && Number.isFinite(s.y)) {
      const displays = screen.getAllDisplays();
      const visible = displays.some((d) => {
        const a = d.workArea;
        return s.x + w > a.x + 40 && s.x < a.x + a.width - 40 && s.y >= a.y - 10 && s.y < a.y + a.height - 30;
      });
      if (visible) { x = Math.round(s.x); y = Math.round(s.y); }
    }
  } catch (e) {}
  overlayWin = new BrowserWindow({
    width: w, height: h, x, y,
    frame: false, transparent: true, resizable: false, movable: true,
    minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(APP_DIR, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  overlayWin.setAlwaysOnTop(true, 'screen-saver');
  overlayWin.setMenu(null);
  overlayWin.loadFile(path.join(APP_DIR, 'overlay', 'overlay.html'));
  overlayWin.webContents.once('did-finish-load', () => { sendOverlaySnapshot(overlayWin); });
  let ovMoveTimer = null;
  overlayWin.on('moved', () => {
    clearTimeout(ovMoveTimer);
    ovMoveTimer = setTimeout(() => {
      try { const b = overlayWin.getBounds(); settings.overlay = { x: b.x, y: b.y }; saveSettings(); } catch (e) {}
    }, 400);
  });
  overlayWin.on('closed', () => { overlayWin = null; });
}

// ------------------------------------------------------------------ IPC
ipcMain.handle('settings:get', () => ({ ...settings, engineReady }));
ipcMain.handle('overlay:show', (ev, show) => {
  if (show && settings.overlayEnabled) {
    const ow = ensureOverlay();
    if (!ow) return;
    if (ow.webContents.isLoading()) {
      ow.webContents.once('did-finish-load', () => { sendOverlaySnapshot(ow); try { if (!ow.isDestroyed() && !ow.isVisible()) ow.showInactive(); } catch (e) {} });
    } else {
      if (!ow.isVisible()) ow.showInactive();
      sendOverlaySnapshot(ow);
    }
  } else if (overlayWin && !overlayWin.isDestroyed() && overlayWin.isVisible()) {
    overlayWin.hide();
  }
});
ipcMain.handle('overlay:stop', () => {
  if (activeSpeech) {
    stopSpeech();
    setAppState('idle');
  } else {
    engineSend({ cmd: 'sleep' });
  }
  return true;
});
ipcMain.handle('tts:started', (ev, id) => {
  if (activeSpeech && activeSpeech.segIds && activeSpeech.segIds.has(id)) {
    engineSend({ cmd: 'tts_playback' }); // real audio output started -> engine learns its echo level from now on
    lastSpokenAt = Date.now();
  }
});
function applySettings(patch) {
  const before = { ...settings };
  const clean = {};
  for (const k of Object.keys(patch || {})) {
    if (k in DEFAULTS) clean[k] = patch[k];
  }
  delete clean.window;
  if ('voice' in clean && /^(goku|rvc|k_goku)/i.test(String(clean.voice || ''))) clean.voice = DEFAULTS.voice;
  settings = { ...settings, ...clean };
  saveSettings();
  if ('wakeEnabled' in clean && before.wakeEnabled !== settings.wakeEnabled) {
    engineSend({ cmd: 'set_wake', enabled: !!settings.wakeEnabled });
  }
  if ('muted' in clean && before.muted !== settings.muted) {
    engineSend({ cmd: 'set_muted', muted: !!settings.muted });
  }
  if ('screenEnabled' in clean && before.screenEnabled !== settings.screenEnabled) {
    resolveSession().then((sid) => syncLiveScreenInstruction(sid)).catch(() => {});
    if (settings.screenEnabled) { ensureMouseWatch(); setTimeout(() => liveScreenTick(), 150); }
    else {
      // privacy: stop sharing -> stop mouse tracking, delete the live frame/mouse files and clear the preview
      try { fs.unlinkSync(LIVE_SCREEN_PATH); } catch (e) {}
      stopMouseWatch();
      sendToRenderer('screen-frame', null);
    }
  }
  if ('micGain' in clean && before.micGain !== settings.micGain) {
    engineSend({ cmd: 'set_gain', gain: Number(settings.micGain) || 1.0 });
  }
  if ('overlayEnabled' in clean && !settings.overlayEnabled) {
    // destroy the overlay window completely (frees its renderer process too)
    try { if (overlayWin && !overlayWin.isDestroyed()) overlayWin.destroy(); } catch (e) {}
    overlayWin = null;
  }
  sendToRenderer('settings-changed', { ...settings, engineReady });
  refreshTray();
  return { ...settings };
}
ipcMain.handle('settings:set', (ev, patch) => applySettings(patch));

// ---- start with Windows (optional)
function autoStartArgs() { return [APP_DIR]; }
ipcMain.handle('autostart:get', () => {
  try { return !!app.getLoginItemSettings({ path: process.execPath, args: autoStartArgs() }).openAtLogin; } catch (e) { return false; }
});
ipcMain.handle('autostart:set', (ev, enabled) => {
  try {
    app.setLoginItemSettings({ openAtLogin: !!enabled, path: process.execPath, args: autoStartArgs(), name: 'OpenCode-Assistant' });
    return !!app.getLoginItemSettings({ path: process.execPath, args: autoStartArgs() }).openAtLogin;
  } catch (e) { return false; }
});

// ---- system stats popup (CPU / GPU temperature + RAM usage)
function quickExec(exe, args, timeout = 4500) {
  return new Promise((resolve) => execFile(exe, args, { timeout, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout || ''))));
}
let sysStatsCache = { at: 0, data: null, busy: false };
let cpuPrevSample = null;
function cpuLoadFromOs() {
  // accurate CPU load % from the delta of os.cpus() times between two samples (like Task Manager)
  try {
    const cpus = os.cpus();
    let idle = 0, total = 0;
    for (const c of cpus) { const t = c.times; idle += t.idle; total += t.user + t.nice + t.sys + t.idle + t.irq; }
    let pct = null;
    if (cpuPrevSample) {
      const dIdle = idle - cpuPrevSample.idle, dTotal = total - cpuPrevSample.total;
      if (dTotal > 0) pct = Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 100)));
    }
    cpuPrevSample = { idle, total };
    return pct;
  } catch (e) { return null; }
}
async function readSysStats() {
  const osCpuLoad = cpuLoadFromOs();
  const total = os.totalmem();
  const free = os.freemem();
  const smiPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'nvidia-smi.exe');
  const smiExe = fs.existsSync(smiPath) ? smiPath : 'nvidia-smi';
  const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const psScript = '$tz=(Get-CimInstance -ClassName Win32_PerfFormattedData_Counters_ThermalZoneInformation | Measure-Object -Property Temperature -Maximum).Maximum; $cpu=(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average; "$tz;$cpu"';
  const [smi, psOut] = await Promise.all([
    quickExec(smiExe, ['--query-gpu=temperature.gpu,utilization.gpu,name', '--format=csv,noheader,nounits'], 3500),
    quickExec(psExe, ['-NoProfile', '-Command', psScript], 5000),
  ]);
  let gpuTemp = null, gpuLoad = null, gpuName = '';
  const firstLine = String(smi || '').trim().split(/\r?\n/)[0] || '';
  const gm = firstLine.match(/^\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*(.+)$/);
  if (gm) { gpuTemp = Math.round(parseFloat(gm[1])); gpuLoad = Math.round(parseFloat(gm[2])); gpuName = gm[3].trim(); }
  let cpuTemp = null, cpuLoad = null;
  const psParts = String(psOut || '').trim().split(/[;\s]+/);
  const tm = (psParts[0] || '').trim().match(/^(\d+(?:[.,]\d+)?)/);
  if (tm) { const k = parseFloat(tm[1].replace(',', '.')); if (k > 250 && k < 420) cpuTemp = Math.round(k - 273.15); }
  const cm = (psParts[1] || '').trim().match(/^(\d+(?:[.,]\d+)?)/);
  if (cm) { const v = parseFloat(cm[1].replace(',', '.')); if (v >= 0 && v <= 100) cpuLoad = Math.round(v); }
  if (osCpuLoad != null) cpuLoad = osCpuLoad;
  const usedGB = (total - free) / 1073741824, totGB = total / 1073741824;
  return {
    cpuTemp, cpuLoad, gpuTemp, gpuLoad, gpuName,
    ramUsedGB: Math.round(usedGB * 10) / 10, ramTotalGB: Math.round(totGB * 10) / 10,
    ramPct: total > 0 ? Math.round((usedGB / totGB) * 100) : 0,
  };
}
ipcMain.handle('sys:stats', async () => {
  const now = Date.now();
  if (sysStatsCache.data && now - sysStatsCache.at < 1200) return sysStatsCache.data;
  if (sysStatsCache.busy) return sysStatsCache.data;
  sysStatsCache.busy = true;
  try {
    const data = await readSysStats();
    sysStatsCache = { at: Date.now(), data, busy: false };
    return data;
  } catch (e) { sysStatsCache.busy = false; return sysStatsCache.data; }
});

// ---- microphone: PCM frames from the renderer (Chromium AEC mic) -> voice engine
ipcMain.on('mic:pcm', (ev, buf) => {
  if (!engineProc || !buf) return;
  try { engineSend({ cmd: 'audio', pcm: Buffer.from(buf).toString('base64') }); } catch (e) {}
});
ipcMain.handle('mic:fallback', () => { engineSend({ cmd: 'mic_fallback' }); return true; });
ipcMain.handle('mic:test', (ev, seconds) => { engineSend({ cmd: 'test_record', seconds: Number(seconds) || 3 }); return true; });
ipcMain.handle('conv:toggle', () => { engineSend({ cmd: 'conv_toggle' }); return true; });
ipcMain.handle('displays:list', () => {
  const primary = screen.getPrimaryDisplay();
  return screen.getAllDisplays().map((d, i) => ({
    id: String(d.id),
    label: (d.id === primary.id ? 'Primary display' : 'Display ' + (i + 1)) + ' — ' + d.size.width + '×' + d.size.height,
    primary: d.id === primary.id,
  }));
});
ipcMain.handle('ptt:start', () => { engineSend({ cmd: 'ptt_start' }); });
ipcMain.handle('ptt:stop', () => { engineSend({ cmd: 'ptt_stop' }); });
ipcMain.handle('text:send', (ev, text, files) => { enqueuePrompt(String(text || ''), { files: Array.isArray(files) ? files : [] }); });
// Saves a downloaded photo/video into the user's Downloads folder.
// Photos arrive here already converted to PNG (forcePng), videos keep their original bytes/format.
const MIME_EXT = {
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv', 'video/x-msvideo': 'avi',
  'video/ogg': 'ogv', 'video/mpeg': 'mpg', 'video/3gpp': '3gp', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
  'image/gif': 'gif', 'image/bmp': 'bmp', 'image/avif': 'avif',
};
ipcMain.handle('media:save', async (ev, payload) => {
  try {
    const p = payload || {};
    const b64 = String(p.base64 || '').replace(/^data:[^,]*,/, '');
    if (!b64) return { ok: false, error: 'no data' };
    const mime = String(p.mime || '').toLowerCase();
    let name = String(p.name || '').trim().replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/^\.+/, '') || 'file';
    const extFromMime = MIME_EXT[mime] || (mime.startsWith('video/') ? mime.split('/')[1].split('+')[0].replace('x-', '') : 'bin');
    if (p.forcePng) {
      name = name.replace(/\.[a-z0-9]{1,6}$/i, '') + '.png';
    } else if (!/\.[a-z0-9]{1,6}$/i.test(name)) {
      name = name + '.' + extFromMime;
    }
    const dir = app.getPath('downloads');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
    const stem = name.replace(/\.[a-z0-9]{1,6}$/i, '');
    const ext = (name.match(/\.[a-z0-9]{1,6}$/i) || ['.bin'])[0];
    let file = path.join(dir, name);
    for (let n = 1; fs.existsSync(file) && n < 1000; n++) file = path.join(dir, `${stem} (${n})${ext}`);
    fs.writeFileSync(file, Buffer.from(b64, 'base64'));
    return { ok: true, path: file, name: path.basename(file) };
  } catch (e) {
    logLine('media:save failed', e && e.message);
    return { ok: false, error: e && e.message };
  }
});
ipcMain.handle('media:get', async (ev, sid, msgId) => {
  const key = sid + '|' + msgId;
  if (mediaCache.has(key)) return mediaCache.get(key);
  let media = { images: [], videos: [] };
  try {
    if (sid === live.sessionId && (rawImages.has(msgId) || rawVideos.has(msgId))) {
      media = { images: rawImages.get(msgId) || [], videos: rawVideos.get(msgId) || [] };
    } else {
      const m = await ocFetch(`/api/session/${encodeURIComponent(sid)}/message/${encodeURIComponent(msgId)}`, { timeout: 12000 });
      const data = (m && (m.data || m)) || {};
      const files = Array.isArray(data.files) ? data.files : [];
      for (const f of files) {
        if (!f || !f.data) continue;
        const mime = String(f.mime || '');
        if (mime.startsWith('image/')) media.images.push('data:' + (f.mime || 'image/png') + ';base64,' + f.data);
        else if (mime.startsWith('video/')) media.videos.push({ url: 'data:' + mime + ';base64,' + f.data, name: f.name || 'video' });
      }
    }
  } catch (e) { logLine('media:get failed', e.message); }
  if (media.images.length || media.videos.length) capSet(mediaCache, key, media, 80);
  return media;
});
ipcMain.handle('conv:end', () => { engineSend({ cmd: 'sleep' }); });
ipcMain.handle('tts:done', (ev, id, cancelled) => {
  const job = activeSpeech;
  if (!job) return;
  if (cancelled) {
    // renderer dropped its playback queue (push-to-talk pressed): cancel the whole speech job
    activeSpeech = null;
    job.segIds.clear();
    engineSend({ cmd: 'listen_resume' });
    if (appState === 'speaking') setAppState('idle');
    return;
  }
  if (id && job.segIds.has(id)) {
    job.segIds.delete(id);
    job.queued = Math.max(0, job.queued - 1);
    lastSpokenAt = Date.now();
    if (job.ended) engineSend({ cmd: 'tts_playback' }); // hint: playback still continuing (keeps echo gate on)
    maybeFinishSpeech(job);
  }
});
ipcMain.handle('voice:test', () => {
  if (stopSpeech()) { if (appState === 'speaking') setAppState('idle'); }
  speakText("Hmph. Madara here. I can see your screen — so tell me what you need.", true);
});
ipcMain.handle('speak:last', () => {
  if (activeSpeech) {
    stopSpeech();
    setAppState('idle');
    return false;
  }
  if (!lastAssistantText) return false;
  speakText(lastAssistantText, true);
  return true;
});
ipcMain.handle('live:refresh', async () => { await liveTick(true); return true; });
ipcMain.handle('model:variant', async (ev, variant) => {
  const v = String(variant || '').trim().toLowerCase();
  if (!v || !/^[a-z0-9_-]{1,24}$/.test(v)) return false;
  try {
    const sid = await resolveSession();
    const sres = await ocFetch('/api/session/' + encodeURIComponent(sid), { timeout: 12000 });
    const m = (sres && sres.data && sres.data.model) || {};
    const mid = m.id || settings.modelId;
    const pid = m.providerID || settings.providerId;
    const info = await modelInfo(pid, mid);
    if (!info.variants || !info.variants.includes(v)) {
      logLine('model:variant rejected (not offered by ' + mid + '):', v);
      sendToRenderer('chat-event', { kind: 'notice', text: 'Effort "' + v + '" is not available for ' + (info.name || mid) });
      return false;
    }
    await ocFetch(`/api/session/${encodeURIComponent(sid)}/model`, {
      method: 'POST',
      body: { model: { id: mid, providerID: pid, variant: v } },
      timeout: 15000,
    });
    await liveTick(true);
    return true;
  } catch (e) {
    logLine('model:variant failed', e.message);
    sendToRenderer('chat-event', { kind: 'notice', text: 'Could not change effort: ' + e.message });
    return false;
  }
});
ipcMain.handle('session:select', async (ev, id) => {
  const sid = String(id || '').trim();
  if (!sid) return false;
  try {
    selectedSessionId = sid;
    selectedAt = Date.now();
    if (stopSpeech()) { if (appState === 'speaking') setAppState('idle'); }
    await liveTick(true);
    return true;
  } catch (e) {
    logLine('session:select failed', e.message);
    return false;
  }
});
ipcMain.handle('commands:list', async (ev, force) => {
  const list = await getCommands(!!force);
  return { list, dir: commandsCache.dir };
});
ipcMain.handle('command:run', async (ev, name, args) => {
  try {
    const sid = await resolveSession();
    const cmdName = String(name || '').replace(/^\//, '').trim();
    if (!cmdName) return false;
    if (stopSpeech()) { if (appState === 'speaking') setAppState('idle'); }
    await ocFetch(`/api/session/${encodeURIComponent(sid)}/command`, { method: 'POST', body: { name: cmdName, text: String(args || '') }, timeout: 30000 });
    setTimeout(() => liveTick(false), 150);
    return true;
  } catch (e) {
    logLine('command:run failed', e.message);
    sendToRenderer('chat-event', { kind: 'notice', text: 'Command failed: ' + e.message });
    return false;
  }
});
ipcMain.handle('app:info', () => ({ version: app.getVersion(), logs: LOG_DIR, engineReady, appState, electron: process.versions.electron }));

// ------------------------------------------------------------------ selftest
const SELFTEST = !!process.env.DA_SELFTEST;
const SELFTEST_LOG = path.join(LOG_DIR, 'selftest.log');
let stSawSpeaking = false;
function stLog(...a) {
  try { fs.appendFileSync(SELFTEST_LOG, `[${new Date().toISOString()}] ${a.join(' ')}\n`); } catch (e) {}
}
async function runSelfTest() {
  try { fs.writeFileSync(SELFTEST_LOG, ''); } catch (e) {}
  stLog('=== selftest start ===');
  const origSend = sendToRenderer;
  sendToRenderer = function (ch, p) {
    try {
      if (ch === 'app-state') { if (p.state === 'speaking') stSawSpeaking = true; stLog('app-state', p.state); }
      else if (ch === 'engine-event' && p.type !== 'level') stLog('engine', p.type, p.state || p.text || '');
      else if (ch === 'tts-play') stLog('tts-play', p.id);
      else if (ch === 'live-reset') stLog('live-reset', 'items=' + (p.items || []).length, 'tabs=' + (p.tabs || []).length, 'busy=' + p.busy);
      else if (ch === 'live-delta') stLog('live-delta', 'upd=' + (p.updated || []).length, 'ins=' + (p.inserted || []).length, 'rem=' + (p.removed || []).length, 'busy=' + p.busy);
      else if (ch === 'live-meta') stLog('live-meta', 'busy=' + p.busy, 'tool=' + (p.tool || '-'));
      else if (ch === 'chat-event') stLog('chat', p.kind, JSON.stringify(p.text || '').slice(0, 160));
    } catch (e) {}
    return origSend(ch, p);
  };
  const wait = async (cond, ms, label) => {
    const t = Date.now();
    while (Date.now() - t < ms) { if (cond()) return true; await sleep(300); }
    stLog('TIMEOUT waiting for', label);
    return false;
  };
  await wait(() => engineReady, 60000, 'engine ready');
  stLog('engineReady=', engineReady);
  // dedicated throwaway session so the selftest never touches the real chat
  try {
    await refreshModelCatalog(true);
    const c = await ocFetch('/api/session', { method: 'POST', body: { title: 'OpenCode-Assistant-selftest', model: pickModelForNewSession(), location: { directory: workspaceDir() } } });
    selftestSessionId = c.data.id;
    stLog('selftest session', selftestSessionId);
  } catch (e) { stLog('selftest session failed', e.message); }
  live.sig = '';
  await liveTick(true);
  // voice prompt -> natural voice mode + streamed sentence-by-sentence TTS (starts with the text)
  enqueuePrompt('Self test: reply with exactly this text and nothing else: READY. Everything works fine.', { screenshot: true, voice: true });
  await wait(() => live.items.some((it) => it.role === 'assistant' && it.text && /READY/i.test(it.text)), 90000, 'assistant reply');
  await wait(() => stSawSpeaking, 90000, 'tts speaking started');
  await wait(() => appState === 'idle' && !activeSpeech, 60000, 'idle after speak');
  stLog('final appState=', appState);
  await sleep(1200);
  try { if (selftestSessionId) await ocFetch('/api/session/' + selftestSessionId, { method: 'DELETE' }); } catch (e) {}
  stLog('=== selftest done ===');
  app.quit();
}

// ------------------------------------------------------------------ lifecycle
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  });

  app.whenReady().then(() => {
    startupHousekeeping();
    migrateLegacyUserData();
    loadSettings();
    Menu.setApplicationMenu(null);
    try {
      const { session } = require('electron');
      session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(permission === 'media' || permission === 'audioCapture'));
      session.defaultSession.setPermissionCheckHandler((wc, permission) => permission === 'media' || permission === 'audioCapture');
    } catch (e) {}
    createWindow();
    createTray();
    startEngine();
    win.webContents.once('did-finish-load', () => { setTimeout(() => liveTick(true), 500); });
    // live updates are driven by OpenCode's event stream (SSE, instant). This poll is only a fallback:
    // every 0.8 s while SSE is down, otherwise a light 5 s safety refresh (no unnecessary requests).
    let pollN = 0;
    setInterval(() => {
      pollN++;
      if (!evConnected || pollN % 10 === 0) liveTick(false);
    }, 800);
    setInterval(() => { liveScreenTick(); }, 1000);
    startEventStream();
    if (SELFTEST) {
      win.webContents.once('did-finish-load', () => setTimeout(runSelfTest, 1500));
    }
  });

  app.on('window-all-closed', () => { app.quit(); });
  app.on('before-quit', () => {
    // privacy: never leave the live screen frame / mouse tracker on disk after quitting
    try { fs.unlinkSync(LIVE_SCREEN_PATH); } catch (e) {}
    stopMouseWatch();
    try { if (tray && !tray.isDestroyed()) tray.destroy(); } catch (e) {}
    try { engineSend({ cmd: 'shutdown' }); } catch (e) {}
    setTimeout(() => { try { if (engineProc) engineProc.kill(); } catch (e) {} }, 400);
  });
}
