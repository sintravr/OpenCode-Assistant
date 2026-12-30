#!/usr/bin/env python3
"""Reads the currently OPEN tabs from OpenCode Desktop's state database.

OpenCode Desktop (Rune) keeps its UI state in %APPDATA%\\rune-opencode.stable\\opencode.sqlite
(table `state`, key `tabs`). The database is locked while OpenCode runs, so we read a copy.

Prints JSON: {"tabs": ["ses_...", ...], "active": "ses_..." | null}
"""
import os
import sys
import json
import shutil
import sqlite3
import tempfile


def out(obj):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    sys.stdout.write(json.dumps(obj))
    sys.stdout.flush()


def main():
    appdata = os.environ.get("APPDATA", "")
    src_dir = os.path.join(appdata, "rune-opencode.stable")
    src_db = os.path.join(src_dir, "opencode.sqlite")
    if not os.path.exists(src_db):
        out({"tabs": [], "active": None, "error": "no db"})
        return

    dst_dir = os.path.join(tempfile.gettempdir(), "opencode", "oc_tabs_ro")
    os.makedirs(dst_dir, exist_ok=True)
    dst_db = os.path.join(dst_dir, "opencode.sqlite")
    for f in ("opencode.sqlite", "opencode.sqlite-wal", "opencode.sqlite-shm"):
        s = os.path.join(src_dir, f)
        d = os.path.join(dst_dir, f)
        try:
            if os.path.exists(s):
                shutil.copy2(s, d)
            elif os.path.exists(d):
                os.remove(d)
        except Exception:
            pass

    tabs = []
    active = None
    try:
        con = sqlite3.connect(dst_db, timeout=2)
        cur = con.cursor()
        # newest window state first
        rows = cur.execute(
            "select name, key, value, updated_at from state where name like 'opencode.window.%.dat' and key in ('tabs', 'lastActiveUrl') order by updated_at desc"
        ).fetchall()
        con.close()
    except Exception as e:
        out({"tabs": [], "active": None, "error": str(e)[:200]})
        return

    seen_windows = set()
    for name, key, value, updated in rows:
        if key == "tabs" and name not in seen_windows:
            seen_windows.add(name)
            try:
                arr = json.loads(value)
                for t in arr:
                    if isinstance(t, dict) and t.get("type") == "session" and t.get("sessionId"):
                        if t["sessionId"] not in tabs:
                            tabs.append(t["sessionId"])
            except Exception:
                pass
            break
    for name, key, value, updated in rows:
        if key == "lastActiveUrl":
            try:
                url = json.loads(value)
                if isinstance(url, str) and "/session/" in url:
                    active = url.split("/session/")[-1].split("?")[0].split("/")[0]
            except Exception:
                pass
            break

    out({"tabs": tabs, "active": active})


if __name__ == "__main__":
    main()
