"""Small persistent JSON state for the maker processes.

Locally a JSON file under quoter/data/; on Aiven (DATABASE_URL set) a row in
the shared Postgres ``kv`` table, the same table the TypeScript services use
(shared/src/db.ts). Each maker uses its own namespace, so makers never share
state.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

_KV_DDL = (
    "CREATE TABLE IF NOT EXISTS kv (ns TEXT NOT NULL, k TEXT NOT NULL, v JSONB NOT NULL, "
    "updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (ns, k))"
)


def _pg_url(url: str) -> str:
    # node-postgres needs uselibpqcompat=true (shared/src/db.ts); libpq rejects the unknown option
    return url.replace("&uselibpqcompat=true", "").replace("?uselibpqcompat=true&", "?").replace("?uselibpqcompat=true", "")


class JsonState:
    """get/set of one JSON value: Postgres kv(ns, key) when a URL is given, else a file."""

    def __init__(self, ns: str, key: str, file: Path, url: str | None = None) -> None:
        self.ns, self.key, self.file = ns, key, file
        self.url = _pg_url(url) if url else None
        if self.url:
            import psycopg

            with psycopg.connect(self.url, connect_timeout=15) as c:
                c.execute(_KV_DDL)

    @property
    def kind(self) -> str:
        return "postgres" if self.url else "file"

    def get(self, default: Any) -> Any:
        if self.url:
            import psycopg

            with psycopg.connect(self.url, connect_timeout=15) as c:
                row = c.execute("SELECT v FROM kv WHERE ns = %s AND k = %s", (self.ns, self.key)).fetchone()
            return default if row is None else row[0]
        return json.loads(self.file.read_text()) if self.file.exists() else default

    def set(self, value: Any) -> None:
        if self.url:
            import psycopg

            with psycopg.connect(self.url, connect_timeout=15) as c:
                c.execute(
                    "INSERT INTO kv (ns, k, v, updated_at) VALUES (%s, %s, %s::jsonb, now()) "
                    "ON CONFLICT (ns, k) DO UPDATE SET v = excluded.v, updated_at = now()",
                    (self.ns, self.key, json.dumps(value)),
                )
            return
        self.file.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.file.with_suffix(self.file.suffix + ".tmp")
        tmp.write_text(json.dumps(value))
        tmp.replace(self.file)


def state_for(ns: str, key: str, file: Path) -> JsonState:
    return JsonState(ns, key, file, os.environ.get("DATABASE_URL") or None)
