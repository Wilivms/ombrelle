"""JsonState: file backend round trip (the Postgres backend shares the kv table with TS and is covered by
scripts/test/pg-integration.test.ts against a real server)."""

from pathlib import Path

from ombrelle_quoter.kvstore import JsonState, _pg_url


def test_file_round_trip(tmp_path: Path) -> None:
    st = JsonState("noether", "positions", tmp_path / "x" / "ids.json")
    assert st.kind == "file"
    assert st.get([]) == []
    st.set([1, 2, 3])
    assert JsonState("noether", "positions", tmp_path / "x" / "ids.json").get([]) == [1, 2, 3]


def test_pg_url_drops_node_only_option() -> None:
    assert _pg_url("postgres://u:p@h:1/db?sslmode=require&uselibpqcompat=true") == "postgres://u:p@h:1/db?sslmode=require"
    assert _pg_url("postgres://u:p@h:1/db?uselibpqcompat=true&sslmode=require") == "postgres://u:p@h:1/db?sslmode=require"
    assert _pg_url("postgres://u:p@h:1/db?sslmode=require") == "postgres://u:p@h:1/db?sslmode=require"
