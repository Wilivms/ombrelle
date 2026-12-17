"""Ombrelle RFQ quote encoding and signing (mirror of shared/src/quote.ts and
contracts/market `Quote`):

    digest = sha256("ombrelle.quote.v1" || sha256(passphrase) || XDR(market) || XDR(quote))

The quote is a Soroban struct, i.e. an ScMap with symbol keys sorted.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, asdict

from stellar_sdk import Address, Keypair, scval
from stellar_sdk import xdr as x

QUOTE_DOMAIN = b"ombrelle.quote.v1"
INSTRUMENTS = ("Put", "CoveredCall", "CallSpread", "PutSpread")


@dataclass(frozen=True)
class Quote:
    maker: str
    instrument_type: str
    legs: tuple[int, ...]
    side: int  # 0 taker buys, 1 taker sells
    size: int  # 7 dp underlying
    premium: int  # 7 dp USDC, total
    valid_until: int
    nonce: int
    taker: str | None
    underlying: int  # 0 XLM, 1 BTC
    expiry: int

    def to_json(self) -> dict:
        """Same shape as quoteToJson in shared/src/quote.ts."""
        return {
            "maker": self.maker,
            "instrument": {"type": self.instrument_type, "legs": list(self.legs)},
            "side": self.side,
            "size": str(self.size),
            "premium": str(self.premium),
            "validUntil": self.valid_until,
            "nonce": str(self.nonce),
            "taker": self.taker,
            "underlying": self.underlying,
            "expiry": self.expiry,
        }


def _struct(fields: dict[str, x.SCVal]) -> x.SCVal:
    return x.SCVal(x.SCValType.SCV_MAP, map=x.SCMap([x.SCMapEntry(scval.to_symbol(k), fields[k]) for k in sorted(fields)]))


def to_scval(q: Quote) -> x.SCVal:
    if q.instrument_type not in INSTRUMENTS:
        raise ValueError(f"unknown instrument {q.instrument_type}")
    return _struct({
        "maker": Address(q.maker).to_xdr_sc_val(),
        "instrument": scval.to_vec([scval.to_symbol(q.instrument_type), *[scval.to_uint32(l) for l in q.legs]]),
        "side": scval.to_uint32(q.side),
        "size": scval.to_int128(q.size),
        "premium": scval.to_int128(q.premium),
        "valid_until": scval.to_uint64(q.valid_until),
        "nonce": scval.to_uint64(q.nonce),
        "taker": Address(q.taker).to_xdr_sc_val() if q.taker else scval.to_void(),
        "underlying": scval.to_uint32(q.underlying),
        "expiry": scval.to_uint64(q.expiry),
    })


def digest(market: str, q: Quote, passphrase: str) -> bytes:
    return hashlib.sha256(
        QUOTE_DOMAIN
        + hashlib.sha256(passphrase.encode()).digest()
        + Address(market).to_xdr_sc_val().to_xdr_bytes()
        + to_scval(q).to_xdr_bytes()
    ).digest()


def sign(market: str, q: Quote, passphrase: str, signer: Keypair) -> bytes:
    return signer.sign(digest(market, q, passphrase))


__all__ = ["Quote", "to_scval", "digest", "sign", "asdict"]
