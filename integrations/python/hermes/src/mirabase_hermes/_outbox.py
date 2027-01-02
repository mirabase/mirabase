from __future__ import annotations

import json
import os
import sqlite3
import time
import uuid
from collections.abc import Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

MAX_TURNS = 1000
MAX_AGE_SECONDS = 7 * 24 * 3600.0
# How long a turn taken to be sent stays hidden from other processes of the profile. Longer than one request may take.
LEASE_SECONDS = 60.0
# A turn the service failed on this many times is tried again after the later ones.
TRIES_BEFORE_LATER_TURNS = 5

_SCHEMA = """
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, space TEXT NOT NULL, batch TEXT NOT NULL,
  created_at REAL NOT NULL, leased_until REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS dropped (id INTEGER PRIMARY KEY CHECK (id = 1), turns INTEGER NOT NULL);
INSERT OR IGNORE INTO dropped VALUES (1, 0);
CREATE TABLE IF NOT EXISTS refused (id INTEGER PRIMARY KEY CHECK (id = 1), reason TEXT NOT NULL);
"""


@dataclass(frozen=True)
class Turn:
    id: int
    # The idempotency key, the same on every attempt.
    key: str
    # The arguments of ``conversations.add``, the same on every attempt.
    batch: dict[str, Any]


class Outbox:
    """The turns of one profile that Mirabase has not confirmed yet, in a SQLite file only its owner can read.

    A turn is written here before it is sent and removed once it is stored, so closing Hermes or losing the connection
    does not lose it. Several processes may use one file (a gateway and a CLI of the same profile)."""

    def __init__(self, path: Path) -> None:
        self._path = path
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        # Created here, not by SQLite, which would use the umask.
        os.close(os.open(path, os.O_CREAT | os.O_RDWR, 0o600))
        with self._write() as db:
            db.executescript(_SCHEMA)
            db.execute("BEGIN IMMEDIATE")
            # A file from before tries were counted.
            if "tries" not in {column[1] for column in db.execute("PRAGMA table_info(turns)")}:
                db.execute("ALTER TABLE turns ADD COLUMN tries INTEGER NOT NULL DEFAULT 0")

    @contextmanager
    def _write(self) -> Iterator[sqlite3.Connection]:
        with closing(sqlite3.connect(self._path, timeout=5.0, isolation_level="IMMEDIATE")) as db, db:
            yield db

    def add(self, space: str, batch: dict[str, Any]) -> None:
        with self._write() as db:
            db.execute(
                "INSERT INTO turns (key, space, batch, created_at) VALUES (?, ?, ?, ?)",
                (f"hermes-{uuid.uuid4().hex}", space, json.dumps(batch), time.time()),
            )
            self._drop(
                db,
                "created_at < ? OR id <= (SELECT id FROM turns ORDER BY id DESC LIMIT 1 OFFSET ?)",
                (time.time() - MAX_AGE_SECONDS, MAX_TURNS),
            )

    def take(self, space: str) -> Turn | None:
        """The next turn for ``space``, hidden from other processes for a while; ``None`` when there is none or another
        process is sending it. Turns are sent in order, except that one the service keeps failing on lets the later ones
        go first."""
        now = time.time()
        with self._write() as db:
            self._drop(db, "created_at < ?", (now - MAX_AGE_SECONDS,))
            row = db.execute(
                "SELECT id, key, batch, leased_until FROM turns WHERE space = ? ORDER BY tries / ?, id LIMIT 1",
                (space, TRIES_BEFORE_LATER_TURNS),
            ).fetchone()
            if row is None or row[3] > now:
                return None
            db.execute("UPDATE turns SET leased_until = ? WHERE id = ?", (now + LEASE_SECONDS, row[0]))
        return Turn(id=row[0], key=row[1], batch=json.loads(row[2]))

    def pending(self, space: str) -> bool:
        with closing(sqlite3.connect(self._path, timeout=5.0)) as db:
            return db.execute("SELECT 1 FROM turns WHERE space = ? LIMIT 1", (space,)).fetchone() is not None

    def stored(self, turn: Turn) -> None:
        with self._write() as db:
            db.execute("DELETE FROM turns WHERE id = ?", (turn.id,))

    def put_back(self, turn: Turn, *, failed: bool = False) -> None:
        """``failed``: the service failed on this turn, rather than being out of reach or refusing the key."""
        with self._write() as db:
            db.execute("UPDATE turns SET leased_until = 0, tries = tries + ? WHERE id = ?", (failed, turn.id))

    def refused(self, turn: Turn, reason: str) -> None:
        with self._write() as db:
            self._drop(db, "id = ?", (turn.id,))
            db.execute("INSERT OR REPLACE INTO refused VALUES (1, ?)", (reason,))

    def keep_only(self, space: str) -> None:
        """Remove the turns for other Spaces, which are not this profile's to send or to report as dropped."""
        with self._write() as db:
            db.execute("DELETE FROM turns WHERE space != ?", (space,))

    def dropped(self) -> tuple[int, str | None]:
        """How many turns were dropped since ``forget_dropped``, and why the service refused the last of them."""
        with closing(sqlite3.connect(self._path, timeout=5.0)) as db:
            return db.execute("SELECT turns, (SELECT reason FROM refused) FROM dropped").fetchone()

    def forget_dropped(self, turns: int) -> None:
        """The user was told about ``turns`` dropped turns."""
        with self._write() as db:
            db.execute("UPDATE dropped SET turns = MAX(0, turns - ?)", (turns,))
            db.execute("DELETE FROM refused")

    @staticmethod
    def _drop(db: sqlite3.Connection, where: str, values: tuple[float | int, ...]) -> None:
        gone = db.execute(f"DELETE FROM turns WHERE {where}", values).rowcount
        if gone > 0:
            db.execute("UPDATE dropped SET turns = turns + ?", (gone,))
