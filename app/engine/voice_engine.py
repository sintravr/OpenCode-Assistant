#!/usr/bin/env python3
"""
Voice engine for OpenCode-Assistant (Madara / Goku).

Handles: microphone capture, voice-activity detection, "Madara" wake word,
conversation mode (stays awake until you say stop), push-to-talk recording,
mute, speech-to-text (faster-whisper, CPU) and text-to-speech (edge-tts).

Protocol: newline-delimited JSON on stdout (events) / stdin (commands).
"""
import sys
import os
import json
import time
import queue
import subprocess
import threading
import asyncio
import base64
import gc
import math
import re
import collections

os.environ.setdefault("PYTHONIOENCODING", "utf-8")
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", line_buffering=True)
    except Exception:
        pass

import numpy as np
import sounddevice as sd


def _setup_cuda_dlls():
    """Make pip-installed NVIDIA DLLs (cuBLAS / cuDNN / cudart) visible to CTranslate2."""
    paths = []
    try:
        import site

        candidates = []
        for sp in list(site.getsitepackages()) + [site.getusersitepackages()]:
            nv = os.path.join(sp, "nvidia")
            if os.path.isdir(nv) and nv not in candidates:
                candidates.append(nv)
        nv2 = os.path.join(sys.prefix, "Lib", "site-packages", "nvidia")
        if os.path.isdir(nv2) and nv2 not in candidates:
            candidates.append(nv2)
        for nv in candidates:
            for sub in os.listdir(nv):
                for d in ("bin", "lib"):
                    p = os.path.join(nv, sub, d)
                    if os.path.isdir(p):
                        paths.append(p)
        for p in paths:
            try:
                os.add_dll_directory(p)
            except Exception:
                pass
        if paths:
            os.environ["PATH"] = ";".join(paths) + ";" + os.environ.get("PATH", "")
    except Exception:
        pass
    return len(paths)


_CUDA_DLLS = _setup_cuda_dlls()

from faster_whisper import WhisperModel
import edge_tts

SAMPLE_RATE = 16000
BLOCK = 480  # 30 ms @ 16 kHz

WAKE_WORD = "madara"
SILENCE_END = 1.6       # seconds of silence that end a speech segment (generous: pauses mid-sentence are fine)
PRE_ROLL = 12           # blocks of pre-roll kept before speech onset
MIN_SPEECH = 0.30       # seconds - shorter segments are ignored
MAX_SEGMENT = 25.0      # hard cap for one utterance
MAX_PTT_SECONDS = 40.0  # hard cap for push-to-talk recording
ABS_THRESHOLD = 0.012   # minimum RMS speech threshold
NOISE_MULT = 2.0        # threshold = noise_floor * NOISE_MULT
# tunables (env overrides are for testing / quiet-mic fine tuning)
_ABS_THR = float(os.environ.get("DA_ABS_THRESHOLD", ABS_THRESHOLD))
_NOISE_MULT = float(os.environ.get("DA_NOISE_MULT", NOISE_MULT))
CALIB_BLOCKS = 30       # ~0.9 s ambient calibration at startup
HOTWORDS = "Madara, Goku, Son Goku, Kakarot, DeepSeek, OpenCode, Roblox, Blender, ComfyUI, Discord, Steam, Comfy, Gumroad, Payhip, Jinxxy, Surfshark, GeForce, ElevenLabs, Unity, Unreal, Recycle Bin"
PLAY_SILENCE_END = 0.45  # while Madara is talking out loud: close a VAD chunk quickly (for barge-in checks)
PLAY_CHUNK_MAX = 1.6     # while she is talking: transcribe the mic in <=1.6 s chunks to detect you talking over her (faster barge-in)


class _Biquad:
    """Tiny direct-form biquad with streaming state (operates on the 480-sample mic blocks)."""

    def __init__(self, b0, b1, b2, a1, a2):
        self.b0, self.b1, self.b2, self.a1, self.a2 = b0, b1, b2, a1, a2
        self.x1 = self.x2 = self.y1 = self.y2 = 0.0

    def run(self, x):
        y = np.empty_like(x)
        b0, b1, b2, a1, a2 = self.b0, self.b1, self.b2, self.a1, self.a2
        x1, x2, y1, y2 = self.x1, self.x2, self.y1, self.y2
        for i in range(len(x)):
            xi = float(x[i])
            yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            x2, x1 = x1, xi
            y2, y1 = y1, yi
            y[i] = yi
        self.x1, self.x2, self.y1, self.y2 = x1, x2, y1, y2
        return y


def _make_notch(f0, q, sr=SAMPLE_RATE):
    w0 = 2.0 * math.pi * f0 / sr
    cs = math.cos(w0)
    al = math.sin(w0) / (2.0 * q)
    a0 = 1.0 + al
    return _Biquad(1.0 / a0, -2.0 * cs / a0, 1.0 / a0, -2.0 * cs / a0, (1.0 - al) / a0)


def _make_highpass(fc, sr=SAMPLE_RATE):
    w0 = 2.0 * math.pi * fc / sr
    cs = math.cos(w0)
    sn = math.sin(w0)
    al = sn / (2.0 * 0.7071)
    a0 = 1.0 + al
    return _Biquad(((1.0 + cs) / 2.0) / a0, -(1.0 + cs) / a0, ((1.0 + cs) / 2.0) / a0, -2.0 * cs / a0, (1.0 - al) / a0)


class MicCleaner:
    """Cleans the raw microphone signal before VAD/STT.
    A strong low hum (e.g. 120 Hz mains/device hum) used to swamp the energy VAD, so the mic
    looked completely dead. Narrow notches kill mains hum + its 3rd harmonic, a 160 Hz high-pass
    removes rumble - speech stays untouched in the intelligible band."""

    def __init__(self):
        self.chain = [_make_notch(120.0, 3.0), _make_notch(360.0, 8.0), _make_highpass(160.0)]

    def process(self, x):
        for f in self.chain:
            x = f.run(x)
        return x


class SileroVad:
    """Silero VAD v5 (ONNX on CPU, ~2 MB) - neural speech probability per 512-sample frame.
    Replaces the plain RMS gate for speech onset: catches quiet speech, ignores fans / keyboard /
    music noise. State is carried across frames (context 64 samples + LSTM state)."""

    def __init__(self, path):
        import onnxruntime as ort

        so = ort.SessionOptions()
        so.intra_op_num_threads = 1
        so.inter_op_num_threads = 1
        so.log_severity_level = 3
        self.sess = ort.InferenceSession(path, sess_options=so, providers=["CPUExecutionProvider"])
        self.sr = np.array(SAMPLE_RATE, dtype=np.int64)
        self.reset()

    def reset(self):
        self.state = np.zeros((2, 1, 128), dtype=np.float32)
        self.ctx = np.zeros(64, dtype=np.float32)
        self.buf = np.zeros(0, dtype=np.float32)

    def prob(self, block):
        """Feed a 30 ms block; returns the newest speech probability (or None if <32 ms accumulated)."""
        b = np.asarray(block, dtype=np.float32).reshape(-1)
        self.buf = np.concatenate([self.buf, b]) if len(self.buf) else b.copy()
        p = None
        while len(self.buf) >= 512:
            chunk = self.buf[:512]
            self.buf = self.buf[512:]
            inp = np.concatenate([self.ctx, chunk])[None, :]
            out, self.state = self.sess.run(None, {"input": inp, "state": self.state, "sr": self.sr})
            self.ctx = chunk[-64:]
            p = float(out[0][0])
        if len(self.buf) > 4096:  # never let the leftover grow if called irregularly
            self.buf = self.buf[-512:]
        return p


# words too common to count as "the user said something new" during a barge-in check
_FILLER = {
    "the", "a", "an", "to", "and", "or", "of", "in", "on", "at", "for", "is", "are", "was", "were", "be", "been", "am",
    "it", "its", "this", "that", "these", "those", "i", "im", "you", "your", "youre", "we", "he", "she", "they", "them",
    "me", "my", "do", "does", "did", "have", "has", "had", "just", "so", "but", "if", "then", "as", "with", "from", "by",
}


_STRONG_INTERRUPT = {"stop", "wait", "enough", "cancel", "pause", "hush", "quiet", "hold", "shut", "quietly"}


def _edit_le1(a, b):
    """True if strings a and b differ by at most one insert/delete/replace (tiny Levenshtein)."""
    if a == b:
        return True
    la, lb = len(a), len(b)
    if abs(la - lb) > 1:
        return False
    if la > lb:
        a, b, la, lb = b, a, lb, la
    i = j = diff = 0
    while i < la and j < lb:
        if a[i] == b[j]:
            i += 1
            j += 1
            continue
        diff += 1
        if diff > 1:
            return False
        if la == lb:
            i += 1
            j += 1
        else:
            j += 1
    if j < lb or i < la:
        diff += 1
    return diff <= 1


def _word_supported(w, ref_words, ref_concat):
    """Is this heard word (or a close ASR spelling of it) contained in what Madara is saying?"""
    if len(w) <= 2:
        return w in ref_words or w in _FILLER
    if w in ref_words or w in ref_concat:
        return True
    # split / merged spellings: "open"+"code" vs "opencode", "you tube" vs "youtube"
    if len(w) >= 4:
        for r in ref_words:
            if len(r) >= 4 and r.startswith(w[:4]) and (r.startswith(w) or w.startswith(r) or _edit_le1(w, r)):
                return True
        # sliding window with at most 1 typo inside Madara's spoken text ("udub" ~ "utub")
        lw = len(w)
        for i in range(0, max(0, len(ref_concat) - lw) + 1):
            if _edit_le1(w, ref_concat[i:i + lw]):
                return True
    return False


# things Whisper invents on silence / residual echo - never real user speech
WHISPER_HALLUC = {
    "good thank you", "thank you", "thank you very much", "thanks", "thanks a lot", "thank you for watching",
    "thanks for watching", "please subscribe", "like and subscribe", "please like and subscribe",
    "see you next time", "see you in the next video", "bye", "bye bye", "goodbye", "you", "okay", "ok",
    "thank you so much", "i'll see you in the next video", "subtitles by the amara org community",
}


def is_whisper_halluc(text):
    s = " ".join(re.sub(r"[^a-z ]", " ", (text or "").lower()).split())
    return s in WHISPER_HALLUC


def barge_check(text, spoken):
    """While Madara is speaking: did this mic transcript contain the USER interrupting her?
    Returns the transcript to act on, or None if it is just her own voice echoing back.
    Fuzzy on purpose: ASR spells her words differently through the speakers ("opencode youtube"
    -> "open code, Udub"), and that must still count as echo, never as the user talking."""
    t = (text or "").strip()
    if not t:
        return None
    if is_whisper_halluc(t):
        return None
    if is_stop_phrase(t):
        return t
    hw = _words(t)
    if not hw:
        return None
    norm = _norm_phrase(t)
    if norm in INTERRUPT_WORDS:
        return t
    spoken = spoken or ""
    ref_words = set(_words(spoken))
    ref_concat = re.sub(r"[^a-z0-9]", "", spoken.lower())
    # a strong interrupt word she is NOT saying right now
    for w in hw:
        if w in _STRONG_INTERRUPT and w not in ref_words and w not in ref_concat:
            return t
    extra = [w for w in hw if not _word_supported(w, ref_words, ref_concat)]
    if len(hw) == 1 and norm in SHORT_ALLOWED and hw[0] not in ref_words:
        return t
    if len(extra) >= 2:
        return t
    return None

JUNK = {
    # Whisper hallucination artifacts / pure filler. Real one-word replies
    # ("yes", "no", "ok", "thanks", "bye") are handled by SHORT_ALLOWED instead.
    "thanks for watching", "thanks for watching!", "you", "uh", "um", "hmm", "mm",
    "the end", ".", ",", "...",
}

STOP_PHRASES = {
    "stop", "stop listening", "stop it", "please stop", "stop talking", "stop now",
    "that's all", "thats all", "that is all", "that'll be all", "that will be all",
    "goodbye", "good bye", "bye", "bye bye", "goodbye madara",
    "go to sleep", "sleep", "sleep now", "shut down", "shutdown", "power down",
    "end conversation", "end the conversation", "end chat", "end the chat",
    "we're done", "we are done", "dismissed", "stop conversation",
}
WAKE_VARIANTS = {
    "madara", "madera", "madura", "mandara", "matara", "madara's", "madaras",
    # Goku / Son Goku / Kakarot (all valid wake names too)
    "goku", "gokou", "gokuh", "gooku", "gokyu", "goku's", "songoku", "son", "sangoku", "kakarot", "kakarotto", "kakarotoh",
}
GOKU_WAKE_WORDS = {"goku", "gokou", "gokuh", "gooku", "gokyu", "songoku", "sangoku", "kakarot", "kakarotto", "kakarotoh"}

# short things you say when you interrupt Madara mid-sentence
INTERRUPT_WORDS = {
    "stop", "stop it", "wait", "wait wait", "wait a second", "wait a minute", "hold on", "hold up", "hold",
    "hey", "hey hey", "no", "no no", "nope", "enough", "quiet", "shut up", "cancel", "never mind", "nevermind",
    "excuse me", "oi", "yo", "shh", "be quiet", "silence", "pause", "stop talking", "okay stop", "ok stop", "hush",
}


def emit(obj):
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


def log(*a):
    try:
        sys.stderr.write("[engine %s] %s\n" % (time.strftime("%H:%M:%S"), " ".join(str(x) for x in a)))
        sys.stderr.flush()
    except Exception:
        pass


# ---------------------------------------------------------------- wake word
def _lev(a, b):
    if a == b:
        return 0
    if not a:
        return len(b)
    if not b:
        return len(a)
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i] + [0] * len(b)
        for j, cb in enumerate(b, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (0 if ca == cb else 1))
        prev = cur
    return prev[-1]


def wake_word_at(words, i):
    """How many words form a wake phrase starting at words[i]? 0 = none.
    Accepts: Madara (+ASR variants)  ·  Goku / Gokou / Gokuh  ·  Son Goku  ·  Kakarot."""
    if i < 0 or i >= len(words):
        return 0
    cw = re.sub(r"[^a-z]", "", words[i].lower())
    if not cw:
        return 0
    # --- Madara
    if cw.startswith("m"):
        limit = 2 if len(cw) >= 6 else 1
        if _lev(cw, WAKE_WORD) <= limit or cw.strip("s") == WAKE_WORD:
            return 1
    # --- Son Goku (two words)
    if cw == "son" and i + 1 < len(words):
        nxt = re.sub(r"[^a-z]", "", words[i + 1].lower())
        if nxt and (nxt in GOKU_WAKE_WORDS or _lev(nxt, "goku") <= 1):
            return 2
    # --- "go ku" / "go koo" (two words)
    if cw == "go" and i + 1 < len(words):
        nxt = re.sub(r"[^a-z]", "", words[i + 1].lower())
        if nxt in ("ku", "koo", "ko", "kuu", "cou"):
            return 2
    # --- Goku / Gokou / Gokuh / Kakarot
    if cw in GOKU_WAKE_WORDS or cw.rstrip("s") in GOKU_WAKE_WORDS:
        return 1
    if len(cw) >= 4 and _lev(cw, "goku") <= 1:
        return 1
    if len(cw) >= 6 and _lev(cw, "kakarot") <= 2:
        return 1
    return 0


def find_wake(text):
    """Return (index_of_wake_word or None, list_of_words)."""
    words = text.split()
    for i in range(len(words)):
        if wake_word_at(words, i):
            return i, words
    return None, words


def wake_span(words, idx):
    n = wake_word_at(words, idx)
    return n if n else 1


def _norm_phrase(text):
    t = re.sub(r"[^a-z' ]", " ", text.lower())
    t = re.sub(r"\s+", " ", t).strip()
    t = re.sub(r"^(hey|ok|okay|yo|please)\s+", "", t)
    toks = [w for w in t.split() if w not in WAKE_VARIANTS]
    t = " ".join(toks).strip()
    t = re.sub(r"^(hey|ok|okay|yo|please)\s+", "", t)
    return t


def is_stop_phrase(text):
    t = _norm_phrase(text)
    if not t:
        return False
    if t in STOP_PHRASES:
        return True
    t2 = re.sub(r"\s+(please|now|thanks|thank you)$", "", t)
    if t2 in STOP_PHRASES:
        return True
    # fuzzy: short stop words misheard by the model ("Stom", "Stob", "Bye bye" ...)
    for cand in ("stop", "goodbye", "bye bye"):
        if len(t2) <= len(cand) + 3 and _lev(t2, cand) <= 1:
            return True
    return False


def _words(text):
    return [w for w in re.sub(r"[^a-z0-9' ]", " ", (text or "").lower()).split() if w]


def is_echo_of(heard, spoken):
    """True if `heard` (what the mic picked up while Madara spoke) is just her own voice echoing back."""
    hw = _words(heard)
    sw = set(_words(spoken))
    if not hw or not sw:
        return False
    hits = sum(1 for w in hw if w in sw)
    return (hits / len(hw)) >= 0.5


# single words that are a legitimate whole message on their own
SHORT_ALLOWED = {
    "stop", "wait", "yes", "yeah", "yep", "no", "nope", "ok", "okay", "hey", "hi", "hello",
    "enough", "quiet", "pause", "resume", "continue", "cancel", "nevermind", "wrong", "correct",
    "right", "done", "next", "repeat", "again", "go", "sleep", "bye", "goodbye", "thanks",
}


def is_meaningful(text):
    """Filter out tiny ASR fragments ("I", "The", "And", ...) that are not real commands."""
    words = _words(text)
    if not words:
        return False
    t = text.strip(" .!?").lower()
    if is_stop_phrase(text):
        return True
    norm = _norm_phrase(text)
    if norm in INTERRUPT_WORDS:
        return True
    if len(words) == 1:
        return words[0] in SHORT_ALLOWED
    if t in JUNK:
        return False
    return True


def pick_input_device():
    try:
        devs = sd.query_devices()
        hosts = sd.query_hostapis()
        for i, d in enumerate(devs):
            if d.get("max_input_channels", 0) > 0 and "seiren" in d["name"].lower() and "MME" in hosts[d["hostapi"]]["name"]:
                return i
        for i, d in enumerate(devs):
            if d.get("max_input_channels", 0) > 0 and "seiren" in d["name"].lower():
                return i
    except Exception as e:
        log("device query failed:", e)
    return None  # system default


def transcribe(model, audio):
    if model is None or audio is None or len(audio) < int(SAMPLE_RATE * 0.25):
        return ""
    try:
        a = np.asarray(audio, dtype=np.float32)
        peak = float(np.abs(a).max()) if len(a) else 0.0
        if peak > 0.01:
            a = a * min(12.0, 0.92 / peak)  # normalize loudness for the model
        a = np.pad(a, (int(0.12 * SAMPLE_RATE), int(0.18 * SAMPLE_RATE)))
        segs, _info = model.transcribe(
            a,
            beam_size=1,
            language="en",
            vad_filter=False,
            condition_on_previous_text=False,
            temperature=0.0,
            without_timestamps=True,
            hotwords=HOTWORDS,
        )
        text = " ".join(s.text.strip() for s in segs).strip()
    except Exception as e:
        log("transcribe error:", e)
        return ""
    return text


APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KOKORO_MODEL = os.path.join(APP_DIR, "models", "kokoro-v1.0.onnx")
KOKORO_VOICES = os.path.join(APP_DIR, "models", "voices-v1.0.bin")
DEFAULT_VOICE = "k_am_fenrir"  # built-in Kokoro voice (local, natural, no warm-up)

# ---- lazy-loaded AI resources with idle unload: nothing heavy is kept in RAM while you are not talking.
IDLE_UNLOAD_SEC = float(os.environ.get("DA_IDLE_SEC", "300"))   # unload Whisper/Kokoro after 5 min without use
_tts_res = {"kokoro": None, "last_used": 0.0}
_stt = {"model": None, "name": "distil-large-v3", "lock": threading.Lock(), "last_used": 0.0}


def get_stt():
    """Whisper model - loaded on first use (wake word / transcription) and unloaded again when idle."""
    m = _stt["model"]
    if m is not None:
        _stt["last_used"] = time.time()
        return m
    with _stt["lock"]:
        if _stt["model"] is None:
            emit({"type": "voice_loading", "on": True, "what": "ears"})
            try:
                for dev_name, ctype in (("cuda", "float16"), ("cpu", "int8")):
                    try:
                        t0 = time.time()
                        mm = WhisperModel(_stt["name"], device=dev_name, compute_type=ctype, cpu_threads=12)
                        log("model loaded on %s (%s) in %.1fs (cuda dll dirs: %d)" % (dev_name, ctype, time.time() - t0, _CUDA_DLLS))
                        _stt["model"] = mm
                        break
                    except Exception as e:
                        log("could not load model on", dev_name, repr(e)[:300])
                if _stt["model"] is not None:
                    try:
                        tw = time.time()
                        transcribe(_stt["model"], (np.random.randn(int(0.9 * SAMPLE_RATE)).astype(np.float32) * 0.03))
                        log("warmup %.2fs" % (time.time() - tw))
                    except Exception as e:
                        log("warmup failed", repr(e)[:200])
            finally:
                emit({"type": "voice_loading", "on": False})
        _stt["last_used"] = time.time()
        return _stt["model"]


def ensure_stt_preload():
    """Start loading Whisper in the background as soon as speech begins, so the wake word is not delayed."""
    if _stt["model"] is not None:
        return
    t = _stt.get("preload")
    if t is not None and t.is_alive():
        return
    t = threading.Thread(target=get_stt, daemon=True)
    _stt["preload"] = t
    t.start()


def _parse_rate(rate):
    try:
        return 1.0 + float(str(rate).replace("%", "").strip()) / 100.0
    except Exception:
        return 1.0


_tts_gen = 0  # bumped whenever a speech job is cancelled/finished -> queued chunks of old jobs are dropped


def _tts_stale(job):
    return job.get("gen") is not None and job.get("gen") != _tts_gen


def tts_worker(q):
    # keep synthesis at below-normal priority so it never makes the UI stutter
    try:
        import ctypes

        ctypes.windll.kernel32.SetThreadPriority(ctypes.windll.kernel32.GetCurrentThreadId(), -1)
    except Exception:
        pass
    kokoro_failed = False
    while True:
        job = q.get()
        if job is None:
            break
        if _tts_stale(job):
            continue
        jid = job.get("id")
        out_base = job.get("out")
        voice = str(job.get("voice", DEFAULT_VOICE))
        text = job.get("text", "")
        done = False
        kokoro = _tts_res.get("kokoro")
        if voice.lower().startswith(("goku", "rvc", "k_goku")):
            voice = DEFAULT_VOICE  # legacy Goku/RVC voices were removed -> built-in Kokoro voice

        # ---- Kokoro neural TTS (local, offline, natural voice)
        if voice.startswith("k_") and not kokoro_failed and os.path.exists(KOKORO_MODEL) and os.path.exists(KOKORO_VOICES):
            try:
                if kokoro is None:
                    t0 = time.time()
                    from kokoro_onnx import Kokoro

                    kokoro = Kokoro(KOKORO_MODEL, KOKORO_VOICES)
                    _tts_res["kokoro"] = kokoro
                    log("kokoro loaded in %.2fs" % (time.time() - t0))
                import wave

                speed = min(1.6, max(0.6, _parse_rate(job.get("rate", "+0%"))))
                samples, sr = kokoro.create(text, voice=voice[2:], speed=speed, lang="en-us")
                _tts_res["last_used"] = time.time()
                peak = float(np.abs(samples).max()) if len(samples) else 0.0
                if peak > 0.98:
                    samples = samples * (0.98 / peak)
                pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype(np.int16)
                path = out_base + ".wav"
                with wave.open(path, "wb") as w:
                    w.setnchannels(1)
                    w.setsampwidth(2)
                    w.setframerate(sr)
                    w.writeframes(pcm.tobytes())
                if _tts_stale(job):
                    try:
                        os.remove(path)
                    except Exception:
                        pass
                    continue
                emit({"type": "tts", "id": jid, "ok": True, "path": path, "engine": "kokoro"})
                done = True
            except Exception as e:
                log("kokoro error:", repr(e)[:300])
                if kokoro is None:
                    kokoro_failed = True

        kokoro = None  # drop the local reference: the shared _tts_res entry owns it, so idle unload really frees RAM
        if done:
            continue

        # ---- fallback: Edge neural TTS (online)
        try:
            path = out_base + ".mp3"
            edge_voice = voice if not voice.startswith("k_") else "en-US-GuyNeural"

            async def _run():
                comm = edge_tts.Communicate(
                    text,
                    voice=edge_voice,
                    rate=job.get("rate", "+0%"),
                    pitch=job.get("pitch", "-10Hz"),
                )
                await comm.save(path)

            asyncio.run(_run())
            if _tts_stale(job):
                try:
                    os.remove(path)
                except Exception:
                    pass
                continue
            if os.path.exists(path) and os.path.getsize(path) > 500:
                emit({"type": "tts", "id": jid, "ok": True, "path": path, "engine": "edge"})
            else:
                emit({"type": "tts", "id": jid, "ok": False, "error": "no audio produced"})
        except Exception as e:
            log("tts error:", e)
            emit({"type": "tts", "id": jid, "ok": False, "error": str(e)})


def main():
    model_name = "distil-large-v3"
    args = sys.argv[1:]
    if "--model" in args:
        try:
            model_name = args[args.index("--model") + 1]
        except Exception:
            pass

    # lazy: the Whisper model is only loaded on the first speech / transcription (see get_stt)
    _stt["name"] = model_name
    emit({"type": "status", "message": "speech model ready (loads on first use)"})

    audio_q = queue.Queue()
    cmd_q = queue.Queue()
    tts_q = queue.Queue()
    threading.Thread(target=tts_worker, args=(tts_q,), daemon=True).start()

    def audio_cb(indata, frames, time_info, status):
        audio_q.put(indata[:, 0].copy())

    def stdin_reader():
        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    cmd_q.put(json.loads(line))
                except Exception:
                    pass
        except Exception:
            pass
        cmd_q.put({"cmd": "shutdown"})

    threading.Thread(target=stdin_reader, daemon=True).start()

    dev = pick_input_device()
    stream = None
    ext_mic = "--ext-mic" in args
    test_wav = None
    if "--test-wav" in args:
        try:
            test_wav = args[args.index("--test-wav") + 1]
        except Exception:
            test_wav = None

    def open_sd_stream():
        """Open the microphone directly via sounddevice (fallback when the app's AEC mic fails)."""
        nonlocal stream
        if stream is not None:
            return True
        for try_dev in ([dev, None] if dev is not None else [None]):
            try:
                name = sd.query_devices(try_dev)["name"] if try_dev is not None else "system default"
                log("input device:", try_dev, name)
                stream = sd.InputStream(
                    samplerate=SAMPLE_RATE, channels=1, dtype="float32", blocksize=BLOCK, device=try_dev, callback=audio_cb
                )
                stream.start()
                return True
            except Exception as e:
                log("could not open input device", try_dev, e)
                stream = None
        return False

    # neural VAD (optional: falls back to the RMS gate if the model file is missing)
    silero = None
    try:
        sp = os.path.join(APP_DIR, "models", "silero_vad.onnx")
        if os.path.exists(sp):
            silero = SileroVad(sp)
            log("silero vad loaded")
    except Exception as e:
        log("silero vad unavailable:", repr(e)[:200])
        silero = None

    if test_wav:
        # deterministic test mode: feed a 16 kHz mono 16-bit WAV through the same queue as the mic
        import wave as _wave

        def feeder():
            try:
                wf = _wave.open(test_wav, "rb")
                sr = wf.getframerate()
                t_start = time.time()
                idx = 0
                while True:
                    data = wf.readframes(BLOCK)
                    if len(data) == 0:
                        break
                    arr = np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0
                    audio_q.put(arr)
                    idx += 1
                    nxt = t_start + idx * (BLOCK / sr)
                    d = nxt - time.time()
                    if d > 0:
                        time.sleep(d)
                wf.close()
            except Exception as e:
                log("test feeder error:", e)

        threading.Thread(target=feeder, daemon=True).start()
        log("TEST MODE: feeding", test_wav)
    elif ext_mic:
        # the Electron renderer captures the mic with Chromium's echo cancellation / noise suppression
        # and sends 16 kHz PCM frames as {"cmd":"audio","pcm":"<int16 base64>"}; no sounddevice stream.
        log("microphone: external PCM from app (Chromium AEC + noise suppression)")
    else:
        if not open_sd_stream():
            emit({"type": "error", "message": "No microphone could be opened. Check Windows microphone privacy settings."})
            return

    # ---------------- state
    wake_enabled = True
    paused = False
    muted = False
    conv_active = False
    shutdown = False

    ptt_rec = False
    ptt_buf = []

    noise = 0.006
    calib_left = CALIB_BLOCKS
    calib_vals = []

    preroll = collections.deque(maxlen=PRE_ROLL)
    speech_active = False
    speech_buf = []
    speech_start = 0.0
    silence_blocks = 0
    last_level = 0.0

    tts_text_current = ""      # everything Madara is currently saying (accumulated over streamed chunks)
    echo_level = 0.02          # measured level of her own voice leaking into the mic
    echo_peak = 0.03           # running peak of her playback leaking into the mic (for fast double-talk barge-in)
    echo_learn = 0
    playback_active = False    # True only while audio is actually playing out of the speakers
    echo_tail_text = ""        # last complete spoken text, for ignoring echo right after playback ends
    echo_tail_until = 0.0
    barge_hist = collections.deque(maxlen=10)
    paused_buf = collections.deque(maxlen=30)
    seg_peak = 0.0             # loudest block of the current VAD segment (double-talk evidence)
    mic_clean = MicCleaner()   # notch hum + high-pass on the raw mic signal
    floor_hist = collections.deque(maxlen=500)  # recent block RMS (15 s) -> adaptive ambient noise floor
    floor_tick = 0
    mic_gain = 1.0             # user "mic gain" multiplier from settings
    vad_prob = 0.0             # latest Silero speech probability
    test_rec = 0               # >0: recording blocks for the settings "Test mic" button
    test_buf = []
    ext_stream = ext_mic and not test_wav  # audio frames arrive from the app (AEC mic)
    audio_cmd_n = [0]                      # debug counter for external PCM frames

    def bump_tts_gen():
        global _tts_gen
        _tts_gen += 1

    def reset_vad():
        nonlocal speech_active, speech_buf, silence_blocks, seg_peak
        speech_active = False
        speech_buf = []
        silence_blocks = 0
        seg_peak = 0.0
        preroll.clear()

    def drain_audio():
        try:
            while True:
                audio_q.get_nowait()
        except queue.Empty:
            pass

    def emit_state(st):
        emit({"type": "state", "state": st})

    def set_conv(active):
        nonlocal conv_active
        if conv_active == active:
            return
        conv_active = active
        emit({"type": "conversation", "active": active})

    last_emit = {"text": "", "at": 0.0}

    def emit_transcript(text, mode):
        now = time.time()
        key = _norm_phrase(text)
        if key == last_emit["text"] and (now - last_emit["at"]) < 3.0:
            log("duplicate ignored:", repr(text[:60]))
            return False
        last_emit["text"] = key
        last_emit["at"] = now
        emit({"type": "transcript", "mode": mode, "text": text})
        return True

    def heard_event(text, outcome):
        """Every recognised utterance goes to the app's settings panel ("What I heard last")."""
        try:
            emit({"type": "heard", "text": (text or "")[:400], "outcome": outcome})
        except Exception:
            pass

    def handle_voice_text(text):
        """Process one transcribed utterance in hands-free mode. Returns what happened (for the UI)."""
        t = (text or "").strip()
        if not t:
            return "empty"
        if is_whisper_halluc(t):
            log("silence hallucination ignored:", repr(t[:60]))
            heard_event(t, "ignored (Whisper silence hallucination)")
            return "halluc"
        # Echo tail: a few seconds after Madara finished speaking, anything that is (mostly) made of
        # her own words is still the speaker tail ringing in the room -> never a user message.
        if time.time() < echo_tail_until and echo_tail_text and not is_stop_phrase(t) and is_echo_of(t, echo_tail_text):
            log("echo tail ignored:", repr(t[:80]))
            heard_event(t, "echo tail ignored")
            return "echo-tail"
        if conv_active:
            if is_stop_phrase(t):
                log("conversation ended by voice:", repr(t))
                set_conv(False)
                emit_state("idle_wake")
                heard_event(t, "stop word - conversation ended")
                return "stop"
            idx, words = find_wake(t)
            if idx is not None:
                rest = words[:idx] + words[idx + wake_span(words, idx):]
                out = " ".join(rest).strip()
                if not out:
                    emit({"type": "wake"})  # said the wake word again while active - just chime
                    heard_event(t, "wake word only")
                    return "wake-only"
                t = out
            if not is_meaningful(t):
                log("fragment ignored:", repr(t[:60]))
                heard_event(t, "fragment ignored")
                return "fragment"
            ok = emit_transcript(t, "conversation")
            heard_event(t, "sent" if ok else "duplicate ignored")
            return "sent" if ok else "duplicate"

        # not in a conversation yet: wake word required
        idx, words = find_wake(t)
        if idx is None:
            heard_event(t, "no wake word - ignored")
            return "idle"
        rest = words[:idx] + words[idx + wake_span(words, idx):]
        out = " ".join(rest).strip()
        if out and is_stop_phrase(out):
            emit_state("idle_wake")
            heard_event(t, "stopped")
            return "stop"
        if out and not is_meaningful(out):
            out = ""  # "Madara, I" -> just wake up, don't send the fragment
        set_conv(True)
        emit({"type": "wake"})
        emit_state("idle_wake")
        if out:
            emit_transcript(out, "wake")
            heard_event(out, "sent (wake word)")
            return "wake-sent"
        heard_event(t, "wake word - conversation started")
        return "wake"

    def finish_ptt():
        nonlocal ptt_rec, ptt_buf
        if not ptt_rec:
            return
        ptt_rec = False
        buf = list(ptt_buf)
        ptt_buf = []
        dur = len(buf) / SAMPLE_RATE
        if dur >= 0.3:
            emit_state("transcribing")
            audio = np.concatenate(buf)
            text = transcribe(get_stt(), audio)
            log("ptt heard (dur=%.1fs): %r" % (dur, text))
            if text and text.strip(" .!?").lower() not in JUNK:
                if is_stop_phrase(text):
                    set_conv(False)
                    emit_state("idle_wake")
                    heard_event(text, "stop word")
                    return
                if is_meaningful(text):
                    set_conv(True)
                    emit_state("idle_wake")
                    emit_transcript(text, "ptt")
                    heard_event(text, "sent (push-to-talk)")
                    return
                heard_event(text, "fragment ignored")
            else:
                heard_event(text, "nothing usable heard")
        emit({"type": "transcript_empty", "mode": "ptt"})
        emit_state("idle_wake")

    def idle_housekeeping():
        """Unload the Whisper model / Kokoro after IDLE_UNLOAD_SEC seconds without use (frees RAM)."""
        try:
            now2 = time.time()
            if _stt["model"] is not None and not conv_active and not (paused and playback_active) and now2 - _stt["last_used"] > IDLE_UNLOAD_SEC:
                if _stt["lock"].acquire(timeout=0.2):
                    try:
                        if _stt["model"] is not None and time.time() - _stt["last_used"] > IDLE_UNLOAD_SEC:
                            _stt["model"] = None
                            gc.collect()
                            log("speech model unloaded (idle) - RAM freed")
                    finally:
                        _stt["lock"].release()
            if _tts_res.get("kokoro") is not None and _tts_res.get("last_used", 0.0) > 0 and tts_q.empty() and now2 - _tts_res.get("last_used", 0.0) > IDLE_UNLOAD_SEC:
                _tts_res["kokoro"] = None
                gc.collect()
                log("kokoro unloaded (idle) - RAM freed")
        except Exception:
            pass

    emit({"type": "ready"})
    emit_state("idle_wake")


    while not shutdown:
        # ---------------- commands
        while True:
            try:
                c = cmd_q.get_nowait()
            except queue.Empty:
                break
            cmd = c.get("cmd")
            if cmd == "shutdown":
                shutdown = True
                break
            elif cmd == "ptt_start":
                if muted:
                    continue
                ptt_rec = True
                ptt_buf = []
                reset_vad()
                log("ptt start")
                emit_state("recording")
            elif cmd == "ptt_stop":
                finish_ptt()
            elif cmd == "listen_pause":
                # a speech job starts (synthesis still running -> no audio yet)
                paused = True
                playback_active = False
                tts_text_current = ""
                echo_level = 0.02
                echo_learn = 0
                barge_hist.clear()
                paused_buf.clear()
                reset_vad()
            elif cmd == "listen_resume":
                paused = False
                playback_active = False
                if tts_text_current:
                    echo_tail_text = (echo_tail_text + " " + tts_text_current).strip()[-3000:]
                    echo_tail_until = time.time() + 4.0
                tts_text_current = ""
                echo_learn = 0
                barge_hist.clear()
                paused_buf.clear()
                reset_vad()
                drain_audio()
                bump_tts_gen()  # drop any queued TTS chunks of the finished/cancelled job
            elif cmd == "tts_playback":
                # renderer reports that real audio is now coming out of the speakers -> learn echo
                if not playback_active:
                    playback_active = True
                    echo_level = 0.02
                    echo_learn = 10
                    barge_hist.clear()
                    paused_buf.clear()
            elif cmd == "set_wake":
                wake_enabled = bool(c.get("enabled", True))
                if not wake_enabled:
                    set_conv(False)
                    reset_vad()
                if not muted:
                    emit_state("idle_wake")
            elif cmd == "set_muted":
                muted = bool(c.get("muted", False))
                reset_vad()
                if muted:
                    ptt_rec = False
                    ptt_buf = []
                    set_conv(False)
                    emit_state("muted")
                else:
                    drain_audio()
                    emit_state("idle_wake")
            elif cmd == "sleep":
                set_conv(False)
                reset_vad()
                emit_state("idle_wake")
            elif cmd == "speak":
                txt = c.get("text", "") or ""
                if c.get("append"):
                    tts_text_current = (tts_text_current + " " + txt).strip()
                else:
                    tts_text_current = txt
                if len(tts_text_current) > 4000:
                    tts_text_current = tts_text_current[-4000:]
                c["gen"] = _tts_gen
                tts_q.put(c)
            elif cmd == "audio":
                # 16 kHz mono int16 PCM frames from the app's AEC microphone (base64)
                if ext_stream:
                    try:
                        arr = np.frombuffer(base64.b64decode(c.get("pcm") or ""), dtype=np.int16).astype(np.float32) / 32768.0
                        if len(arr) and audio_q.qsize() < 80:
                            audio_q.put(arr)
                    except Exception:
                        pass
            elif cmd == "mic_fallback":
                # the renderer could not open the AEC mic -> use sounddevice directly
                if test_wav is None and stream is None:
                    if open_sd_stream():
                        ext_stream = False
                        if silero is not None:
                            silero.reset()
                        log("mic fallback: using sounddevice directly")
            elif cmd == "set_gain":
                try:
                    mic_gain = float(max(0.25, min(4.0, float(c.get("gain", 1.0)))))
                except Exception:
                    mic_gain = 1.0
            elif cmd == "test_record":
                try:
                    secs = float(c.get("seconds", 3.0))
                except Exception:
                    secs = 3.0
                test_rec = max(1, int(secs * SAMPLE_RATE / BLOCK))
                test_buf = []
                reset_vad()
                emit({"type": "test_result", "text": "", "started": True})
            elif cmd == "conv_toggle":
                if conv_active:
                    set_conv(False)
                    emit_state("idle_wake")
                else:
                    set_conv(True)
                    emit({"type": "wake"})
                    emit_state("idle_wake")
            elif cmd == "ping":
                emit({"type": "pong"})

        if shutdown:
            break

        try:
            blk = audio_q.get(timeout=0.1)
        except queue.Empty:
            idle_housekeeping()
            continue

        if mic_gain != 1.0:
            blk = blk * mic_gain
        blk = mic_clean.process(blk)  # remove mains hum / rumble BEFORE any level / VAD / STT work
        rms = float(np.sqrt(np.mean(blk * blk)))
        now = time.time()
        idle_housekeeping()
        if now - last_level > 0.11:
            last_level = now
            emit({"type": "level", "v": round(min(1.0, rms * 9.0), 3)})

        # neural speech probability for this frame (None while <32 ms accumulated)
        p_new = silero.prob(blk) if silero is not None else None
        if p_new is not None:
            vad_prob = p_new
        elif silero is None:
            vad_prob = 0.0

        if muted:
            continue

        # ---- settings "Test mic" recording (3 s) -> transcribe and report, never sends a prompt
        if test_rec > 0:
            test_buf.append(blk)
            test_rec -= 1
            if test_rec == 0:
                audio = np.concatenate(test_buf)
                test_buf = []
                text = transcribe(get_stt(), audio)
                log("mic test heard: %r" % text)
                emit({"type": "test_result", "text": text})
                emit_state("idle_wake")
            continue

        # ---- push to talk has priority
        if ptt_rec:
            ptt_buf.append(blk)
            if len(ptt_buf) >= int(MAX_PTT_SECONDS * SAMPLE_RATE / BLOCK):
                log("ptt auto-stop (max length)")
                finish_ptt()
            continue

        if paused and playback_active:
            ensure_stt_preload()  # barge-in needs Whisper too: already loading while she speaks
            # ---- FAST PATH: you talk much louder than Madara's voice leaking into the mic -> barge-in at once.
            # (The reliable slow path is the short-chunk transcription / barge_check further below.)
            paused_buf.append(blk)
            if echo_learn > 0:
                echo_level = 0.8 * echo_level + 0.2 * rms
                echo_peak = max(echo_peak, rms)
                echo_learn -= 1
                barge_hist.clear()
            else:
                if rms > echo_peak:
                    echo_peak = rms
                else:
                    echo_peak = echo_peak * 0.996 + rms * 0.004
                bthr = max(0.03, echo_peak * 1.4)  # clearly louder than her loudest playback peaks (AEC keeps echo low)
                barge_hist.append(1 if rms > bthr else 0)
                if len(barge_hist) >= 10 and sum(barge_hist) >= 7:
                    log("barge-in (energy) rms=%.3f echo_peak=%.3f" % (rms, echo_peak))
                    paused = False
                    playback_active = False
                    echo_learn = 0
                    barge_hist.clear()
                    bump_tts_gen()
                    speech_active = True
                    speech_buf = list(paused_buf)
                    speech_start = now
                    silence_blocks = 0
                    seg_peak = rms
                    paused_buf.clear()
                    set_conv(True)
                    emit({"type": "barge_in"})
                    emit_state("listening")

        if not wake_enabled:
            continue

        # ---- ambient noise calibration at startup
        if calib_left > 0:
            calib_vals.append(rms)
            calib_left -= 1
            if calib_left == 0 and calib_vals:
                noise = max(0.004, float(np.median(calib_vals)))
                log("ambient noise floor:", round(noise, 5))
            continue

        # adaptive ambient noise floor: 12th percentile of the last 15 s of mic blocks
        # (ignores Madara's own playback while it is audible; follows real room changes in seconds)
        if not (paused and playback_active):
            floor_hist.append(rms)
            if len(floor_hist) >= 100 and (floor_tick % 3 == 0):
                noise = max(0.004, float(np.percentile(floor_hist, 12)))
        floor_tick += 1

        thr = max(_ABS_THR, noise * _NOISE_MULT)
        playing = paused and playback_active

        # speech decision: Silero neural VAD when available (robust against noise, catches quiet speech),
        # else the old RMS gate. Small RMS floor avoids firing on digital silence / very faint noise.
        if silero is not None:
            voice_now = vad_prob >= 0.5 and rms > max(0.0025, noise * 1.2)
            silent_now = vad_prob < 0.35 and rms < max(thr * 1.6, noise * 1.6)
        else:
            voice_now = rms > thr
            silent_now = rms < max(thr * 0.6, noise * 1.05)

        if not speech_active:
            preroll.append(blk)
            if voice_now:
                ensure_stt_preload()  # start loading Whisper NOW (while you are still speaking) instead of after the phrase
                speech_active = True
                speech_buf = list(preroll)
                speech_start = now
                silence_blocks = 0
                seg_peak = rms
                if conv_active:
                    emit_state("listening")
        else:
            speech_buf.append(blk)
            if rms > seg_peak:
                seg_peak = rms
            if silent_now:
                silence_blocks += 1
            else:
                silence_blocks = 0

            elapsed = now - speech_start
            sil_need = PLAY_SILENCE_END if playing else SILENCE_END
            max_len = PLAY_CHUNK_MAX if playing else MAX_SEGMENT
            if silence_blocks * (BLOCK / SAMPLE_RATE) >= sil_need or elapsed > max_len:
                if silence_blocks:
                    audio = np.concatenate(speech_buf[:-silence_blocks])
                else:
                    audio = np.concatenate(speech_buf)
                dur = len(audio) / SAMPLE_RATE
                was_conv = conv_active
                peak = seg_peak
                reset_vad()
                barged = False
                if dur >= MIN_SPEECH:
                    speaking_now = paused and playback_active  # her voice is playing: could be echo, or the user interrupting
                    if not speaking_now:
                        emit_state("transcribing")
                    text = transcribe(get_stt(), audio)
                    drain_audio()
                    log("heard (%s): %r" % ("speaking" if speaking_now else ("conv" if was_conv else "idle"), text))
                    valid = bool(text) and text.strip(" .!?").lower() not in JUNK
                    if speaking_now:
                        if valid:
                            hit = barge_check(text, tts_text_current)
                            # real double-talk is loud; a quiet mic (AEC residual, silence hallucinations) is not an interruption
                            loud_ok = peak >= max(0.02, echo_peak * 0.55)
                            if hit and loud_ok:
                                log("barge-in by voice (peak=%.3f echo=%.3f): %r" % (peak, echo_peak, hit[:100]))
                                paused = False
                                playback_active = False
                                bump_tts_gen()
                                tts_text_current = ""
                                set_conv(True)
                                emit({"type": "barge_in"})
                                handle_voice_text(hit)
                                barged = True
                            elif hit:
                                log("too quiet to interrupt (peak=%.3f echo_peak=%.3f): %r" % (peak, echo_peak, text[:80]))
                                heard_event(text, "ignored (too quiet while she speaks)")
                            else:
                                log("echo ignored (peak=%.3f echo=%.3f): %r" % (peak, echo_peak, text[:80]))
                                heard_event(text, "echo ignored (her own voice)")
                    elif valid:
                        handle_voice_text(text)
                if not barged and not (paused and playback_active):
                    emit_state("idle_wake")

    try:
        if stream is not None:
            stream.stop()
            stream.close()
    except Exception:
        pass
    tts_q.put(None)
    log("bye")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        import traceback

        log("FATAL:", e, traceback.format_exc())
        emit({"type": "error", "message": str(e)})
        sys.exit(1)
