/* OpenCode-Assistant renderer
 * LIVE projection of the active OpenCode chat (DeepSeek 4.1): full history, streaming markdown,
 * tool activity lines, photos, tabs, slash commands, effort selector + voice/walkie-talkie UI.
 * Incremental DOM updates (no full re-render) so it stays smooth while the model streams.
 */
const $ = (id) => document.getElementById(id);

const SHARINGAN_SVG = `<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="#0c0912" stroke="#ff3b4e" stroke-width="2.5"/><circle cx="32" cy="32" r="21" fill="#d81f33"/><circle cx="32" cy="32" r="21" fill="none" stroke="#170a10" stroke-width="2.5"/><circle cx="32" cy="32" r="6.5" fill="#120810"/><g fill="#120810"><g transform="rotate(0 32 32)"><circle cx="40" cy="20" r="4.4"/><circle cx="35.6" cy="23.4" r="2.3"/></g><g transform="rotate(120 32 32)"><circle cx="40" cy="20" r="4.4"/><circle cx="35.6" cy="23.4" r="2.3"/></g><g transform="rotate(240 32 32)"><circle cx="40" cy="20" r="4.4"/><circle cx="35.6" cy="23.4" r="2.3"/></g></g></svg>`;

const COPY_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>`;
const CHECK_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5l5.5 5.5L20 6.5"/></svg>`;
const CHAT_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 8.6 8.6 0 0 1-3.9-.9L3 20l1.1-4.4A8.3 8.3 0 0 1 3 11.5 8.4 8.4 0 0 1 12 3a8.4 8.4 0 0 1 9 8.5z"/></svg>`;
const DL_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M4 20h16"/></svg>`;
let lightboxState = null;

let S = null;
let engineReady = false;
let engineDead = false;
let appState = 'idle';          // 'idle' | 'speaking'
let engineState = 'idle_wake';
let convActive = false;         // live conversation: no wake word needed until stopped
let live = { items: [], busy: false, tool: null, title: '', sessionId: null, tabs: [], variant: null, modelId: null, providerId: null, modelName: '', variants: [] };
let commands = [];
let pendingFiles = [];          // photos attached in the app (not yet sent)
let slashItems = [];
let slashIdx = 0;
let slashOpen = false;
let variantBusy = false;
const VARIANTS = ['low', 'high', 'max'];

let pttActive = false;
let pttLatched = false;
let pttHeldAt = 0;
let kbdPtt = false;
let latchStopOnUp = false;
let audioPlaying = null;
let lastOverlayShow = null;
let lastMuteNoticeAt = 0;
let lastTabsSig = '';
let voiceLoading = null;         // 'ears' while Whisper loads
let sysTimer = 0;

// incremental live chat state
const liveEls = new Map();      // item id -> record
const mediaCache = new Map();   // "sid|msgId" -> [dataUrl]
const mediaRequested = new Set();
let showingEmpty = true;

const chat = $('chat');
const audio = $('ttsAudio');
const micBtn = $('micBtn');
const micLabel = $('micLabel');
const micSub = $('micSub');
const screenBtn = $('screenBtn');

// ------------------------------------------------------------------ audio fx
let actx = null;
function beep(freq, dur, vol, when = 0, type = 'sine') {
  try {
    if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
    const o = actx.createOscillator();
    const g = actx.createGain();
    o.type = type;
    o.frequency.value = freq;
    g.gain.value = 0;
    o.connect(g); g.connect(actx.destination);
    const t = actx.currentTime + when;
    g.gain.linearRampToValueAtTime(vol, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.start(t); o.stop(t + dur + 0.05);
  } catch (e) {}
}
function chime() { beep(880, 0.13, 0.12, 0, 'sine'); beep(1318.5, 0.24, 0.12, 0.11, 'sine'); beep(1760, 0.3, 0.06, 0.2, 'sine'); }
function blip(f, d, v) { beep(f, d, v, 0, 'triangle'); }

// ------------------------------------------------------------------ markdown
try { marked.setOptions({ gfm: true, breaks: true }); } catch (e) {}
function renderMarkdown(text) {
  const src = String(text || '');
  try {
    const html = marked.parse(src);
    return DOMPurify.sanitize(html, { ADD_ATTR: ['target'] });
  } catch (e) {
    const d = document.createElement('div');
    d.textContent = src;
    return d.innerHTML;
  }
}
function onMdClick(e) {
  const a = e.target && e.target.closest ? e.target.closest('a') : null;
  if (a && a.href) { e.preventDefault(); try { window.open(a.href, '_blank'); } catch (err) {} }
}
function onMdImageClick(e) {
  const img = e.target && e.target.tagName === 'IMG' ? e.target : null;
  if (img && img.src) { e.preventDefault(); openLightbox(img.src, 'image'); }
}

// ------------------------------------------------------------------ init
window.addEventListener('DOMContentLoaded', init);

// Draw the mouse cursor + a highlight ring onto a screenshot (main asks for this when capturing).
// Screen captures normally never contain the pointer, but when you say "here, this is buggy" and point
// at something, the model needs to see where you point.
window.__composeShot = async (pngUrl, cx, cy, w, h) => {
  try {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = pngUrl; });
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0, w, h);
    // soft highlight ring around the pointer position
    g.beginPath(); g.arc(cx, cy, 26, 0, Math.PI * 2);
    g.fillStyle = 'rgba(255, 59, 78, 0.20)'; g.fill();
    g.lineWidth = 6; g.strokeStyle = 'rgba(255, 255, 255, 0.95)'; g.stroke();
    g.beginPath(); g.arc(cx, cy, 26, 0, Math.PI * 2);
    g.lineWidth = 3; g.strokeStyle = '#ff3b4e'; g.stroke();
    // classic pointer arrow, enlarged so it stays visible after downscaling
    g.save();
    g.translate(cx, cy);
    g.scale(1.7, 1.7);
    g.beginPath();
    g.moveTo(0, 0); g.lineTo(0, 19); g.lineTo(4.6, 14.6); g.lineTo(7.8, 21.6); g.lineTo(10.4, 20.4); g.lineTo(7.2, 13.6); g.lineTo(13.2, 13.2);
    g.closePath();
    g.fillStyle = '#ffffff'; g.fill();
    g.lineWidth = 1.6; g.lineJoin = 'round'; g.strokeStyle = '#111111'; g.stroke();
    g.restore();
    return c.toDataURL('image/png');
  } catch (e) {
    return pngUrl;
  }
};

async function init() {
  S = await window.api.getSettings();
  engineReady = !!S.engineReady;
  syncControls();
  renderStatus();

  window.api.onEngine(onEngine);
  window.api.onChat(onChat);
  window.api.onLiveReset(onLiveReset);
  window.api.onLiveDelta(onLiveDelta);
  window.api.onLiveMeta(onLiveMeta);
  window.api.onAppState((d) => { appState = d.state; renderStatus(); });
  window.api.onTtsPlay((d) => onTtsPlay(d));
  window.api.onTtsStop(() => stopAudio(false));
  window.api.onScreenFrame((p) => onScreenFrame(p));
  window.api.onSettings((s) => {
    const prevDev = S ? S.micDeviceId : undefined;
    S = s;
    syncControls();
    renderStatus();
    if (prevDev !== undefined && prevDev !== s.micDeviceId) startRendererMic();
  });

  bindUI();
  startRendererMic();
  startMicMeter();
  loadCommands(false).catch(() => {});
  setTimeout(() => { try { $('textInput').focus(); } catch (e) {} }, 300);
}

function noticeMuted() {
  const now = Date.now();
  if (now - lastMuteNoticeAt < 2500) return;
  lastMuteNoticeAt = now;
  addNotice('Microphone is muted — press “Muted” / “Mic On” (or Ctrl+M) to listen again.');
  blip(220, 0.08, 0.08);
}

async function toggleMute() {
  S = await window.api.setSettings({ muted: !S.muted });
  syncControls();
  renderStatus();
  blip(S.muted ? 320 : 720, 0.06, 0.08);
}

// ------------------------------------------------------------------ attachments (photos)
function fileToPending(file) {
  return new Promise((resolve) => {
    if (!file) { resolve(); return; }
    const type = file.type || '';
    if (!type.startsWith('image/')) { addNotice('Only image files can be attached: ' + (file.name || 'file')); resolve(); return; }
    if (file.size > 15 * 1024 * 1024) { addNotice('Photo is too large (max 15 MB): ' + (file.name || 'image')); resolve(); return; }
    const fr = new FileReader();
    fr.onload = () => {
      pendingFiles.push({ id: 'f_' + Date.now() + '_' + Math.random().toString(36).slice(2), name: file.name || 'photo.png', mime: type, dataUrl: String(fr.result) });
      renderAttachRow();
      resolve();
    };
    fr.onerror = () => { addNotice('Could not read ' + (file.name || 'image')); resolve(); };
    fr.readAsDataURL(file);
  });
}
async function addFilesFromList(list) {
  for (const f of Array.from(list || [])) await fileToPending(f);
}
function renderAttachRow() {
  const row = $('attachRow');
  if (!row) return;
  row.innerHTML = '';
  if (!pendingFiles.length) { row.classList.add('hidden'); return; }
  row.classList.remove('hidden');
  for (const p of pendingFiles) {
    const chip = document.createElement('div');
    chip.className = 'attach-chip';
    const img = document.createElement('img');
    img.src = p.dataUrl; img.alt = p.name;
    const nm = document.createElement('span');
    nm.className = 'attach-name'; nm.textContent = p.name;
    const x = document.createElement('button');
    x.className = 'attach-x'; x.title = 'Remove'; x.textContent = '✕';
    x.addEventListener('click', () => { pendingFiles = pendingFiles.filter((q) => q.id !== p.id); renderAttachRow(); });
    chip.appendChild(img); chip.appendChild(nm); chip.appendChild(x);
    row.appendChild(chip);
  }
}

// ------------------------------------------------------------------ bind UI
function bindUI() {
  $('muteBtn').addEventListener('click', toggleMute);
  $('micToggleBtn').addEventListener('click', toggleMute);
  $('convEndBtn').addEventListener('click', () => window.api.conversationEnd());

  $('overlayBtn').addEventListener('click', async () => {
    S = await window.api.setSettings({ overlayEnabled: !(S && S.overlayEnabled) });
    syncControls();
    renderStatus();
    blip(S.overlayEnabled ? 880 : 520, 0.05, 0.07);
  });
  $('setOverlay').addEventListener('change', async (e) => {
    S = await window.api.setSettings({ overlayEnabled: e.target.checked });
    syncControls();
    renderStatus();
  });
  $('wakeToggle').addEventListener('click', async () => {
    S = await window.api.setSettings({ wakeEnabled: !S.wakeEnabled });
    syncControls();
    renderStatus();
  });
  screenBtn.addEventListener('click', async () => {
    S = await window.api.setSettings({ screenEnabled: !S.screenEnabled });
    syncControls();
    blip(S.screenEnabled ? 880 : 520, 0.05, 0.07);
  });

  // composer
  const input = $('textInput');
  const autoGrow = () => {
    try {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 150) + 'px';
    } catch (e) {}
  };
  const send = () => {
    const t = input.value.trim();
    if (!t && !pendingFiles.length) return;
    input.value = '';
    autoGrow();
    hideSlash();
    if (t && !pendingFiles.length) {
      const m = t.match(/^\/([A-Za-z0-9_\-]+)(?:\s+([\s\S]*))?$/);
      if (m) { window.api.runCommand(m[1], (m[2] || '').trim()); return; }
    }
    const files = pendingFiles.map((p) => ({ name: p.name, mime: p.mime, dataUrl: p.dataUrl }));
    pendingFiles = [];
    renderAttachRow();
    window.api.sendText(t, files);
  };
  $('sendBtn').addEventListener('click', send);
  $('effortBtn').addEventListener('click', cycleEffort);
  $('attachBtn').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await addFilesFromList(files);
  });
  // paste photos (Ctrl+V)
  window.addEventListener('paste', (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    const files = [];
    for (const it of items) {
      if (it.kind === 'file') { const f = it.getAsFile(); if (f && (f.type || '').startsWith('image/')) files.push(f); }
    }
    if (files.length) { e.preventDefault(); addFilesFromList(files); }
  });
  // drag & drop photos
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); }
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) e.preventDefault();
  });
  window.addEventListener('dragleave', (e) => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) document.body.classList.remove('dragging');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) addFilesFromList(e.dataTransfer.files);
  });

  input.addEventListener('input', () => { slashIdx = 0; updateSlash(); autoGrow(); });
  input.addEventListener('focus', () => { if (!commands.length) loadCommands(true); else updateSlash(); });
  input.addEventListener('keydown', (e) => {
    if (slashOpen && slashItems.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveSlash(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); moveSlash(-1); return; }
      if (e.key === 'Tab') { e.preventDefault(); completeSlash(); return; }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); runSlashItem(slashItems[slashIdx]); return; }
      if (e.key === 'Escape') { e.preventDefault(); hideSlash(); return; }
    }
    if (e.key === 'Enter') {
      // Shift+Enter (left or right Shift) = new line; plain Enter = send
      if (e.shiftKey) return;
      e.preventDefault();
      send();
    } else if (e.key === 'Escape') hideSlash();
  });

  // push-to-talk button
  micBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { micBtn.setPointerCapture(e.pointerId); } catch (err) {}
    if (S && S.muted) { noticeMuted(); return; }
    if (pttActive) { latchStopOnUp = true; return; }
    pttHeldAt = Date.now();
    latchStopOnUp = false;
    startPtt();
  });
  const release = () => {
    if (!pttActive) { latchStopOnUp = false; return; }
    if (latchStopOnUp) { latchStopOnUp = false; endPtt(); return; }
    if (Date.now() - pttHeldAt < 350) {
      pttLatched = true;
      renderStatus();
      updateMicVisual();
    } else endPtt();
  };
  micBtn.addEventListener('pointerup', release);
  micBtn.addEventListener('pointercancel', () => { latchStopOnUp = false; if (pttActive) endPtt(); });
  micBtn.addEventListener('contextmenu', (e) => e.preventDefault());

  // global keys
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'm' || e.key === 'M')) {
      e.preventDefault();
      toggleMute();
      return;
    }
    if (e.key === '#' || (e.code === 'Digit3' && e.shiftKey)) {
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (!$('settingsModal').classList.contains('hidden')) return;
      if (e.repeat) return;
      if (S && S.muted) { noticeMuted(); return; }
      kbdPtt = true;
      if (!pttActive) { pttHeldAt = Date.now(); latchStopOnUp = false; startPtt(); }
    }
    if (e.key === 'Escape') {
      if ($('sysPop') && !$('sysPop').classList.contains('hidden')) { toggleSysPop(false); return; }
      if (!$('lightbox').classList.contains('hidden')) { closeLightbox(); return; }
      if (!$('settingsModal').classList.contains('hidden')) { closeSettings(); return; }
      if (pttActive) { endPtt(); return; }
      if (convActive) { window.api.conversationEnd(); return; }
    }
  });
  window.addEventListener('keyup', (e) => {
    if ((e.key === '#' || (e.code === 'Digit3' && e.shiftKey)) && kbdPtt) {
      kbdPtt = false;
      if (pttActive && !pttLatched) endPtt();
    }
  });

  // Speak button: read the last reply aloud (only on demand) / stop speaking
  $('speakBtn').addEventListener('click', async () => {
    const wasSpeaking = appState === 'speaking';
    const ok = await window.api.speakLast();
    if (!wasSpeaking && !ok) blip(300, 0.05, 0.06);
    updateSpeakBtn();
  });

  // settings modal
  $('settingsBtn').addEventListener('click', openSettings);
  $('closeSettings').addEventListener('click', closeSettings);
  $('settingsModal').addEventListener('click', (e) => { if (e.target.id === 'settingsModal') closeSettings(); });
  $('setVoice').addEventListener('change', async (e) => { S = await window.api.setSettings({ voice: e.target.value }); });
  $('setRate').addEventListener('change', async (e) => { S = await window.api.setSettings({ rate: e.target.value }); });
  $('setPitch').addEventListener('change', async (e) => { S = await window.api.setSettings({ pitch: e.target.value }); });
  $('setSpeak').addEventListener('change', async (e) => { S = await window.api.setSettings({ speakEnabled: e.target.checked }); syncControls(); });
  $('setScreen').addEventListener('change', async (e) => { S = await window.api.setSettings({ screenEnabled: e.target.checked }); syncControls(); });
  $('setWake').addEventListener('change', async (e) => { S = await window.api.setSettings({ wakeEnabled: e.target.checked }); syncControls(); renderStatus(); });
  $('testVoiceBtn').addEventListener('click', () => window.api.testVoice());
  ['bmcLink', 'bmcTop'].forEach((id) => { const el = $(id); if (el) el.addEventListener('click', (e) => { e.preventDefault(); try { window.open('https://buymeacoffee.com/sintravr', '_blank'); } catch (err) {} }); });
  $('newChatBtn').addEventListener('click', async () => { closeSettings(); await window.api.refreshLive(); });

  // microphone & screen-sharing settings
  $('setMic').addEventListener('change', async (e) => {
    S = await window.api.setSettings({ micDeviceId: e.target.value });
    startRendererMic();
  });
  $('setGain').addEventListener('input', (e) => { $('setGainVal').textContent = (Number(e.target.value) || 1).toFixed(1) + '×'; });
  $('setGain').addEventListener('change', async (e) => {
    S = await window.api.setSettings({ micGain: Number(e.target.value) || 1 });
  });
  $('setDisplay').addEventListener('change', async (e) => {
    S = await window.api.setSettings({ screenDisplayId: e.target.value });
  });
  $('micTestBtn').addEventListener('click', () => {
    $('micTestOut').textContent = 'Recording 3 s — speak now…';
    window.api.micTest(3);
  });

  // TTS audio events
  audio.addEventListener('ended', () => onAudioEnded());
  audio.addEventListener('error', () => onAudioEnded());
  audio.addEventListener('playing', () => { if (audioPlaying) window.api.ttsStarted(audioPlaying.id); });

  $('lightbox').addEventListener('click', closeLightbox);
  $('lightboxImg').addEventListener('click', (e) => e.stopPropagation());
  $('lightboxDl').addEventListener('click', (e) => {
    e.stopPropagation();
    if (lightboxState) downloadPhotoPng(lightboxState.src, lightboxState.name);
  });

  // system monitor popup (click the logo) + start with Windows
  $('brandBtn').addEventListener('click', (e) => { e.stopPropagation(); toggleSysPop(); });
  document.addEventListener('click', (e) => {
    const pop = $('sysPop');
    if (!pop || pop.classList.contains('hidden')) return;
    if (e.target && e.target.closest && (e.target.closest('#sysPop') || e.target.closest('#brandBtn'))) return;
    toggleSysPop(false);
  });
  $('setAutoStart').addEventListener('change', async (e) => {
    const v = await window.api.setAutoStart(e.target.checked);
    e.target.checked = !!v;
  });

  // scroll-to-latest button + live screen preview (PiP)
  chat.addEventListener('scroll', onChatScroll, { passive: true });
  $('scrollDownBtn').addEventListener('click', scrollToLatest);
  $('livePreview').addEventListener('click', () => { if (liveFrameUrl) openLightbox(liveFrameUrl, 'live-screen.png'); });
}

// ------------------------------------------------------------------ microphone (AEC via Chromium getUserMedia)
// The mic is captured here with echoCancellation: true -> Chromium's WebRTC AEC cancels the TTS audio
// played by this very window (and noiseSuppression removes hiss). 16 kHz int16 frames (480 samples = 30 ms)
// are sent to the voice engine, which runs VAD / STT on them.
let micStream = null, micCtx = null, micSrc = null, micSp = null, micSink = null;
let micLocalLevel = 0;
let micStarting = false;
async function startRendererMic() {
  stopRendererMic();
  if (micStarting) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { try { window.api.micFallback(); } catch (e) {} return; }
  micStarting = true;
  try {
    const constraints = {
      audio: {
        echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1,
        ...(S && S.micDeviceId ? { deviceId: { exact: S.micDeviceId } } : {}),
      },
      video: false,
    };
    micStream = await navigator.mediaDevices.getUserMedia(constraints);
    micCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (micCtx.state === 'suspended') { try { await micCtx.resume(); } catch (e) {} }
    micSrc = micCtx.createMediaStreamSource(micStream);
    const sp = micCtx.createScriptProcessor(1024, 1, 1);
    const ratio = micCtx.sampleRate / 16000;
    const acc = [];
    sp.onaudioprocess = (ev) => {
      const inp = ev.inputBuffer.getChannelData(0);
      const outLen = Math.floor(inp.length / ratio);
      let sum = 0;
      for (let i = 0; i < outLen; i++) {
        const v = inp[Math.floor(i * ratio)];
        acc.push(v);
        sum += v * v;
      }
      micLocalLevel = Math.sqrt(sum / Math.max(1, outLen));
      while (acc.length >= 480) {
        const chunk = acc.splice(0, 480);
        const i16 = new Int16Array(480);
        for (let i = 0; i < 480; i++) {
          const s = Math.max(-1, Math.min(1, chunk[i]));
          i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        try { window.api.sendMicPcm(i16.buffer); } catch (e) {}
      }
      if (acc.length > 4000) acc.length = 0;
    };
    micSrc.connect(sp);
    micSink = micCtx.createGain();
    micSink.gain.value = 0;
    sp.connect(micSink);
    micSink.connect(micCtx.destination);
    micSp = sp;
  } catch (e) {
    micStream = null;
    try { window.api.micFallback(); } catch (err) {}
    setTimeout(() => { startRendererMic(); }, 6000); // retry (e.g. device was unplugged / busy)
  } finally {
    micStarting = false;
  }
}
function stopRendererMic() {
  try { if (micSp) { micSp.disconnect(); micSp.onaudioprocess = null; } } catch (e) {}
  try { if (micSrc) micSrc.disconnect(); } catch (e) {}
  try { if (micSink) micSink.disconnect(); } catch (e) {}
  try { if (micStream) micStream.getTracks().forEach((t) => t.stop()); } catch (e) {}
  try { if (micCtx) micCtx.close(); } catch (e) {}
  micSp = micSrc = micSink = micStream = micCtx = null;
  micLocalLevel = 0;
}

// settings helpers: input devices, displays, live input meter
let micLevelTimer = null;
async function populateDevices() {
  const sel = $('setMic');
  if (!sel) return;
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    const cur = (S && S.micDeviceId) || '';
    sel.innerHTML = '';
    const first = document.createElement('option');
    first.value = ''; first.textContent = 'System default microphone';
    sel.appendChild(first);
    devs.forEach((d, i) => {
      if (!d.deviceId || d.deviceId === 'default') return;
      const o = document.createElement('option');
      o.value = d.deviceId; o.textContent = d.label || ('Microphone ' + (i + 1));
      sel.appendChild(o);
    });
    sel.value = cur;
    if (sel.value !== cur) sel.value = '';
  } catch (e) {}
}
async function populateDisplays() {
  const sel = $('setDisplay');
  if (!sel) return;
  try {
    const list = await window.api.listDisplays();
    const cur = (S && S.screenDisplayId) || '';
    sel.innerHTML = '<option value="">Primary display</option>';
    for (const d of (list || [])) {
      const o = document.createElement('option');
      o.value = d.id; o.textContent = d.label;
      sel.appendChild(o);
    }
    sel.value = cur;
    if (sel.value !== cur) sel.value = '';
  } catch (e) {}
}
function startMicMeter() {
  if (micLevelTimer) return;
  micLevelTimer = setInterval(() => {
    const fill = $('micMeterFill');
    if (!fill) return;
    const modalOpen = !$('settingsModal').classList.contains('hidden');
    if (!modalOpen) { if (fill.style.width !== '0%') fill.style.width = '0%'; return; }
    const lvl = Math.min(1, micLocalLevel * (S && S.micGain ? S.micGain : 1) * 7);
    fill.style.width = Math.round(lvl * 100) + '%';
    fill.style.background = lvl > 0.85 ? '#ff3b4e' : (lvl > 0.5 ? '#fbbf24' : '#34d399');
  }, 80);
}

// ------------------------------------------------------------------ audio playback
// Sentences arrive one by one (tts-play) while the reply is still streaming; they are played
// back-to-back in order without gaps, so the voice follows the text almost in real time.
let audioQueue = [];

function onTtsPlay(d) {
  if (!d || !d.url) return;
  audioQueue.push(d);
  if (!audioPlaying) playNextTts();
}
function playNextTts() {
  if (audioPlaying) return;
  const next = audioQueue.shift();
  if (!next) return;
  audioPlaying = { id: next.id };
  audio.src = next.url;
  const p = audio.play();
  if (p && p.catch) p.catch(() => { if (audioPlaying && audioPlaying.id === next.id) onAudioEnded(); });
}
function onAudioEnded() {
  if (!audioPlaying) return;
  const p = audioPlaying;
  audioPlaying = null;
  try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (e) {}
  window.api.ttsDone(p.id, false);
  if (audioQueue.length) playNextTts();
}
function stopAudio(notifyMain) {
  audioQueue = [];
  if (!audioPlaying) return;
  const p = audioPlaying;
  audioPlaying = null;
  try { audio.pause(); audio.currentTime = 0; audio.removeAttribute('src'); audio.load(); } catch (e) {}
  if (notifyMain) window.api.ttsDone(p.id, true);
}

// ------------------------------------------------------------------ push to talk
function startPtt() {
  if (pttActive) return;
  if (S && S.muted) { noticeMuted(); return; }
  stopAudio(true);
  pttActive = true;
  pttLatched = false;
  window.api.pttStart();
  blip(660, 0.05, 0.08);
  renderStatus();
  updateMicVisual();
}
function endPtt() {
  if (!pttActive) return;
  pttActive = false;
  pttLatched = false;
  window.api.pttStop();
  blip(440, 0.05, 0.08);
  renderStatus();
  updateMicVisual();
}

// ------------------------------------------------------------------ engine events
function onEngine(ev) {
  if (!ev || !ev.type) return;
  switch (ev.type) {
    case 'ready': engineReady = true; engineDead = false; renderStatus(); break;
    case 'state': engineState = ev.state; renderStatus(); updateMicVisual(); break;
    case 'wake': chime(); renderStatus(); break;
    case 'conversation': convActive = !!ev.active; renderStatus(); updateMicVisual(); break;
    case 'transcript':
    case 'transcript_empty': renderStatus(); break;
    case 'heard': {
      const lh = $('lastHeard');
      if (lh) lh.textContent = '"' + (ev.text || '') + '" — ' + (ev.outcome || '');
      break;
    }
    case 'test_result': {
      const mo = $('micTestOut');
      if (mo) mo.textContent = ev.started ? 'Recording 3 s — speak now…' : ('Heard: "' + (ev.text || '(nothing)') + '"');
      break;
    }
    case 'voice_loading': voiceLoading = ev.on ? (ev.what || 'ears') : null; renderStatus(); break;
    case 'level': updateLevel(ev.v); break;
    case 'error': addNotice('Voice engine error: ' + (ev.message || 'unknown')); break;
    case 'exit':
      engineReady = false; engineDead = true;
      renderStatus();
      addNotice('Voice engine stopped. Restart OpenCode-Assistant.');
      break;
    default: break;
  }
}

// ------------------------------------------------------------------ live chat projection (incremental)
function visibleItems(items) {
  return (items || []).filter((it) => it.role === 'user' || it.role === 'activity' || it.role === 'assistant' && (it.text || it.waiting || it.working));
}

function applyMeta(p) {
  if (!p) return;
  if (p.busy !== undefined) live.busy = p.busy;
  if (p.tool !== undefined) live.tool = p.tool;
  if (p.title !== undefined) live.title = p.title;
  if (p.tabs) live.tabs = p.tabs;
  if (p.variant !== undefined) live.variant = p.variant;
  if (p.sessionId !== undefined) live.sessionId = p.sessionId;
  if (p.modelId !== undefined) live.modelId = p.modelId;
  if (p.providerId !== undefined) live.providerId = p.providerId;
  if (p.modelName !== undefined) live.modelName = p.modelName;
  if (p.variants !== undefined) live.variants = Array.isArray(p.variants) ? p.variants : [];
}

function onLiveReset(p) {
  if (!p) return;
  live = { items: p.items || [], busy: p.busy, tool: p.tool, title: p.title, sessionId: p.sessionId, tabs: p.tabs || [], variant: p.variant, modelId: p.modelId, providerId: p.providerId, modelName: p.modelName, variants: Array.isArray(p.variants) ? p.variants : [] };
  rebuildLive();
  updateAll();
}

function onLiveDelta(p) {
  if (!p) return;
  applyMeta(p);
  applyDelta(p.updated || [], p.removed || [], p.inserted || [], p.insertBeforeId || null);
  updateAll();
}

function onLiveMeta(p) {
  if (!p) return;
  applyMeta(p);
  renderTabs();
  updateEffort();
  updateHeaderModel();
  renderStatus();
}

function updateAll() {
  renderTabs();
  updateEffort();
  updateHeaderModel();
  renderStatus();
}

// header subtitle: shows the model the OpenCode session is actually using right now
function updateHeaderModel() {
  const el = $('modelName');
  if (!el) return;
  const nm = (live && live.modelName) || (live && live.modelId) || 'DeepSeek 4.1';
  const txt = String(nm);
  if (el.textContent !== txt) el.textContent = txt;
}

function showEmptyState() {
  if (showingEmpty) return;
  showingEmpty = true;
  chat.innerHTML = '';
  chat.appendChild(buildEmpty());
}

function hideEmptyState() {
  if (!showingEmpty) return;
  showingEmpty = false;
  const e = $('empty');
  if (e) e.remove();
  if (!chat.firstChild) chat.innerHTML = '';
}

function rebuildLive() {
  chat.innerHTML = '';
  liveEls.clear();
  const items = visibleItems(live.items);
  if (!items.length) { showingEmpty = false; showEmptyState(); return; }
  showingEmpty = true; // force hideEmptyState to run
  hideEmptyState();
  const frag = document.createDocumentFragment();
  for (const it of items) {
    const rec = createRecord(it);
    liveEls.set(it.id, rec);
    frag.appendChild(rec.el);
  }
  chat.appendChild(frag);
  chat.scrollTop = chat.scrollHeight;
  snapToBottom(450); // content-visibility: items realize their real height while scrolling -> keep snapping
  updateScrollDownBtn();
}

// ---- scroll to latest message button (appears when you've scrolled up; dot = new messages arrived)
// Scroll all the way to the newest message. Off-screen messages use content-visibility:auto, so their
// real height is only known once they are rendered - the scrollHeight grows while we scroll. Keep
// snapping to the bottom for a few frames until everything that is now on screen has its real size.
let snapRaf = 0;
function snapToBottom(maxMs) {
  // keep snapping until the bottom is reached AND stable (scrollHeight unchanged for ~8 frames) or maxMs elapsed
  const limit = maxMs == null ? 2600 : maxMs;
  if (snapRaf) return;
  const start = performance.now();
  let lastH = -1;
  let stable = 0;
  const step = () => {
    snapRaf = 0;
    chat.scrollTop = chat.scrollHeight;
    const h = chat.scrollHeight;
    const gap = h - chat.scrollTop - chat.clientHeight;
    if (h === lastH && gap < 2) stable++;
    else stable = 0;
    lastH = h;
    if (stable < 8 && performance.now() - start < limit) snapRaf = requestAnimationFrame(step);
    else updateScrollDownBtn();
  };
  snapRaf = requestAnimationFrame(step);
}
function scrollToLatest() {
  snapToBottom(800);
  const b = $('scrollDownBtn');
  if (b) b.classList.remove('has-new');
}
function updateScrollDownBtn() {
  const b = $('scrollDownBtn');
  if (!b) return;
  const away = chat.scrollHeight - chat.scrollTop - chat.clientHeight > 120 && !!chat.querySelector('.msg');
  b.classList.toggle('hidden', !away);
  if (!away) b.classList.remove('has-new');
}
let scrollBtnRaf = 0;
function onChatScroll() {
  if (scrollBtnRaf) return;
  scrollBtnRaf = requestAnimationFrame(() => { scrollBtnRaf = 0; updateScrollDownBtn(); });
}

// ---- live screen preview while Screen sharing is ON
let liveFrameUrl = null;
function onScreenFrame(p) {
  if (!p || !p.url) {
    liveFrameUrl = null;
    const b = $('livePreview'); if (b) b.classList.add('hidden');
    const li = $('livePreviewImg'); if (li) li.removeAttribute('src');
    return;
  }
  if (!(S && S.screenEnabled)) return;
  liveFrameUrl = p.url;
  const box = $('livePreview');
  const img = $('livePreviewImg');
  if (!box || !img) return;
  if (box.classList.contains('hidden')) box.classList.remove('hidden');
  img.src = p.url;
}

function applyDelta(updated, removed, inserted, insertBeforeId) {
  if (!updated.length && !removed.length && !inserted.length) return;
  const nearBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 140;
  let changed = false;
  for (const id of removed) {
    const rec = liveEls.get(id);
    if (rec) { rec.el.remove(); liveEls.delete(id); changed = true; }
  }
  for (const it of updated) {
    const rec = liveEls.get(it.id);
    if (rec) { patchRecord(rec, it); changed = true; }
  }
  if (inserted.length) {
    hideEmptyState();
    const anchorEl = insertBeforeId && liveEls.get(insertBeforeId) ? liveEls.get(insertBeforeId).el : null;
    for (const it of inserted) {
      if (!visibleItems([it]).length) continue;
      if (liveEls.has(it.id)) { patchRecord(liveEls.get(it.id), it); continue; }
      const rec = createRecord(it);
      liveEls.set(it.id, rec);
      if (anchorEl && anchorEl.parentNode === chat) chat.insertBefore(rec.el, anchorEl);
      else chat.appendChild(rec.el);
      changed = true;
    }
  }
  if (changed) {
    if (nearBottom) snapToBottom(350);
    else if (inserted.length) { const b = $('scrollDownBtn'); if (b) b.classList.add('has-new'); }
    updateScrollDownBtn();
  }
}

function createRecord(it) {
  if (it.role === 'user') return createUserRecord(it);
  if (it.role === 'activity') return createActivityRecord(it);
  return createAssistantRecord(it);
}
function patchRecord(rec, it) {
  if (rec.role === 'user') patchUser(rec, it);
  else if (rec.role === 'activity') patchActivity(rec, it);
  else patchAssistant(rec, it);
}

// ---- user message
function createUserRecord(it) {
  const el = document.createElement('div');
  el.className = 'msg user';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  const label = document.createElement('div');
  label.className = 'msg-label';
  label.textContent = 'You';
  const body = document.createElement('div');
  body.className = 'msg-text';
  const shots = document.createElement('div');
  shots.className = 'shots';
  shots.style.display = 'none';
  bubble.appendChild(label);
  bubble.appendChild(body);
  bubble.appendChild(shots);
  el.appendChild(bubble);
  const rec = { el, role: 'user', body, shots, text: null, mediaCount: -1 };
  patchUser(rec, it);
  return rec;
}
function mediaCountOf(it) {
  return ((it.images && it.images.length) || 0) + ((it.videos && it.videos.length) || 0);
}
function patchUser(rec, it) {
  const t = it.text || '';
  if (rec.text !== t) { rec.text = t; rec.body.textContent = t; rec.body.style.display = t ? '' : 'none'; }
  const n = mediaCountOf(it);
  if (n && rec.mediaCount < n) requestUserImages(rec, it);
}
function requestUserImages(rec, it) {
  const sid = live.sessionId || '';
  const key = sid + '|' + it.id;
  const cached = mediaCache.get(key);
  if (cached) { drawShots(rec, cached, it.images || []); rec.mediaCount = mediaCountOf(it); return; }
  if (mediaRequested.has(key)) return;
  mediaRequested.add(key);
  window.api.getMedia(sid, it.id).then((media) => {
    const m = media && (media.images || media.videos) ? media : { images: Array.isArray(media) ? media : [], videos: [] };
    mediaCache.set(key, m);
    while (mediaCache.size > 40) { const k = mediaCache.keys().next().value; if (k === key) break; mediaCache.delete(k); mediaRequested.delete(k); }
    const r = liveEls.get(it.id);
    if (r) { drawShots(r, m, it.images || []); r.mediaCount = mediaCountOf(it); }
  }).catch(() => {});
}
function drawShots(rec, media, names) {
  media = media || { images: [], videos: [] };
  rec.shots.innerHTML = '';
  const imgs = media.images || [];
  const vids = media.videos || [];
  if (!imgs.length && !vids.length) { rec.shots.style.display = 'none'; return; }
  rec.shots.style.display = '';
  const addDl = (wrap, onClick) => {
    const b = document.createElement('button');
    b.className = 'shot-dl';
    b.title = 'Download';
    b.setAttribute('aria-label', 'Download');
    b.innerHTML = DL_SVG;
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); onClick(); });
    wrap.appendChild(b);
  };
  imgs.forEach((u, i) => {
    const name = (names && names[i]) || 'photo';
    const wrap = document.createElement('div');
    wrap.className = 'shot-item';
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = name;
    img.title = 'Click to enlarge';
    img.src = u;
    img.addEventListener('click', () => openLightbox(u, name));
    wrap.appendChild(img);
    addDl(wrap, () => downloadPhotoPng(u, name));
    rec.shots.appendChild(wrap);
  });
  vids.forEach((v) => {
    const name = (v && v.name) || 'video';
    const wrap = document.createElement('div');
    wrap.className = 'shot-item video';
    const vid = document.createElement('video');
    vid.src = v.url;
    vid.controls = true;
    vid.preload = 'metadata';
    vid.playsInline = true;
    wrap.appendChild(vid);
    addDl(wrap, () => downloadMediaOriginal(v.url, name));
    rec.shots.appendChild(wrap);
  });
  rec.mediaCount = imgs.length + vids.length;
}

// ------------------------------------------------------------------ photo / video download
// Photos are ALWAYS saved as PNG (converted via canvas); videos keep their original format.
function baseName(name) {
  const s = String(name || '').replace(/[\\/:*?"<>|]+/g, '_').trim();
  return s || 'photo';
}
function imageToPngBase64(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth || img.width;
        c.height = img.naturalHeight || img.height;
        c.getContext('2d').drawImage(img, 0, 0);
        resolve(String(c.toDataURL('image/png')).replace(/^data:image\/png;base64,/, ''));
      } catch (e) { reject(e); }
    };
    img.onerror = () => reject(new Error('could not load image'));
    img.src = src;
  });
}
let dlNoticeAt = 0;
function dlNotice(ok, name, err) {
  const now = Date.now();
  if (now - dlNoticeAt < 700) return;
  dlNoticeAt = now;
  addNotice(ok ? ('Downloaded ' + name) : ('Download failed: ' + (err || 'unknown error')));
}
async function downloadPhotoPng(src, name) {
  try {
    const b64 = await imageToPngBase64(src);
    const r = await window.api.saveMedia({ base64: b64, name: baseName(name), mime: 'image/png', forcePng: true });
    dlNotice(!!(r && r.ok), (r && r.name) || name, r && r.error);
  } catch (e) { dlNotice(false, name, e && e.message); }
}
async function downloadMediaOriginal(url, name) {
  try {
    const s = String(url || '');
    const m = /^data:([^;,]+)/.exec(s);
    const i = s.indexOf(',');
    if (!m || i < 0) throw new Error('unsupported source');
    const r = await window.api.saveMedia({ base64: s.slice(i + 1), name: baseName(name), mime: m[1] });
    dlNotice(!!(r && r.ok), (r && r.name) || name, r && r.error);
  } catch (e) { dlNotice(false, name, e && e.message); }
}

// ---- tool activity line ("Edited main.js · Ran 1 command")
function createActivityRecord(it) {
  const el = document.createElement('div');
  el.className = 'msg activity-row';
  const ic = document.createElement('span');
  ic.className = 'act-ic';
  const sp = document.createElement('span');
  sp.className = 'spinner act-spin';
  sp.style.display = 'none';
  const dot = document.createElement('span');
  dot.className = 'act-dot';
  ic.appendChild(sp); ic.appendChild(dot);
  const tx = document.createElement('span');
  tx.className = 'act-text';
  el.appendChild(ic);
  el.appendChild(tx);
  const rec = { el, role: 'activity', tx, sp, dot, text: null, working: null };
  patchActivity(rec, it);
  return rec;
}
function patchActivity(rec, it) {
  const t = it.text || '';
  if (rec.text !== t) { rec.text = t; rec.tx.textContent = t; }
  const w = !!it.working;
  if (rec.working !== w) {
    rec.working = w;
    rec.sp.style.display = w ? '' : 'none';
    rec.dot.style.display = w ? 'none' : '';
    rec.el.classList.toggle('working', w);
  }
}

// ---- assistant message (markdown)
function createAssistantRecord(it) {
  const el = document.createElement('div');
  el.className = 'msg assistant';
  const av = document.createElement('div');
  av.className = 'avatar';
  av.innerHTML = SHARINGAN_SVG;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  const head = document.createElement('div');
  head.className = 'msg-head';
  const label = document.createElement('div');
  label.className = 'msg-label';
  label.textContent = 'Madara';
  const rec = { el, role: 'assistant', body: null, chip: null, chipTx: null, text: null, working: null, waiting: null, chipShown: null };
  head.appendChild(label);
  head.appendChild(makeCopyBtn(() => rec.text || ''));
  const body = document.createElement('div');
  body.className = 'msg-text md';
  body.addEventListener('click', onMdClick);
  body.addEventListener('click', onMdImageClick);
  const chip = document.createElement('div');
  chip.className = 'work-line';
  chip.style.display = 'none';
  const sp = document.createElement('span');
  sp.className = 'spinner';
  const tx = document.createElement('span');
  chip.appendChild(sp); chip.appendChild(tx);
  bubble.appendChild(head);
  bubble.appendChild(body);
  bubble.appendChild(chip);
  el.appendChild(av);
  el.appendChild(bubble);
  rec.body = body; rec.chip = chip; rec.chipTx = tx;
  patchAssistant(rec, it);
  return rec;
}
function patchAssistant(rec, it) {
  const t = it.text || '';
  if (rec.text !== t) {
    rec.text = t;
    rec.body.innerHTML = t ? renderMarkdown(t) : '';
  }
  const waiting = !!it.waiting;
  if (rec.waiting !== waiting) { rec.waiting = waiting; rec.body.style.display = waiting ? 'none' : ''; }
  const working = !!it.working;
  if (rec.working !== working) { rec.working = working; rec.el.classList.toggle('streaming', working); }
  // work chip: while waiting (no words yet) or when a tool is running alongside text
  const tool = it.tool || null;
  let chipTxt = null;
  if (waiting) chipTxt = tool ? `Working… · ${tool}` : 'Thinking…';
  else if (working && tool) chipTxt = `Working… · ${tool}`;
  const chipKey = chipTxt || '';
  if (rec.chipShown !== chipKey) {
    rec.chipShown = chipKey;
    if (chipTxt) { rec.chipTx.textContent = chipTxt; rec.chip.style.display = ''; }
    else rec.chip.style.display = 'none';
  }
}

function makeCopyBtn(getText) {
  const copy = document.createElement('button');
  copy.className = 'copy-btn';
  copy.type = 'button';
  copy.title = 'Copy reply';
  copy.innerHTML = COPY_SVG + '<span>Copy</span>';
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(getText()); } catch (e) {}
    copy.classList.add('copied');
    copy.innerHTML = CHECK_SVG + '<span>Copied</span>';
    setTimeout(() => { copy.classList.remove('copied'); copy.innerHTML = COPY_SVG + '<span>Copy</span>'; }, 1400);
  });
  return copy;
}

function buildEmpty() {
  const div = document.createElement('div');
  div.id = 'empty';
  div.className = 'empty';
  div.innerHTML = `<div class="empty-orb">${SHARINGAN_SVG}</div><h2>Madara is ready.</h2><p>Say <b>“Madara”</b> and then speak — the conversation stays live until you say <b>“stop”</b> or press <kbd>Esc</kbd>.<br />Hold <kbd>#</kbd> / the mic button to push-to-talk. You can also type here or attach photos — this window live-projects your OpenCode chat.<br />Madara only sees your screen when you say so (e.g. <b>“look at my screen”</b>) or tap <b>Screen</b>.</p>`;
  return div;
}

function addNotice(text) {
  const el = document.createElement('div');
  el.className = 'notice';
  el.textContent = text;
  chat.appendChild(el);
  chat.scrollTop = chat.scrollHeight;
}

function onChat(ev) {
  if (!ev) return;
  if (ev.kind === 'notice') addNotice(ev.text);
}

// ------------------------------------------------------------------ tabs (only the tabs open in OpenCode Desktop)
function renderTabs() {
  const bar = $('tabs');
  if (!bar) return;
  const tabs = (live && live.tabs) || [];
  const sig = tabs.map((t) => t.id + ':' + t.title + (t.active ? '*' : '')).join('|');
  if (sig === lastTabsSig) return;
  lastTabsSig = sig;
  if (!tabs.length) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
  bar.classList.remove('hidden');
  bar.innerHTML = '';
  for (const t of tabs) {
    const b = document.createElement('button');
    b.className = 'tab' + (t.active ? ' active' : '');
    b.title = t.title || 'Untitled';
    const ic = document.createElement('span');
    ic.className = 'tab-ic';
    ic.innerHTML = t.active ? '●' : CHAT_SVG;
    const tx = document.createElement('span');
    tx.className = 'tab-t';
    tx.textContent = t.title || 'Untitled';
    b.appendChild(ic);
    b.appendChild(tx);
    b.addEventListener('click', () => {
      if (t.active) return;
      blip(700, 0.05, 0.07);
      window.api.selectSession(t.id);
    });
    bar.appendChild(b);
  }
  try { const act = bar.querySelector('.tab.active'); if (act && act.scrollIntoView) act.scrollIntoView({ inline: 'center', block: 'nearest' }); } catch (e) {}
}

// ------------------------------------------------------------------ effort (variants of the current model)
// Works with ANY model OpenCode offers: the chip shows only the variants that model supports
// (low/high/max for DeepSeek, medium/xhigh/minimal/none for others, or hidden when it has none).
function updateEffort() {
  const btn = $('effortBtn');
  if (!btn) return;
  const variants = Array.isArray(live.variants) ? live.variants : [];
  const v = live && live.variant ? String(live.variant).toLowerCase() : '';
  const styles = ['low', 'high', 'max', 'medium', 'minimal', 'xhigh', 'none'];
  btn.className = 'effort' + (styles.includes(v) ? ' ' + v : '');
  if (!variants.length) {
    btn.style.display = 'none'; // model has no effort levels -> nothing to cycle
  } else {
    btn.style.display = '';
    const label = v || (variants[0] || '');
    btn.textContent = '⚡ ' + (label ? label.charAt(0).toUpperCase() + label.slice(1) : '—');
    btn.title = variants.length > 1
      ? 'Thinking effort — click to cycle: ' + variants.join(' → ')
      : ((live && live.modelName) ? 'Thinking effort (' + live.modelName + ')' : 'Thinking effort');
  }
  btn.disabled = !!variantBusy;
}
async function cycleEffort() {
  if (variantBusy) return;
  if (!Array.isArray(live.variants) || !live.variants.length) return;
  const variants = live.variants;
  const cur = live && live.variant ? String(live.variant).toLowerCase() : '';
  const i = variants.indexOf(cur);
  const next = variants[(i + 1) % variants.length] || variants[0];
  if (!next) return;
  variantBusy = true;
  updateEffort();
  try { await window.api.setVariant(next); } catch (e) {}
  variantBusy = false;
  updateEffort();
  blip(760, 0.05, 0.07);
}

// ------------------------------------------------------------------ status / visuals
function currentStatus() {
  if (engineDead) return { text: 'Voice engine stopped — restart OpenCode-Assistant', mode: 'error' };
  if (!engineReady) return { text: 'Starting voice engine…', mode: 'boot' };
  if (voiceLoading === 'ears' && appState !== 'speaking') return { text: 'Waking up speech recognition…', mode: 'thinking' };
  if (appState === 'speaking') return { text: 'Speaking — talk over me, press the mic or hold # to interrupt', mode: 'speaking' };
  if (pttActive) return pttLatched
    ? { text: 'Recording — tap the mic again to send', mode: 'recording' }
    : { text: 'Recording — release to send', mode: 'recording' };
  if (engineState === 'recording') return { text: 'Recording — release to send', mode: 'recording' };
  if (engineState === 'transcribing') return { text: 'Transcribing…', mode: 'thinking' };
  if (S && S.muted) return { text: 'Microphone muted — press “Mic On / Muted” (Ctrl+M) to listen', mode: 'muted' };
  if (live && live.busy) return { text: live.tool ? `Working… · running ${live.tool}` : 'Thinking…', mode: 'thinking' };
  if (convActive) {
    if (engineState === 'listening') return { text: 'Listening…', mode: 'listening' };
    return { text: 'Conversation live — just speak · say “stop” or press Esc to end', mode: 'live' };
  }
  if (S && !S.wakeEnabled) return { text: 'Wake word off — press the mic or hold # to talk', mode: 'idle' };
  return { text: 'Say "Madara" or "Goku" — or hold the mic button / # to talk', mode: 'idle' };
}

function renderStatus() {
  const st = currentStatus();
  const bar = $('statusBar');
  bar.className = 'status ' + st.mode;
  $('statusText').textContent = st.text;
  const endBtn = $('convEndBtn');
  if (endBtn) endBtn.classList.toggle('hidden', !(convActive && !(S && S.muted)));
  updateMicVisual();
  updateSpeakBtn();
  updateOverlayVisibility();
}

function updateSpeakBtn() {
  const b = $('speakBtn');
  if (!b) return;
  const on = appState === 'speaking';
  b.classList.toggle('on', on);
  $('speakLabel').textContent = on ? 'Stop voice' : 'Speak';
}

function updateOverlayVisibility() {
  let show = false;
  if (!engineDead) {
    show = !!(convActive || pttActive || (S && S.muted) || appState === 'speaking' || (live && live.busy) || engineState === 'recording' || engineState === 'transcribing');
  }
  if (S && S.overlayEnabled === false) show = false; // floating pill switched off with the top-bar button
  if (show !== lastOverlayShow) {
    lastOverlayShow = show;
    try { window.api.overlayShow(show); } catch (e) {}
  }
}

function updateMicVisual() {
  const rec = pttActive || engineState === 'recording';
  const muted = !!(S && S.muted);
  micBtn.classList.toggle('muted', muted);
  micBtn.classList.toggle('recording', !muted && (pttLatched || rec));
  micBtn.classList.toggle('listening', !muted && !rec && appState !== 'speaking' && (engineState === 'listening' || (convActive && engineState !== 'transcribing')));
  if (pttActive) {
    micLabel.textContent = pttLatched ? 'Tap to send' : 'Release to send';
    micSub.textContent = 'recording…';
  } else {
    micLabel.textContent = muted ? 'Muted' : 'Hold to talk';
    micSub.textContent = muted ? 'unmute above' : 'or hold #';
  }
  document.body.classList.toggle('recording', !muted && (pttActive || rec));
}

let levelSmooth = 0;
function updateLevel(v) {
  const target = Math.max(0, Math.min(1, v));
  levelSmooth = levelSmooth * 0.6 + target * 0.4;
  const muted = !!(S && S.muted);
  if (!muted && (pttActive || engineState === 'recording' || engineState === 'listening' || convActive)) {
    const lvl = Math.min(1, levelSmooth * 1.6);
    if (pttActive || engineState === 'recording') {
      micBtn.style.boxShadow = `0 0 ${18 + lvl * 26}px rgba(255, 70, 90, ${0.25 + lvl * 0.45})`;
    } else if (levelSmooth > 0.08) {
      micBtn.style.boxShadow = `0 0 ${6 + lvl * 18}px rgba(139, 92, 246, ${0.15 + lvl * 0.35})`;
    } else if (micBtn.style.boxShadow && !pttActive) {
      micBtn.style.boxShadow = '';
    }
  } else if (micBtn.style.boxShadow) {
    micBtn.style.boxShadow = '';
  }
}

// ------------------------------------------------------------------ system monitor popup
async function refreshSysStats() {
  try {
    const st = await window.api.sysStats();
    if (!st) return;
    $('sysCpuLoad').textContent = st.cpuLoad != null ? st.cpuLoad + ' %' : '—';
    $('sysCpu').textContent = st.cpuTemp != null ? st.cpuTemp + ' °C' : '—';
    $('sysGpuLoad').textContent = st.gpuLoad != null ? st.gpuLoad + ' %' : '—';
    $('sysGpu').textContent = st.gpuTemp != null ? st.gpuTemp + ' °C' : '—';
    $('sysRam').textContent = st.ramUsedGB.toFixed(1) + ' / ' + Math.round(st.ramTotalGB) + ' GB';
    $('sysRamPct').textContent = st.ramPct + '% of ' + Math.round(st.ramTotalGB) + ' GB in use';
  } catch (e) {}
}
function toggleSysPop(force) {
  const el = $('sysPop');
  if (!el) return;
  const show = force !== undefined ? !!force : el.classList.contains('hidden');
  el.classList.toggle('hidden', !show);
  clearInterval(sysTimer);
  sysTimer = 0;
  if (show) {
    refreshSysStats();
    sysTimer = setInterval(refreshSysStats, 2500);
  }
}

// ------------------------------------------------------------------ lightbox
function openLightbox(src, name) {
  lightboxState = { src, name: name || 'photo' };
  $('lightboxImg').src = src;
  $('lightbox').classList.remove('hidden');
}
function closeLightbox() {
  lightboxState = null;
  $('lightbox').classList.add('hidden');
  $('lightboxImg').removeAttribute('src');
}

// ------------------------------------------------------------------ settings
function syncControls() {
  if (!S) return;
  $('muteBtn').classList.toggle('muted', !!S.muted);
  $('muteLabel').textContent = S.muted ? 'Muted' : 'Mic on';
  const mp = $('micToggleBtn');
  if (mp) {
    mp.classList.toggle('muted', !!S.muted);
    mp.classList.toggle('on', !S.muted);
    $('micPowerLabel').textContent = S.muted ? 'Muted' : 'Mic On';
    $('micPowerSub').textContent = S.muted ? 'tap to unmute' : 'tap to mute';
  }
  $('wakeToggle').classList.toggle('on', !!S.wakeEnabled);
  $('wakeToggle').classList.toggle('off', !S.wakeEnabled);
  const ob = $('overlayBtn');
  if (ob) { ob.classList.toggle('on', !!S.overlayEnabled); ob.classList.toggle('off', !S.overlayEnabled); }
  if ($('setOverlay')) $('setOverlay').checked = !!S.overlayEnabled;
  screenBtn.classList.toggle('on', !!S.screenEnabled);
  screenBtn.classList.toggle('off', !S.screenEnabled);
  $('screenSub').textContent = S.screenEnabled ? 'LIVE' : 'OFF';
  const sb = $('shareBadge');
  if (sb) sb.classList.toggle('hidden', !S.screenEnabled);
  const lp = $('livePreview');
  if (lp) {
    lp.classList.toggle('hidden', !S.screenEnabled);
    if (!S.screenEnabled) { liveFrameUrl = null; const li = $('livePreviewImg'); if (li) li.removeAttribute('src'); }
  }
  ensureSelectValue($('setVoice'), S.voice);
  ensureSelectValue($('setRate'), S.rate);
  ensureSelectValue($('setPitch'), S.pitch);
  $('setSpeak').checked = !!S.speakEnabled;
  $('setScreen').checked = !!S.screenEnabled;
  $('setWake').checked = !!S.wakeEnabled;
  if ($('setGain')) {
    const g = Number(S.micGain) || 1;
    $('setGain').value = g;
    $('setGainVal').textContent = g.toFixed(1) + '×';
  }
}

function ensureSelectValue(sel, val) {
  if (!val) return;
  const exists = Array.from(sel.options).some((o) => o.value === val);
  if (!exists) { const o = document.createElement('option'); o.value = val; o.textContent = val; sel.appendChild(o); }
  sel.value = val;
}

function openSettings() {
  syncControls();
  $('settingsModal').classList.remove('hidden');
  populateDevices();
  populateDisplays();
  if (window.api.getAutoStart) window.api.getAutoStart().then((v) => { const el = $('setAutoStart'); if (el) el.checked = !!v; }).catch(() => {});
  window.api.appInfo().then((info) => {
    if (!info) return;
    $('verInfo').textContent = `OpenCode-Assistant v${info.version} · Electron ${info.electron} · voice engine ${info.engineReady ? 'ready' : 'starting'}`;
  }).catch(() => {});
}
function closeSettings() { $('settingsModal').classList.add('hidden'); }

// ------------------------------------------------------------------ slash commands
async function loadCommands(force) {
  try {
    const r = await window.api.listCommands(!!force);
    commands = (r && r.list) || [];
  } catch (e) { /* keep old */ }
  updateSlash();
}
function hideSlash() { slashOpen = false; const p = $('slashPop'); if (p) p.classList.add('hidden'); }
function updateSlash() {
  const input = $('textInput');
  const pop = $('slashPop');
  if (!input || !pop) return;
  const v = input.value;
  if (!v.startsWith('/') || /\s/.test(v)) { hideSlash(); return; }
  const q = v.slice(1).toLowerCase();
  const items = commands.filter((c) => (c.name || '').toLowerCase().startsWith(q));
  if (!items.length) { hideSlash(); return; }
  slashItems = items;
  if (slashIdx >= items.length) slashIdx = 0;
  slashOpen = true;
  pop.innerHTML = '';
  items.forEach((c, i) => {
    const el = document.createElement('div');
    el.className = 'slash-item' + (i === slashIdx ? ' active' : '');
    const n = document.createElement('span');
    n.className = 'sc-name'; n.textContent = '/' + c.name;
    const d = document.createElement('span');
    d.className = 'sc-desc'; d.textContent = c.description || '';
    el.appendChild(n); el.appendChild(d);
    el.addEventListener('mousedown', (e) => { e.preventDefault(); runSlashItem(c); });
    el.addEventListener('mouseenter', () => { slashIdx = i; updateSlashClasses(); });
    pop.appendChild(el);
  });
  pop.classList.remove('hidden');
}
function updateSlashClasses() {
  const pop = $('slashPop');
  if (!pop) return;
  Array.from(pop.children).forEach((el, i) => el.classList.toggle('active', i === slashIdx));
  const act = pop.children[slashIdx];
  if (act && act.scrollIntoView) { try { act.scrollIntoView({ block: 'nearest' }); } catch (e) {} }
}
function moveSlash(d) {
  if (!slashItems.length) return;
  slashIdx = (slashIdx + d + slashItems.length) % slashItems.length;
  updateSlashClasses();
}
function completeSlash() {
  const c = slashItems[slashIdx];
  if (!c) return;
  const input = $('textInput');
  input.value = '/' + c.name + ' ';
  input.focus();
  try { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 150) + 'px'; } catch (e) {}
  hideSlash();
}
function runSlashItem(c) {
  if (!c) return;
  const input = $('textInput');
  input.value = '';
  try { input.style.height = 'auto'; input.style.height = '42px'; } catch (e) {}
  input.focus();
  hideSlash();
  blip(760, 0.05, 0.07);
  window.api.runCommand(c.name, '');
}
