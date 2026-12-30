# 🥷 OpenCode-Assistant — the voice + screen copilot for OpenCode

**Talk to your OpenCode chat. Literally.**

OpenCode-Assistant is a small Windows desktop app that **live-mirrors your active OpenCode chat** and turns it into a hands-free voice assistant: wake it with a word, speak, and it answers out loud with a natural neural voice — while showing the exact same conversation as OpenCode, in real time, with **zero extra tokens**.

![Main window](screenshots/01-main-window.png)

---

## ✨ What it does

- **Same chat as OpenCode, live** — reads the local OpenCode API (and its event stream), so every token, tool call, thinking state and message shows up instantly in the app. Prompts you send from the app go straight into the same OpenCode session. No second model, no extra cost.
- **Works with any model in OpenCode** — DeepSeek, Claude, Gemini, GPT, free models… switch models inside OpenCode and the header + effort chip follow along (it only offers the effort levels the current model supports).
- **Wake words** — say **“Madara”**, **“Goku”** or **“Son Goku”** and just talk. Or hold `#` / the big mic button for push-to-talk.
- **Natural spoken answers** — replies to spoken prompts are short, conversational and read aloud **sentence-by-sentence while they stream in**; typed messages never auto-speak (press **Speak** when you want it).
- **Natural local voices** — 12 built-in **Kokoro** neural voices (deep, epic, warm, British storyteller, energetic hero…) running locally and offline on CPU, with **Edge** neural voices as fallback. No voice warm-up, no voice worker, no GPU needed for speech — it starts talking with the first finished sentence.
- **Real echo cancellation** — the mic goes through Chromium AEC + noise suppression + hum filters + Silero VAD, so the assistant never hears itself, even at full speaker volume. Talk over it and it stops instantly and listens.
- **Screen sharing with a live cursor** — toggle **Screen** and it sees your display in real time with the mouse cursor drawn in a red ring, plus the window and UI element under your pointer. “Here, this looks buggy” → it knows *where*.
- **Live mouse tracker** — while sharing, a low-level mouse hook records every movement, click, drag and wheel tick ~12×/s (position, moving/idle, direction, speed, recent path) into a live activity log, so the assistant knows what you're *doing* with the mouse, not just one frozen frame. *(see the live-screen screenshots below)*
- **Photos & videos** — attach with the paperclip, `Ctrl+V` or drag & drop; they show in the chat with a **download** button (photos always saved as PNG).
- **Markdown chat** — headings, lists, code blocks, tables and links, with compact tool-activity lines like OpenCode.
- **Floating glass pill** — a tiny frosted overlay at the top of the screen: tap the orb to start/end a live conversation, quick mute/screen toggles, live voice meter, stop button.
- **Effort chip ⚡** — switch the model's thinking effort straight from the composer.
- **Slash commands** — type `/` for the full command palette (↑↓ / Tab / Enter).
- **Multi-line composer** — `Enter` sends, `Shift+Enter` adds a new line.
- **System monitor** — click the logo for live CPU/GPU load & temperature and RAM usage.
- **Mic panel** — device picker, gain, live input meter, 3-second mic test and a “last heard” line to debug your setup.
- **Light on resources** — AI models load only when you speak and unload after 5 minutes idle (~100 MB RAM at rest).
- **Tray icon + auto-start option**, **remembers window & overlay position**, **multi-monitor** screen picker.

| ⚙️ Voice, mic & overlay settings | 🖥️ System monitor |
|---|---|
| ![Settings](screenshots/02-settings-voice-mic.png) | ![System monitor](screenshots/03-system-monitor.png) |

![Floating pill](screenshots/04-floating-pill.png)

### 👁️ Live screen sharing — it sees your screen *and* where you point

While **Screen** is on (button says **LIVE**), the app keeps a live frame of your display with the mouse cursor drawn in a red ring, a **LIVE preview** sits in the corner, and the assistant gets the window + the exact UI element under your pointer — plus a continuous mouse-activity log (moving/idle, direction, speed, clicks, drags, wheel) — so *“here, this button looks buggy”* or *“what is my mouse doing right now?”* is understood instantly.

| 🖥️ Screen sharing live in the app | 🎯 What the assistant sees (live frame + cursor ring) |
|---|---|
| ![Live screen](screenshots/05-live-screen-cursor.png) | ![Live frame with cursor](screenshots/06-live-frame-cursor-ring.png) |

---

## 🚀 Installation

**The easy way (automatic):**

1. Get this project onto your PC: on GitHub click **Code → Download ZIP** and extract it (or `git clone` it, or copy the portable folder that already includes the models).
2. Open **OpenCode Desktop**, start a chat, and type:

> Install the Voice Assistant from this Files

OpenCode reads `app/INSTALL_AGENT.md` and sets up everything itself: Node.js/Electron, the Python voice environment, the AI model files (downloaded once from their official releases), the shortcuts — and makes the app fully functional.

**Manual way** (Windows 11 x64, OpenCode Desktop installed, NVIDIA GPU optional):

```powershell
# 1) Electron app
cd app
npm ci

# 2) Voice engine (Python 3.12 via uv)
uv venv .venv --python 3.12
uv pip install --python .venv\Scripts\python.exe faster-whisper edge-tts sounddevice numpy onnxruntime kokoro-onnx nvidia-cublas-cu12 nvidia-cudnn-cu12 nvidia-cuda-runtime-cu12

# 3) AI models (Kokoro TTS + Silero VAD, ~340 MB, downloaded once from their official releases)
New-Item -ItemType Directory -Force models | Out-Null
curl.exe -L -o models\kokoro-v1.0.onnx "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx"
curl.exe -L -o models\voices-v1.0.bin "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin"
curl.exe -L -o models\silero_vad.onnx "https://github.com/snakers4/silero-vad/raw/master/src/silero_vad/data/silero_vad.onnx"

# 4) Start
node_modules\electron\dist\electron.exe .
```

OpenCode Desktop must be running — the app finds its local API automatically.

---

## 🧠 How it works

```
OpenCode Desktop ──(local API + SSE events, 0 tokens)──► OpenCode-Assistant (Electron)
   chat messages · streaming text · tools · tabs · models · commands
Renderer ........ chat UI · Chromium AEC mic → 16 kHz PCM · TTS playback queue
Voice engine .... Silero VAD → faster-whisper (lazy) → wake word / barge-in → transcript
                  reply text → Kokoro TTS (lazy) → sentence chunks → audio
Screen .......... desktopCapturer + cursor ring + UI Automation pointer context
                  + low-level mouse hook → live mouse activity log (moves, clicks, drags, wheel)
Overlay ......... transparent always-on-top glass pill (created on demand)
```

- **Stack:** Electron 45, vanilla JS/CSS (no framework), Python 3.12 (faster-whisper, Silero VAD, Kokoro-82M ONNX, edge-tts fallback).
- **Privacy:** everything runs locally. The app only reads the OpenCode API on `127.0.0.1`; screenshots and the mouse log exist only while screen sharing is on and are deleted when it stops. No telemetry, no cloud, no API keys.

---

## ⚠️ Notes

- Fan-made project, not affiliated with OpenCode or any character rights holders. All voices are built-in Kokoro / Edge neural voices — no custom voice models required.
- Runs on Windows 11 with or without a dedicated GPU: speech recognition uses CUDA when available and falls back to CPU, and the voice is CPU-only anyway.
- The AI model files (Kokoro TTS ~325 MB, voices, Silero VAD) are public third-party releases and are **not committed to this repo** because of GitHub's 100 MB per-file limit — the installer downloads them from their official release pages, or you can attach them to a GitHub Release / copy them into `app\models\`.
- **License:** MIT (see [LICENSE](LICENSE)).

---

**If you like it, a ⭐ is appreciated — and tell me which features you'd want next!**
