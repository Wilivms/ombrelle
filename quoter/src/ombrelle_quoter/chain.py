"""Soroban RPC helpers, deployment + key loading. Secrets are never logged."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from stellar_sdk import Keypair, Network, SorobanServer, TransactionBuilder, scval
from stellar_sdk import xdr as x
from stellar_sdk.exceptions import PrepareTransactionException

ROOT = Path(__file__).resolve().parents[3]
RPC_URL = os.environ.get("STELLAR_RPC_URL", "https://soroban-testnet.stellar.org")
PASSPHRASE = Network.TESTNET_NETWORK_PASSPHRASE
TX_URL = "https://stellar.expert/explorer/testnet/tx/"


def now() -> float:
    """Single clock for the whole quoter (faketime-friendly)."""
    return time.time()


def log(event: str, **fields: Any) -> None:
    rec = {"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now())), "svc": "quoter", "event": event, **fields}
    print(json.dumps(rec, default=str), file=sys.stdout, flush=True)


def load_deployment() -> dict:
    return json.loads((ROOT / "deployments" / "testnet.json").read_text())


def secret_keypair(env_var: str, identity: str) -> Keypair:
    """Keypair from an env var, else from the stellar CLI keystore (value never printed)."""
    s = os.environ.get(env_var)
    if not s:
        s = subprocess.run(["stellar", "keys", "secret", identity], capture_output=True, text=True, check=True).stdout.strip()
    return Keypair.from_secret(s)


_server: SorobanServer | None = None


def server() -> SorobanServer:
    global _server
    if _server is None:
        _server = SorobanServer(RPC_URL, client=None)
    return _server


def _tx(source: str, contract: str, fn: str, args: list[x.SCVal]):
    acct = server().load_account(source)
    return (
        TransactionBuilder(acct, network_passphrase=PASSPHRASE, base_fee=100_000)
        .append_invoke_contract_function_op(contract_id=contract, function_name=fn, parameters=args)
        .set_timeout(60)
        .build()
    )


class SimulationFailed(RuntimeError):
    pass


TRANSIENT = ("retry later", "queue full", "timed out", "timeout", "502", "503", "504", "connection", "temporarily")


def is_transient(e: Exception) -> bool:
    m = str(e).lower()
    return not isinstance(e, SimulationFailed) or any(t in m for t in TRANSIENT)


def retry(fn, attempts: int = 4, base: float = 1.5):
    """Retry RPC calls on transient errors with exponential backoff."""
    for i in range(attempts):
        try:
            return fn()
        except Exception as e:  # noqa: BLE001
            if i == attempts - 1 or not is_transient(e):
                raise
            time.sleep(base * (2**i))


def simulate(contract: str, fn: str, args: list[x.SCVal], source: str) -> x.SCVal:
    def once() -> x.SCVal:
        sim = server().simulate_transaction(_tx(source, contract, fn, args))
        if sim.error:
            raise SimulationFailed(f"{fn}: {sim.error[:300]}")
        return x.SCVal.from_xdr(sim.results[0].xdr)

    return retry(once)


def read(contract: str, fn: str, args: list[x.SCVal], source: str) -> Any:
    return scval.to_native(simulate(contract, fn, args, source))


def invoke(contract: str, fn: str, args: list[x.SCVal], kp: Keypair, timeout: int = 60) -> tuple[Any, str]:
    """Simulate, sign, submit and wait. Returns (native result, tx hash)."""
    def prepare():
        try:
            return server().prepare_transaction(_tx(kp.public_key, contract, fn, args))
        except PrepareTransactionException as e:
            raise SimulationFailed(f"{fn}: {str(e.simulate_transaction_response.error)[:300]}") from e

    tx = retry(prepare)
    tx.sign(kp)
    sent = server().send_transaction(tx)
    if sent.status.value == "ERROR":
        raise RuntimeError(f"{fn}: send failed {sent.error_result_xdr}")
    deadline = now() + timeout
    while now() < deadline:
        r = server().get_transaction(sent.hash)
        if r.status.value == "SUCCESS":
            meta = x.TransactionMeta.from_xdr(r.result_meta_xdr)
            rv = None
            for v in ("v4", "v3"):
                m = getattr(meta, v, None)
                if m is not None and m.soroban_meta is not None and m.soroban_meta.return_value is not None:
                    rv = scval.to_native(m.soroban_meta.return_value)
            return rv, sent.hash
        if r.status.value == "FAILED":
            raise RuntimeError(f"{fn}: tx failed {sent.hash}")
        time.sleep(1.5)
    raise TimeoutError(f"{fn}: tx {sent.hash} not confirmed in {timeout}s")


def u32(v: int) -> x.SCVal:
    return scval.to_uint32(v)


def enum_tuple(tag: str, *vals: x.SCVal) -> x.SCVal:
    return scval.to_vec([scval.to_symbol(tag), *vals])
