const { contextBridge, ipcRenderer } = require('electron');

const listeners = (channel) => (cb) => {
  const fn = (_ev, data) => cb(data);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
};

contextBridge.exposeInMainWorld('api', {
  // events
  onEngine: listeners('engine-event'),
  onChat: listeners('chat-event'),
  onLiveReset: listeners('live-reset'),
  onLiveDelta: listeners('live-delta'),
  onLiveMeta: listeners('live-meta'),
  onAppState: listeners('app-state'),
  onTtsPlay: listeners('tts-play'),
  onTtsStop: listeners('tts-stop'),
  onScreenFrame: listeners('screen-frame'),
  onSettings: listeners('settings-changed'),

  // settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),

  // actions
  pttStart: () => ipcRenderer.invoke('ptt:start'),
  pttStop: () => ipcRenderer.invoke('ptt:stop'),
  convToggle: () => ipcRenderer.invoke('conv:toggle'),
  sendMicPcm: (buf) => ipcRenderer.send('mic:pcm', buf),
  micFallback: () => ipcRenderer.invoke('mic:fallback'),
  micTest: (seconds) => ipcRenderer.invoke('mic:test', seconds),
  listDisplays: () => ipcRenderer.invoke('displays:list'),
  sysStats: () => ipcRenderer.invoke('sys:stats'),
  getAutoStart: () => ipcRenderer.invoke('autostart:get'),
  setAutoStart: (enabled) => ipcRenderer.invoke('autostart:set', enabled),
  sendText: (text, files) => ipcRenderer.invoke('text:send', text, files || []),
  ttsDone: (id, cancelled) => ipcRenderer.invoke('tts:done', id, !!cancelled),
  ttsStarted: (id) => ipcRenderer.invoke('tts:started', id),
  conversationEnd: () => ipcRenderer.invoke('conv:end'),
  overlayShow: (show) => ipcRenderer.invoke('overlay:show', show),
  overlayStop: () => ipcRenderer.invoke('overlay:stop'),
  testVoice: () => ipcRenderer.invoke('voice:test'),
  speakLast: () => ipcRenderer.invoke('speak:last'),
  refreshLive: () => ipcRenderer.invoke('live:refresh'),
  setVariant: (v) => ipcRenderer.invoke('model:variant', v),
  selectSession: (id) => ipcRenderer.invoke('session:select', id),
  listCommands: (force) => ipcRenderer.invoke('commands:list', force),
  runCommand: (name, args) => ipcRenderer.invoke('command:run', name, args),
  getMedia: (sid, msgId) => ipcRenderer.invoke('media:get', sid, msgId),
  saveMedia: (payload) => ipcRenderer.invoke('media:save', payload),
  appInfo: () => ipcRenderer.invoke('app:info'),
});
