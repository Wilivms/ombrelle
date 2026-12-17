"""Cross-language check: digests computed by shared/src/quote.ts (TypeScript)."""
from stellar_sdk import Keypair

from ombrelle_quoter.quote import Quote, digest, sign

P = "Test SDF Network ; September 2015"
M = "CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P"
B = dict(maker="GBXDBMMABVGUF6BGCDHT4XY2N4XMUURTS3DRXAWNAS4S7LFS2GIB7XGA", size=10_000_000_000, premium=20_000_000,
         valid_until=1797500000, nonce=123456789012, underlying=0, expiry=1797580800)


def test_digest_matches_typescript():
    q1 = Quote(instrument_type="Put", legs=(25,), side=0, taker=None, **B)
    q2 = Quote(instrument_type="CallSpread", legs=(2, 3), side=1, taker="CCACJR3B67DZZAPRMCI6ZHH375QXUREQV2AHFR25PALXJ4RWF5XJHKYD", **B)
    assert digest(M, q1, P).hex() == "a8ff81e5d5098b148be04d6611e05062d1b050a61ad90d7a4577c4c0f5faeb31"
    assert digest(M, q2, P).hex() == "128211cbbce2f64b5a534481de1766410b807ee96b07bce78f0930f3d0b06f77"


def test_signature_and_binding():
    kp = Keypair.random()
    q = Quote(instrument_type="Put", legs=(25,), side=0, taker=None, **B)
    sig = sign(M, q, P, kp)
    kp.verify(digest(M, q, P), sig)  # raises if invalid
    other = Quote(instrument_type="Put", legs=(25,), side=0, taker=None, **{**B, "premium": 1})
    assert digest(M, other, P) != digest(M, q, P)
    assert digest("CBESKFPLBVPYJKEBOMU5WY6HWUY4ZKCEF4Z4T3JG237KCNIHS4K7XSJJ", q, P) != digest(M, q, P)


def test_json_shape_matches_typescript_quote_from_json():
    j = Quote(instrument_type="Put", legs=(25,), side=0, taker=None, **B).to_json()
    assert set(j) == {"maker", "instrument", "side", "size", "premium", "validUntil", "nonce", "taker", "underlying", "expiry"}
    assert j["instrument"] == {"type": "Put", "legs": [25]} and j["size"] == "10000000000"
