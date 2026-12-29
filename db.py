"""Optional PostgreSQL / Supabase storage. Active only when DATABASE_URL is set."""
import os
import queue
import threading

import psycopg
from psycopg.types.json import Jsonb

URL = os.getenv("DATABASE_URL", "")
_logs: queue.Queue = queue.Queue(maxsize=500)


def enabled():
    return bool(URL)


def connect():
    # prepare_threshold=None keeps Supabase's connection pooler happy
    return psycopg.connect(URL, connect_timeout=8, prepare_threshold=None)


def _writer():
    """Write logs in the background so requests never wait for the database."""
    while True:
        level, message = _logs.get()
        try:
            with connect() as con:
                con.execute("INSERT INTO automation_logs(level, message) VALUES (%s, %s)",
                            (level, message))
        except Exception as err:
            print(f"log not stored: {type(err).__name__}")


if URL:
    threading.Thread(target=_writer, daemon=True).start()


def add_log(level, message):
    if URL:
        try:
            _logs.put_nowait((level, message))
        except queue.Full:
            pass  # dropping a log line is better than blocking


def get_setting(key):
    with connect() as con:
        row = con.execute("SELECT value FROM settings WHERE key = %s", (key,)).fetchone()
    return row[0] if row else None


def set_setting(key, value, con=None):
    sql = ("INSERT INTO settings(key, value) VALUES (%s, %s) "
           "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()")
    if con:
        con.execute(sql, (key, Jsonb(value)))
    else:
        with connect() as own:
            own.execute(sql, (key, Jsonb(value)))


def sync_notes(notes, keys):
    """Last-write-wins merge in one transaction; returns every stored note."""
    with connect() as con:
        if keys:  # the first device to sync decides the encryption salt
            con.execute("INSERT INTO settings(key, value) VALUES ('vault_keys', %s) "
                        "ON CONFLICT (key) DO NOTHING", (Jsonb(keys),))
        for n in notes:
            con.execute(
                """INSERT INTO vault_notes(id, created_ms, updated_ms, deleted, body, enc)
                   VALUES (%s, %s, %s, %s, %s, %s)
                   ON CONFLICT (id) DO UPDATE SET updated_ms = EXCLUDED.updated_ms,
                     deleted = EXCLUDED.deleted, body = EXCLUDED.body, enc = EXCLUDED.enc
                   WHERE vault_notes.updated_ms < EXCLUDED.updated_ms""",
                (n["id"], n["time"], n["updated"], n["deleted"],
                 None if n["deleted"] else n["text"],
                 None if n["deleted"] or not n["enc"] else Jsonb(n["enc"])))
        rows = con.execute("SELECT id, created_ms, updated_ms, deleted, body, enc "
                           "FROM vault_notes").fetchall()
    return [{"id": r[0], "time": r[1], "updated": r[2], "deleted": r[3],
             "text": r[4], "enc": r[5]} for r in rows]
