/* OpenCode-Assistant floating overlay (dynamic-island style voice pill) */
const $ = (id) => document.getElementById(id);
let S = null;
let appState = 'idle';       // idle | speaking
let engineState = 'idle_wake';
let convActive = false;
let voiceLoading = null;     // 'ears' while Whisper loads
let live = { busy: false, tool: null };

function init() {
  window.api.getSettings().then((s) => { S = s; render(); });
  window.api.onSettings((s) => { S = s; render(); });
  window.api.onAppState((d) => { appState = d.state; render(); });
  window.api.onEngine(onEngine);
  window.api.onLiveReset((p) => { if (p) { live.busy = !!p.busy; live.tool = p.tool || null; render(); } });
  window.api.onLiveDelta((p) => { if (p) { live.busy = !!p.busy; live.tool = p.tool || null; render(); } });
  window.api.onLiveMeta((p) => { if (p) { live.busy = !!p.busy; live.tool = p.tool || null; render(); } });
  $('stopBtn').addEventListener('click', (e) => { e.stopPropagation(); window.api.overlayStop(); });
  const orb = $('orbBtn');
  if (orb) orb.addEventListener('click', (e) => { e.stopPropagation(); if (window.api.convToggle) window.api.convToggle(); });
  const om = $('ovMute');
  if (om) om.addEventListener('click', (e) => { e.stopPropagation(); window.api.setSettings({ muted: !(S && S.muted) }); });
  const os = $('ovScreen');
  if (os) os.addEventListener('click', (e) => { e.stopPropagation(); window.api.setSettings({ screenEnabled: !(S && S.screenEnabled) }); });
  const oc = $('ovClose');
  if (oc) oc.addEventListener('click', (e) => { e.stopPropagation(); if (window.api.conversationEnd) { try { window.api.conversationEnd(); } catch (err) {} } window.api.setSettings({ overlayEnabled: false }); });
  render();
}
window.addEventListener('DOMContentLoaded', init);

function onEngine(ev) {
  if (!ev || !ev.type) return;
  if (ev.type === 'level') {
    const v = Math.max(0, Math.min(1, ev.v * 1.4));
    document.documentElement.style.setProperty('--lvl', v.toFixed(3));
    return;
  }
  if (ev.type === 'state') { engineState = ev.state; render(); }
  else if (ev.type === 'conversation') { convActive = !!ev.active; render(); }
  else if (ev.type === 'voice_loading') { voiceLoading = ev.on ? (ev.what || 'ears') : null; render(); }
  else if (ev.type === 'ready' || ev.type === 'exit') render();
}

function view() {
  if (S && S.muted) return { mode: 'muted', label: 'Muted', sub: 'Press “Muted” to listen', stop: true };
  if (appState === 'speaking') return { mode: 'speaking', label: 'Speaking', sub: 'Tap stop — or just talk over me', stop: true };
  if (engineState === 'recording') return { mode: 'recording', label: 'Recording', sub: 'Release to send', stop: false };
  if (engineState === 'transcribing') return { mode: 'working', label: 'Transcribing…', sub: 'One moment', stop: false };
  if (live && live.busy) {
    return { mode: 'working', label: live.tool ? 'Working…' : 'Thinking…', sub: live.tool ? `Running ${live.tool}` : 'Madara is on it', stop: false };
  }
  if (convActive && engineState === 'listening') return { mode: 'listening', label: 'Listening', sub: 'Speak — say “stop” to end', stop: true };
  if (convActive) return { mode: 'live', label: 'Madara · Live', sub: 'Just speak — “stop” ends the chat', stop: true };
  return { mode: 'idle', label: 'Madara', sub: 'Say “Madara” or “Goku”', stop: false };
}

function render() {
  const v = view();
  const pill = $('pill');
  if (!pill) return;
  pill.className = 'pill ' + v.mode;
  $('label').textContent = v.label;
  $('sub').textContent = v.sub;
  $('stopBtn').classList.toggle('hidden', !v.stop);
  const om = $('ovMute');
  if (om) { om.classList.toggle('mutedOn', !!(S && S.muted)); om.classList.toggle('off', !(S && S.muted)); }
  const os = $('ovScreen');
  if (os) { os.classList.toggle('screenOn', !!(S && S.screenEnabled)); os.classList.toggle('off', !(S && S.screenEnabled)); }
}
