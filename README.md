# OpenCode-Assistant

**A voice + live-screen assistant for OpenCode on Windows.**

I built this because I wanted to actually talk to my OpenCode chats instead of typing everything, and because saying "look at this button here" over and over got old. So it also watches my screen, my cursor and my mouse in real time.

It's a small Electron app that mirrors whatever chat you have open in OpenCode Desktop — same session, same model, zero extra tokens, it just reads the local OpenCode API and its event stream — and puts a proper voice + screen layer on top.

![OpenCode-Assistant main window](screenshots/01-main-window.png)

> If this is useful to you, you can buy me a coffee: **[buymeacoffee.com/sintravr](https://buymeacoffee.com/sintravr)** ☕

## Live screen sharing — in real time

This is the part I care about most, and I haven't seen another OpenCode voice tool do it like this. Most "screen" features take one screenshot when you press a button. This one keeps watching while you work.

Turn **Screen** on and:

- it keeps a live frame of your display, with your **mouse cursor drawn in a red ring**, so "here" or "this button" means something;
- a **live mouse tracker** (a low-level mouse hook, about 12 samples per second) records every move, click, drag and wheel tick — position, moving or idle, direction, speed, recent cursor path — into a live activity log the assistant can read whenever it wants;
- it also knows which **window** you're in and which **UI element** is under your pointer, via Windows UI Automation;
- a small **LIVE preview** shows up in the app while sharing, and the screenshot + mouse log are deleted the moment you turn Screen off.

So "what am I pointing at?", "is this button broken?" or "what is my mouse doing right now?" get answered from what's actually happening, not guessed from one frozen picture.

| Screen sharing live in the app | What the assistant sees (live frame + cursor ring) |
|---|---|
| ![Live screen](screenshots/05-live-screen-cursor.png) | ![Live frame with cursor](screenshots/06-live-frame-cursor-ring.png) |

## What else it does

- **Mirrors your OpenCode chat live** — messages, streaming text, tool calls, thinking state, tabs; anything you type in the app goes into the same OpenCode session. No second model, no extra tokens.
- **Works with any OpenCode model** — DeepSeek, Claude, Gemini, GPT, free ones… switch models in OpenCode and the header + effort chip follow along (it only shows the effort levels the current model actually has).
- **Wake words** — say "Madara", "Goku" or "Son Goku" and just talk. Or hold `#` / the big mic button for push-to-talk.
- **Spoken replies** — when you talk to it, the answer is short, conversational and gets read out loud sentence by sentence while it's still streaming in. Typed messages stay quiet unless you hit Speak.
- **Local voices** — 12 built-in Kokoro neural voices (Fenrir is the default, there are deep, warm, British, energetic ones too) that run offline on the CPU, with Edge neural voices as a fallback. No voice warm-up, no extra voice process, no GPU needed for talking.
- **Echo cancellation** — Chromium AEC + noise suppression + hum filters + Silero VAD, so it doesn't hear itself through the speakers, and if you talk over it, it stops and listens.
- **Photos & videos** — attach with the paperclip, `Ctrl+V` or drag & drop; they show up in the chat with a download button (photos get saved as PNG).
- **Markdown chat** — headings, lists, code blocks, tables, links, plus compact tool-activity lines like OpenCode has.
- **Floating glass pill** — a little frosted overlay at the top of the screen: tap the orb to start/stop a live conversation, quick mute/screen buttons, voice meter, stop button.
- **Effort chip** — switch the model's thinking effort right from the composer.
- **Slash commands** — type `/` for the command palette (arrows / Tab / Enter).
- **Multi-line input** — `Enter` sends, `Shift+Enter` makes a new line.
- **System monitor** — click the logo for CPU/GPU load & temperatures and RAM usage.
- **Mic panel** — pick your device, set gain, see the input level, run a 3-second mic test, and check the "last heard" line when something isn't picking up.
- **Easy on RAM** — models only load when you speak and unload after 5 minutes idle (~100 MB at rest).
- **Tray icon + optional auto-start**, remembers window and overlay position, multi-monitor screen picker.

| Voice, mic & overlay settings | System monitor |
|---|---|
| ![Settings](screenshots/02-settings-voice-mic.png) | ![System monitor](screenshots/03-system-monitor.png) |

![Floating pill](screenshots/04-floating-pill.png)

## If you want the real Son Goku voice

The app ships with the built-in Kokoro voices, and that's what it uses by default. If you want Son Goku's actual voice (the Dragon Ball FighterZ one), just tell your OpenCode AI:

> Replace the voice with "Goku-FighterZ.zip" from the internet

…and OpenCode will do it for you, basically.

## Installation

1. Grab the project: click **Code → Download ZIP** here on GitHub and extract it (or `git clone` it).
2. Open **OpenCode Desktop**, start any chat, and type:

> Install the Voice Assistant from this Files

That's it. OpenCode reads `app/INSTALL_AGENT.md`, checks what your PC is missing — Node.js, uv/Python, the Python packages, the AI model files, the shortcuts — and installs only what's needed, all by itself. You can just watch it work, then start the app.

## How it works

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

- **Stack:** Electron 45, plain JS/CSS (no framework), Python 3.12 (faster-whisper, Silero VAD, Kokoro-82M ONNX, edge-tts fallback).
- **Privacy:** it all runs locally. The app only talks to the OpenCode API on `127.0.0.1`; screenshots and the mouse log only exist while screen sharing is on and are deleted when it stops. No telemetry, no cloud, no API keys.

## Support

If OpenCode-Assistant saves you some time, you can support development here:

**☕ [Buy me a coffee → buymeacoffee.com/sintravr](https://buymeacoffee.com/sintravr)** — thank you!

## Notes

- Fan-made project, not affiliated with OpenCode or any character rights holders. All voices are built-in Kokoro / Edge neural voices.
- Works on Windows 11 with or without a dedicated GPU: speech recognition uses CUDA when available and falls back to CPU, and the voice is CPU-only anyway.
- The AI model files (Kokoro TTS ~325 MB, voices, Silero VAD) are public third-party releases and aren't committed to this repo because of GitHub's 100 MB per-file limit. The installer downloads them from their official release pages (see `app/INSTALL_AGENT.md`).
- **License:** MIT — see [LICENSE](LICENSE).

---

If you like it, a ⭐ is appreciated — and tell me what you'd want next. ☕ [Buy me a coffee](https://buymeacoffee.com/sintravr)
