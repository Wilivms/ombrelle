#![cfg(test)]
extern crate std;

use super::*;
use crate::aggregate::{aggregate, median, normalize, normalize_pyth, within};
use crate::external::{ChainlinkRound, RedStonePriceData, ReflectorPriceData};
use proptest::prelude::*;
use soroban_sdk::events::Event as _;
use soroban_sdk::testutils::storage::Persistent as _;
use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _};
use soroban_sdk::{contract, contractimpl, map, vec, Bytes, Env, Map, Symbol, I256, U256};

// ---------------------------------------------------------------- mocks ---
// Same function names / XDR shapes as the testnet contracts.

#[contract]
pub struct MockReflector;
#[contractimpl]
impl MockReflector {
    pub fn set(env: Env, sym: Symbol, ts: u64, price: i128) {
        let mut m: Map<(Symbol, u64), i128> =
            env.storage().instance().get(&0u32).unwrap_or(map![&env]);
        m.set((sym.clone(), ts), price);
        env.storage().instance().set(&0u32, &m);
        env.storage().instance().set(&sym, &ts);
    }
    pub fn lastprice(env: Env, asset: ReflectorAsset) -> Option<ReflectorPriceData> {
        let ReflectorAsset::Other(sym) = asset else {
            return None;
        };
        let ts: u64 = env.storage().instance().get(&sym)?;
        Self::price(env, ReflectorAsset::Other(sym), ts)
    }
    pub fn price(env: Env, asset: ReflectorAsset, timestamp: u64) -> Option<ReflectorPriceData> {
        let ReflectorAsset::Other(sym) = asset else {
            return None;
        };
        let m: Map<(Symbol, u64), i128> = env.storage().instance().get(&0u32)?;
        m.get((sym, timestamp))
            .map(|price| ReflectorPriceData { price, timestamp })
    }
}

#[contract]
pub struct MockChainlink;
#[contractimpl]
impl MockChainlink {
    pub fn set(env: Env, id: BytesN<32>, answer_18: i128, ts: u64) {
        let mut rounds: Vec<(i128, u64)> = env.storage().instance().get(&id).unwrap_or(vec![&env]);
        rounds.push_back((answer_18, ts));
        env.storage().instance().set(&id, &rounds);
    }
    pub fn latest_round(env: Env, data_id: BytesN<32>, decimals: u32) -> ChainlinkRound {
        let rounds: Vec<(i128, u64)> = env.storage().instance().get(&data_id).expect("no data");
        Self::get_round(env, data_id, rounds.len() as u64, decimals)
    }
    pub fn get_round(
        env: Env,
        data_id: BytesN<32>,
        round_id: u64,
        decimals: u32,
    ) -> ChainlinkRound {
        assert_eq!(decimals, 18);
        let rounds: Vec<(i128, u64)> = env.storage().instance().get(&data_id).expect("no data");
        let (a, ts) = rounds.get(round_id as u32 - 1).expect("no round");
        ChainlinkRound {
            answer: I256::from_i128(&env, a),
            round_id,
            timestamp: ts,
        }
    }
}

#[contract]
pub struct MockRedStone;
#[contractimpl]
impl MockRedStone {
    pub fn set(env: Env, feed: String, price_8: u128, ts_ms: u64) {
        env.storage().instance().set(&feed, &(price_8, ts_ms));
    }
    pub fn read_price_data_for_feed(env: Env, feed_id: String) -> RedStonePriceData {
        let (p, ts): (u128, u64) = env.storage().instance().get(&feed_id).expect("no data");
        RedStonePriceData {
            package_timestamp: ts,
            price: U256::from_u128(&env, p),
            write_timestamp: ts + 9000,
        }
    }
}

/// Stand-in for the Pyth verifier: "verifies" by checking a 1-byte prefix and
/// returns the remaining bytes as the payload.
#[contract]
pub struct MockPyth;
#[contractimpl]
impl MockPyth {
    pub fn verify_update(_env: Env, data: Bytes) -> Bytes {
        assert_eq!(data.get(0), Some(0xAA), "bad signature");
        data.slice(1..)
    }
}

// --------------------------------------------------------------- fixture ---

/// 2026-12-17 08:00:00 UTC, a grid expiry.
const T: u64 = 1_797_494_400;
const XLM_14: i128 = 11_300_000_000_000; // 0.113 USD at 1e14

struct F {
    env: Env,
    guard: OracleGuardClient<'static>,
    refl: MockReflectorClient<'static>,
    cl: MockChainlinkClient<'static>,
    rs: MockRedStoneClient<'static>,
    admin: Address,
}

fn cl_id(env: &Env) -> BytesN<32> {
    BytesN::from_array(env, &[1u8; 32])
}

fn default_config(
    env: &Env,
    refl: &Address,
    cl: &Address,
    rs: &Address,
    pyth: Option<Address>,
) -> Config {
    let _ = env;
    Config {
        reflector: refl.clone(),
        chainlink: cl.clone(),
        redstone: rs.clone(),
        pyth,
        window_secs: 1800,
        extend_secs: 7200,
        degraded_after_secs: 86_400,
        max_dev_bps: 150,
        pyth_tolerance_secs: 60,
        finalize_delay_secs: 120,
        spot_max_age_secs: 900,
        min_twap_buckets: 4,
    }
}

fn setup() -> F {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T - 3600);
    let refl = env.register(MockReflector, ());
    let cl = env.register(MockChainlink, ());
    let rs = env.register(MockRedStone, ());
    let pyth = env.register(MockPyth, ());
    let admin = Address::generate(&env);
    let cfg = default_config(&env, &refl, &cl, &rs, Some(pyth));
    let guard = env.register(OracleGuard, (admin.clone(), cfg));
    let guard = OracleGuardClient::new(&env, &guard);
    guard.set_asset(
        &Underlying::Xlm,
        &AssetConfig {
            reflector_symbol: Symbol::new(&env, "XLM"),
            chainlink_feed: cl_id(&env),
            redstone_feed: String::from_str(&env, "XLM"),
            pyth_feed: 23,
            max_age_secs: 8 * 3600,
        },
    );
    let env2 = env.clone();
    F {
        guard: OracleGuardClient::new(&env2, &guard.address),
        refl: MockReflectorClient::new(&env2, &refl),
        cl: MockChainlinkClient::new(&env2, &cl),
        rs: MockRedStoneClient::new(&env2, &rs),
        admin,
        env,
    }
}

impl F {
    fn at(&self, ts: u64) {
        self.env.ledger().set_timestamp(ts);
    }
    /// Fill Reflector buckets in [from, to] with `price_14`.
    fn reflector(&self, from: u64, to: u64, price_14: i128) {
        let mut t = from / 300 * 300;
        while t <= to {
            self.refl.set(&Symbol::new(&self.env, "XLM"), &t, &price_14);
            t += 300;
        }
    }
    fn chainlink(&self, price_14: i128, ts: u64) {
        self.cl.set(&cl_id(&self.env), &(price_14 * 10_000), &ts);
    }
    fn redstone(&self, price_14: i128, ts: u64) {
        self.rs.set(
            &String::from_str(&self.env, "XLM"),
            &((price_14 / 1_000_000) as u128),
            &(ts * 1000),
        );
    }
    /// All three sources agree at `price_14`, push feeds updated at `push_ts`.
    fn all_agree(&self, price_14: i128, push_ts: u64) {
        self.reflector(T - 3600, T, price_14);
        self.chainlink(price_14, push_ts);
        self.redstone(price_14, push_ts);
    }
    fn record(&self, ts: u64) -> u32 {
        self.at(ts);
        self.guard.record_fixing(&Underlying::Xlm, &T)
    }
}

fn pct(p: i128, bps: i128) -> i128 {
    p + p * bps / 10_000
}

// ------------------------------------------------------------ pure math ---

#[test]
fn normalize_each_source_to_1e14() {
    // Reflector 14 dp: unchanged. Chainlink 18 dp: /1e4. RedStone 8 dp: *1e6.
    assert_eq!(normalize(11_313_684_921_346, 14), Some(11_313_684_921_346));
    assert_eq!(
        normalize(112_985_892_304_462_800, 18),
        Some(11_298_589_230_446)
    );
    assert_eq!(normalize(11_295_351, 8), Some(11_295_351_000_000));
    // Pyth exponent -8
    assert_eq!(
        normalize_pyth(4_398_608_217_014, -8),
        Some(4_398_608_217_014_000_000)
    );
    assert_eq!(normalize(i128::MAX, 8), None);
}

#[test]
fn parse_real_pyth_payload_from_testnet() {
    // Payload returned by the testnet verifier CAYFT5…MRU52 for a BTC/USD
    // update at 1797457313 s (2026-12-16), feed id 1, exponent -8.
    let env = Env::default();
    let hex = "75d3c79340eaa324c76206000301010000000200b6f37a210004000004f8ff";
    let bytes: std::vec::Vec<u8> = (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect();
    let payload = Bytes::from_slice(&env, &bytes);
    let p = pyth::parse_feed(&payload, 1).unwrap();
    assert_eq!(p.timestamp_us, 1_797_457_313_000_000);
    assert_eq!(p.price, 4_398_608_217_014);
    assert_eq!(p.exponent, -8);
    assert_eq!(
        pyth::parse_feed(&payload, 23),
        Err(pyth::ParseError::FeedMissing)
    );
    assert_eq!(
        pyth::parse_feed(&payload.slice(0..20), 1),
        Err(pyth::ParseError::Truncated)
    );
    let mut bad = payload.clone();
    bad.set(0, 0);
    assert_eq!(pyth::parse_feed(&bad, 1), Err(pyth::ParseError::BadMagic));
}

fn sv(env: &Env, prices: &[i128]) -> Vec<SourceValue> {
    let srcs = [
        Source::ReflectorCex,
        Source::Chainlink,
        Source::RedStone,
        Source::PythPro,
    ];
    let mut v = Vec::new(env);
    for (i, p) in prices.iter().enumerate() {
        v.push_back(SourceValue {
            source: srcs[i % 4],
            price: *p,
            ts: 0,
        });
    }
    v
}

#[test]
fn median_and_deviation() {
    let env = Env::default();
    assert_eq!(median(&sv(&env, &[3, 1, 2])), 2);
    assert_eq!(median(&sv(&env, &[4, 1, 3, 2])), 2); // (2+3)/2 floored
    assert!(within(10_150, 10_000, 150));
    assert!(!within(10_151, 10_000, 150));
    // two agreeing
    assert!(aggregate(&env, &sv(&env, &[10_000, 10_100]), 150).is_some());
    // two disagreeing: no outlier rule with only 2 sources
    assert!(aggregate(&env, &sv(&env, &[10_000, 11_000]), 150).is_none());
    // three with one outlier
    let a = aggregate(&env, &sv(&env, &[10_000, 10_050, 12_000]), 150).unwrap();
    assert!(a.outlier_dropped);
    assert_eq!(a.used.len(), 2);
    assert_eq!(a.rejected.get(0).unwrap().price, 12_000);
    // three all different: no agreement even after dropping one
    assert!(aggregate(&env, &sv(&env, &[10_000, 11_000, 12_000]), 150).is_none());
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]
    /// The settlement price is always within [min, max] of the values used,
    /// and every used value is within max_dev of it.
    #[test]
    fn aggregate_invariants(prices in prop::collection::vec(1i128..1_000_000_000_000_000_000i128, 2..5), dev in 1u32..1000) {
        let env = Env::default();
        let v = sv(&env, &prices);
        if let Some(a) = aggregate(&env, &v, dev) {
            let used: std::vec::Vec<i128> = a.used.iter().map(|x| x.price).collect();
            let (lo, hi) = (*used.iter().min().unwrap(), *used.iter().max().unwrap());
            prop_assert!(a.price >= lo && a.price <= hi);
            for p in used { prop_assert!(within(p, a.price, dev)); }
            prop_assert!(a.used.len() >= 2);
            prop_assert_eq!(a.used.len() + a.rejected.len(), v.len());
        }
    }

    #[test]
    fn median_is_order_independent(mut prices in prop::collection::vec(1i128..1_000_000_000_000i128, 1..6)) {
        let env = Env::default();
        let m1 = median(&sv(&env, &prices));
        prices.reverse();
        prop_assert_eq!(m1, median(&sv(&env, &prices)));
    }
}

// --------------------------------------------------------- contract paths ---

#[test]
fn record_fixing_window_is_enforced() {
    let f = setup();
    f.all_agree(XLM_14, T - 600);
    f.at(T - 1801);
    assert_eq!(
        f.guard.try_record_fixing(&Underlying::Xlm, &T),
        Err(Ok(Error::OutsideFixingWindow))
    );
    f.at(T + 86_401);
    assert_eq!(
        f.guard.try_record_fixing(&Underlying::Xlm, &T),
        Err(Ok(Error::OutsideFixingWindow))
    );
    // inside: stores Chainlink + RedStone, Reflector only after T
    assert_eq!(f.record(T - 500), 2);
    assert_eq!(
        f.record(T - 400),
        0,
        "same source timestamps are deduplicated"
    );
    let d = f.guard.fixing(&Underlying::Xlm, &T);
    assert_eq!(d.chainlink.len(), 1);
    assert!(d.twap().is_none());
    assert_eq!(f.record(T + 1), 1, "Reflector TWAP captured after T");
    assert_eq!(f.guard.fixing(&Underlying::Xlm, &T).reflector_buckets, 7);
}

#[test]
fn unknown_asset_rejected() {
    let f = setup();
    f.at(T);
    assert_eq!(
        f.guard.try_record_fixing(&Underlying::Btc, &T),
        Err(Ok(Error::AssetNotConfigured))
    );
}

#[test]
fn finalize_timing() {
    let f = setup();
    f.all_agree(XLM_14, T - 600);
    f.at(T - 1);
    assert_eq!(
        f.guard.try_finalize(&Underlying::Xlm, &T),
        Err(Ok(Error::NotExpired))
    );
    f.at(T + 119);
    assert_eq!(
        f.guard.try_finalize(&Underlying::Xlm, &T),
        Err(Ok(Error::TooEarly))
    );
}

#[test]
fn median_of_three_agreeing_sources() {
    let f = setup();
    f.reflector(T - 3600, T, XLM_14);
    f.chainlink(pct(XLM_14, 50), T - 1200);
    f.redstone(pct(XLM_14, -50), T - 300);
    f.record(T - 1500);
    f.record(T + 30);
    f.at(T + 200);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.rule, SettlementRule::Median);
    assert_eq!(s.price, XLM_14);
    assert_eq!(s.used.len(), 3);
    assert_eq!(s.settled_at, T + 200);
    // stored, idempotent, and recording is closed
    assert_eq!(f.guard.settlement(&Underlying::Xlm, &T), Some(s.clone()));
    f.at(T + 5000);
    assert_eq!(f.guard.finalize(&Underlying::Xlm, &T), s);
    assert_eq!(
        f.guard.try_record_fixing(&Underlying::Xlm, &T),
        Err(Ok(Error::AlreadyFinalized))
    );
}

#[test]
fn finalize_emits_settled_event() {
    let f = setup();
    f.all_agree(XLM_14, T - 600);
    f.record(T - 500);
    f.at(T + 200);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    let expected = Finalized {
        underlying: Underlying::Xlm,
        expiry: T,
        price: s.price,
        rule: s.rule,
        used: s.used.clone(),
        rejected: s.rejected.clone(),
    };
    let events = f.env.events().all();
    let last = events.events().last().unwrap().clone();
    assert_eq!(last, expected.to_xdr(&f.env, &f.guard.address));
}

#[test]
fn stale_push_source_is_excluded() {
    let f = setup();
    f.reflector(T - 3600, T, XLM_14);
    // Chainlink 9 h old at T: beyond max_age 8 h -> excluded
    f.chainlink(pct(XLM_14, 100), T - 9 * 3600);
    f.redstone(pct(XLM_14, 20), T - 600);
    f.record(T - 500);
    f.at(T + 200);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.rule, SettlementRule::Median);
    assert_eq!(s.used.len(), 2);
    assert!(s.used.iter().all(|v| v.source != Source::Chainlink));
}

#[test]
fn push_value_after_t_is_not_used_in_primary_window() {
    let f = setup();
    f.reflector(T - 3600, T, XLM_14);
    f.chainlink(XLM_14, T - 600);
    f.record(T - 500);
    // RedStone updates after T with a very different value: ignored by the primary rule
    f.redstone(pct(XLM_14, 900), T + 60);
    f.record(T + 100);
    f.at(T + 200);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.rule, SettlementRule::Median);
    assert_eq!(s.used.len(), 2);
}

#[test]
fn no_early_settlement_on_push_feeds_without_the_twap() {
    // S1: Reflector has no bucket at T yet; Chainlink and RedStone hold
    // values from 5 h before T that agree with each other. Settling on them
    // at T + 120 would let the first caller pick a stale source set.
    let f = setup();
    f.reflector(T - 3600, T - 1800, XLM_14); // nothing in [T - 30 min, T]
    f.chainlink(pct(XLM_14, -100), T - 5 * 3600);
    f.redstone(pct(XLM_14, -100), T - 5 * 3600);
    f.record(T - 1000);
    f.at(T + 120);
    assert_eq!(
        f.guard.try_finalize(&Underlying::Xlm, &T),
        Err(Ok(Error::FixingUnavailable))
    );
    f.at(T + 3600);
    assert_eq!(
        f.guard.try_finalize(&Underlying::Xlm, &T),
        Err(Ok(Error::FixingUnavailable))
    );
    // once the TWAP is there, the median uses it
    f.reflector(T - 1800, T, XLM_14);
    f.at(T + 3700);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.rule, SettlementRule::Median);
    assert!(s.used.iter().any(|v| v.source == Source::ReflectorCex));
}

#[test]
fn push_feeds_alone_settle_after_the_extended_window() {
    // Reflector down around T: the push-feed median is accepted from T + extend (2 h).
    let f = setup();
    f.chainlink(XLM_14, T - 600);
    f.redstone(pct(XLM_14, 20), T - 300);
    f.record(T - 200);
    f.at(T + 7199);
    assert_eq!(
        f.guard.try_finalize(&Underlying::Xlm, &T),
        Err(Ok(Error::FixingUnavailable))
    );
    f.at(T + 7200);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.rule, SettlementRule::Median);
    assert_eq!(s.used.len(), 2);
}

#[test]
fn updates_after_t_cannot_evict_the_pre_t_value() {
    // S2: the per-source list is bounded (24). Only the first value after T is
    // kept, so a burst of later updates leaves the value at or before T.
    let f = setup();
    f.reflector(T - 3600, T, XLM_14);
    f.chainlink(XLM_14, T - 600);
    f.redstone(XLM_14, T - 600);
    f.record(T - 500);
    for k in 1..40u64 {
        f.redstone(pct(XLM_14, 900), T + k * 10);
        f.record(T + k * 10 + 1);
    }
    let rs = f.guard.fixing(&Underlying::Xlm, &T).redstone;
    assert_eq!(rs.len(), 2, "pre-T value + first post-T value");
    assert_eq!(rs.get(0).unwrap().ts, T - 600);
    assert_eq!(rs.get(1).unwrap().ts, T + 10);
    f.at(T + 600);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.rule, SettlementRule::Median);
    assert_eq!(s.price, XLM_14);
}

#[test]
fn outlier_source_is_dropped() {
    let f = setup();
    f.reflector(T - 3600, T, XLM_14);
    f.chainlink(pct(XLM_14, 30), T - 600);
    f.redstone(pct(XLM_14, 800), T - 600); // +8 %
    f.record(T - 500);
    f.at(T + 200);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.rule, SettlementRule::OutlierDropped);
    assert_eq!(s.rejected.get(0).unwrap().source, Source::RedStone);
    assert!(within(s.price, XLM_14, 30));
}

#[test]
fn fallback_order_delayed_then_extended_then_degraded() {
    let f = setup();
    // Only Reflector + Chainlink, disagreeing by 5 %; RedStone silent.
    f.reflector(T - 3600, T, XLM_14);
    f.chainlink(pct(XLM_14, 500), T - 600);
    f.record(T - 500);
    f.at(T + 200);
    // 1. no agreement and nothing after T yet -> delayed
    assert_eq!(
        f.guard.try_finalize(&Underlying::Xlm, &T),
        Err(Ok(Error::FixingUnavailable))
    );
    assert_eq!(f.guard.settlement(&Underlying::Xlm, &T), None);
    // 2. RedStone publishes 40 min after T, agreeing with Reflector -> but primary still fails;
    //    extended window adds RedStone; median of 3 then drops the Chainlink outlier.
    f.redstone(pct(XLM_14, 10), T + 2400);
    f.record(T + 2500);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.rule, SettlementRule::ExtendedWindow);
    assert!(s.used.iter().any(|v| v.source == Source::RedStone));
    assert!(s.rejected.iter().any(|v| v.source == Source::Chainlink));
}

#[test]
fn extended_window_respects_its_limit() {
    let f = setup();
    f.reflector(T - 3600, T, XLM_14);
    f.chainlink(pct(XLM_14, 500), T - 600);
    f.record(T - 500);
    f.redstone(XLM_14, T + 7201); // beyond extend (2 h)
    f.record(T + 7300);
    assert_eq!(
        f.guard.try_finalize(&Underlying::Xlm, &T),
        Err(Ok(Error::FixingUnavailable))
    );
}

#[test]
fn degraded_after_24h_uses_reflector_cex_only() {
    let f = setup();
    f.reflector(T - 3600, T, XLM_14);
    f.chainlink(pct(XLM_14, 500), T - 600);
    f.record(T - 500);
    f.record(T + 60); // captures the TWAP while Reflector history is available
    f.at(T + 86_399);
    assert_eq!(
        f.guard.try_finalize(&Underlying::Xlm, &T),
        Err(Ok(Error::FixingUnavailable))
    );
    f.at(T + 86_400);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.rule, SettlementRule::Degraded);
    assert_eq!(s.price, XLM_14);
    assert_eq!(s.used.len(), 1);
    assert_eq!(s.used.get(0).unwrap().source, Source::ReflectorCex);
    assert_eq!(s.rejected.get(0).unwrap().source, Source::Chainlink);
}

#[test]
fn no_degraded_settlement_without_reflector_twap() {
    let f = setup();
    f.chainlink(XLM_14, T - 600);
    f.record(T - 500);
    f.at(T + 90_000);
    assert_eq!(
        f.guard.try_finalize(&Underlying::Xlm, &T),
        Err(Ok(Error::FixingUnavailable))
    );
}

#[test]
fn twap_averages_buckets_and_waits_for_missing_ones() {
    let f = setup();
    // buckets T-1800..T: prices 100..106 (x1e12); two buckets missing at first
    for (i, t) in (0..7).map(|i| (i, T - 1800 + i * 300)) {
        if i != 5 && i != 6 {
            f.refl.set(
                &Symbol::new(&f.env, "XLM"),
                &t,
                &((100 + i as i128) * 1_000_000_000_000),
            );
        }
    }
    f.chainlink(102 * 1_000_000_000_000, T - 600);
    f.record(T + 30);
    assert!(
        f.guard.fixing(&Underlying::Xlm, &T).twap().is_none(),
        "incomplete TWAP not stored early"
    );
    f.record(T + 601);
    let d = f.guard.fixing(&Underlying::Xlm, &T);
    assert_eq!(d.reflector_buckets, 5);
    assert_eq!(d.twap().unwrap().price, 102 * 1_000_000_000_000); // mean of 100..104
}

#[test]
fn twap_below_min_buckets_is_never_stored() {
    let f = setup();
    f.refl.set(&Symbol::new(&f.env, "XLM"), &T, &XLM_14);
    f.record(T + 1000);
    assert!(f.guard.fixing(&Underlying::Xlm, &T).twap().is_none());
}

fn pyth_update(env: &Env, price_8: i64, ts_s: u64, feed: u32) -> Bytes {
    let mut b = Bytes::new(env);
    b.push_back(0xAA); // mock "signature"
    b.extend_from_slice(&2_479_346_549u32.to_le_bytes());
    b.extend_from_slice(&(ts_s * 1_000_000).to_le_bytes());
    b.push_back(3); // channel fixed_rate@200ms
    b.push_back(1);
    b.extend_from_slice(&feed.to_le_bytes());
    b.push_back(2);
    b.push_back(0);
    b.extend_from_slice(&price_8.to_le_bytes());
    b.push_back(4);
    b.extend_from_slice(&(-8i16).to_le_bytes());
    b
}

#[test]
fn pyth_is_preferred_when_corroborated() {
    let f = setup();
    f.all_agree(XLM_14, T - 600);
    f.record(T - 500);
    f.at(T + 10);
    // Pyth 0.1131 (+0.09 % vs others) at exactly T
    f.guard.submit_pyth(
        &Underlying::Xlm,
        &T,
        &pyth_update(&f.env, 11_310_000, T, 23),
    );
    f.at(T + 200);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.rule, SettlementRule::PythPreferred);
    assert_eq!(s.price, 11_310_000_000_000);
    assert_eq!(s.used.get(0).unwrap().source, Source::PythPro);
}

#[test]
fn uncorroborated_pyth_is_rejected() {
    let f = setup();
    f.all_agree(XLM_14, T - 600);
    f.record(T - 500);
    f.at(T + 10);
    f.guard.submit_pyth(
        &Underlying::Xlm,
        &T,
        &pyth_update(&f.env, 13_000_000, T - 5, 23),
    );
    f.at(T + 200);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.rule, SettlementRule::Median);
    assert!(s.rejected.iter().any(|v| v.source == Source::PythPro));
}

#[test]
fn pyth_validation_failures() {
    let f = setup();
    f.at(T + 10);
    // outside [T-60, T]
    let r = f.guard.try_submit_pyth(
        &Underlying::Xlm,
        &T,
        &pyth_update(&f.env, 11_300_000, T - 61, 23),
    );
    assert_eq!(r, Err(Ok(Error::PythOutOfWindow)));
    let r = f.guard.try_submit_pyth(
        &Underlying::Xlm,
        &T,
        &pyth_update(&f.env, 11_300_000, T + 1, 23),
    );
    assert_eq!(r, Err(Ok(Error::PythOutOfWindow)));
    // wrong feed id in payload
    let r = f
        .guard
        .try_submit_pyth(&Underlying::Xlm, &T, &pyth_update(&f.env, 11_300_000, T, 1));
    assert_eq!(r, Err(Ok(Error::PythInvalid)));
    // signature rejected by the verifier
    let mut bad = pyth_update(&f.env, 11_300_000, T, 23);
    bad.set(0, 0);
    assert_eq!(
        f.guard.try_submit_pyth(&Underlying::Xlm, &T, &bad),
        Err(Ok(Error::PythInvalid))
    );
    // disabled for an asset
    let mut a = f.guard.asset(&Underlying::Xlm);
    a.pyth_feed = 0;
    f.guard.set_asset(&Underlying::Xlm, &a);
    let r = f.guard.try_submit_pyth(
        &Underlying::Xlm,
        &T,
        &pyth_update(&f.env, 11_300_000, T, 23),
    );
    assert_eq!(r, Err(Ok(Error::PythNotConfigured)));
}

#[test]
fn spot_requires_fresh_reflector_value() {
    let f = setup();
    f.refl.set(&Symbol::new(&f.env, "XLM"), &(T - 300), &XLM_14);
    f.at(T);
    assert_eq!(f.guard.spot(&Underlying::Xlm), XLM_14);
    f.at(T - 300 + 901);
    assert_eq!(
        f.guard.try_spot(&Underlying::Xlm),
        Err(Ok(Error::StaleSpot))
    );
    assert_eq!(
        f.guard.try_spot(&Underlying::Btc),
        Err(Ok(Error::AssetNotConfigured))
    );
}

#[test]
fn dead_source_does_not_block_recording() {
    // Chainlink mock has no data -> its call fails; RedStone still recorded.
    let f = setup();
    f.redstone(XLM_14, T - 600);
    assert_eq!(f.record(T - 500), 1);
}

#[test]
fn admin_functions_require_admin_auth() {
    let f = setup();
    let cfg = f.guard.config();
    f.guard.set_config(&cfg);
    let auths = f.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, f.admin);
    // invalid parameters rejected
    let mut bad = cfg.clone();
    bad.max_dev_bps = 0;
    assert_eq!(f.guard.try_set_config(&bad), Err(Ok(Error::InvalidConfig)));
}

#[test]
fn admin_auth_is_actually_checked() {
    let f = setup();
    let env = Env::default(); // no mock_all_auths
    let _ = env;
    f.env.set_auths(&[]);
    let cfg = f.guard.config();
    assert!(f.guard.try_set_config(&cfg).is_err());
}

#[test]
fn settlements_survive_with_ttl_extension() {
    let f = setup();
    f.all_agree(XLM_14, T - 600);
    f.record(T - 500);
    f.at(T + 200);
    f.guard.finalize(&Underlying::Xlm, &T);
    f.guard.extend_ttl(&Underlying::Xlm, &vec![&f.env, T]);
    let ttl = f.env.as_contract(&f.guard.address, || {
        f.env
            .storage()
            .persistent()
            .get_ttl(&DataKey::Final(Underlying::Xlm, T))
    });
    assert!(ttl >= PERSISTENT_TTL / 2);
}

// -------------------------------------------------------------- late rule ---

const DAY: u64 = 86_400;
/// When the late rule opens.
const LATE: u64 = T + 2 * DAY;

/// Chainlink rounds every hour in [from, to], each 1 bp above the one before.
fn hourly_rounds(f: &F, from: u64, to: u64) {
    let (mut ts, mut n) = (from, 0);
    while ts <= to {
        f.chainlink(pct(XLM_14, n), ts);
        (ts, n) = (ts + 3600, n + 1);
    }
}

/// Stuck case 1: nobody recorded anything within 24 h.
#[test]
fn late_when_nobody_recorded() {
    let f = setup();
    hourly_rounds(&f, T - 100 * 3600 - 60, T + 60 * 3600); // round 100 is at T - 60
    f.at(LATE - 1);
    assert_eq!(
        f.guard.try_finalize(&Underlying::Xlm, &T),
        Err(Ok(Error::FixingUnavailable)),
        "not before every input is frozen"
    );
    f.at(LATE);
    let preview = f.guard.preview(&Underlying::Xlm, &T);
    assert_eq!(f.guard.late(&Underlying::Xlm, &T), None);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    let events = f.env.events().all().filter_by_contract(&f.guard.address);
    assert_eq!(s, preview);
    assert_eq!(s.price, pct(XLM_14, 100), "the round in force at T");
    assert_eq!(s.used.get(0).unwrap().ts, T - 60);
    assert_eq!(s.rule, SettlementRule::Degraded);
    assert_eq!(f.guard.late(&Underlying::Xlm, &T), Some(T));
    let late = LateSettled {
        underlying: Underlying::Xlm,
        expiry: T,
        price: s.price,
        price_from: T,
    };
    assert_eq!(
        events.events().first(),
        Some(&late.to_xdr(&f.env, &f.guard.address))
    );
}

/// Stuck case 2: no Reflector average, and the two push feeds disagree.
#[test]
fn late_when_push_feeds_disagree_without_reflector() {
    let f = setup();
    let (cl, rs, after) = (XLM_14, pct(XLM_14, 400), pct(XLM_14, 300));
    f.chainlink(cl, T - 600);
    f.redstone(rs, T - 500);
    f.record(T - 400);
    f.chainlink(after, T + 5 * 3600);
    f.at(LATE - 1);
    assert_eq!(
        f.guard.try_finalize(&Underlying::Xlm, &T),
        Err(Ok(Error::FixingUnavailable))
    );
    f.at(LATE);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(
        s.price, after,
        "median of the two and Chainlink's next round"
    );
    assert_eq!(s.used.len(), 3);
    assert_eq!(f.guard.late(&Underlying::Xlm, &T), Some(T));
}

/// Without a next round there is no third value: the mean of the two.
#[test]
fn late_with_two_values_only() {
    let f = setup();
    f.chainlink(XLM_14, T - 600);
    f.redstone(pct(XLM_14, 400), T - 500);
    f.record(T - 400);
    f.chainlink(pct(XLM_14, 900), T + DAY + 1); // after recording closed: ignored
    f.at(LATE);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.price, pct(XLM_14, 200));
}

/// The caller picks the moment, never the price: same answer whenever it is asked, whatever the feeds do since.
#[test]
fn late_price_does_not_depend_on_the_moment() {
    let f = setup();
    hourly_rounds(&f, T - 50 * 3600 - 60, T + 47 * 3600);
    let mut prices = std::vec::Vec::new();
    for h in [0u64, 1, 7, 24, 240, 1000] {
        f.at(LATE + h * 3600);
        f.chainlink(pct(XLM_14, 5000 + h as i128), LATE + h * 3600);
        f.redstone(pct(XLM_14, -3000), LATE + h * 3600);
        f.reflector(LATE, LATE + 600, pct(XLM_14, 3000));
        assert_eq!(
            f.guard.try_record_fixing(&Underlying::Xlm, &T),
            Err(Ok(Error::OutsideFixingWindow))
        );
        prices.push(f.guard.preview(&Underlying::Xlm, &T).price);
    }
    assert!(prices.iter().all(|p| *p == pct(XLM_14, 50)), "{prices:?}");
}

/// A Pyth update can be fetched for T at any time: it stops being accepted when the late rule opens.
#[test]
fn late_closes_pyth() {
    let f = setup();
    f.chainlink(XLM_14, T - 60);
    let update = pyth_update(&f.env, 11_350_000, T - 1, 23);
    f.at(LATE);
    assert_eq!(
        f.guard.try_submit_pyth(&Underlying::Xlm, &T, &update),
        Err(Ok(Error::OutsideFixingWindow))
    );
    f.at(LATE - 1);
    f.guard.submit_pyth(&Underlying::Xlm, &T, &update);
    f.at(LATE);
    // the signed update, corroborated by Chainlink's history
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.price, 11_350_000 * 1_000_000);
    assert_eq!(f.guard.late(&Underlying::Xlm, &T), Some(T));
}

/// The late rule never replaces a settlement the normal procedure can still give.
#[test]
fn late_never_replaces_a_normal_settlement() {
    let f = setup();
    f.all_agree(XLM_14, T - 600);
    f.record(T + 30);
    f.chainlink(pct(XLM_14, 5000), T + 60);
    f.at(LATE + 10 * DAY);
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    assert_eq!(s.rule, SettlementRule::Median);
    assert_eq!(s.price, XLM_14);
    assert_eq!(f.guard.late(&Underlying::Xlm, &T), None);
}

/// Nothing at all about T (Chainlink stopped, nobody recorded): the first later day with a price gives it, and no
/// day is passed over before it is frozen.
#[test]
fn late_takes_the_first_later_day_with_a_price() {
    let f = setup();
    f.chainlink(XLM_14, T - 3 * DAY); // the feed's last round
    let (t1, t2, t3) = (T + DAY, T + 2 * DAY, T + 3 * DAY);
    // day 3 settles normally, before day 2 is frozen
    let p3 = pct(XLM_14, 700);
    f.reflector(t3 - 3600, t3, p3);
    f.redstone(p3, t3 - 60);
    f.at(t3 + 30);
    f.guard.record_fixing(&Underlying::Xlm, &t3);
    f.at(t3 + 120);
    f.guard.finalize(&Underlying::Xlm, &t3);
    for now in [t1 + 2 * DAY, t2 + 2 * DAY - 1, t3 + 2 * DAY - 1] {
        f.at(now);
        assert_eq!(
            f.guard.try_finalize(&Underlying::Xlm, &T),
            Err(Ok(Error::FixingUnavailable))
        );
    }
    f.at(t3 + 2 * DAY);
    for t in [T, t1, t2] {
        let s = f.guard.finalize(&Underlying::Xlm, &t);
        assert_eq!((s.expiry, s.price), (t, p3));
        assert_eq!(s.rule, SettlementRule::Degraded);
        assert_eq!(f.guard.late(&Underlying::Xlm, &t), Some(t3));
    }
    assert_eq!(f.guard.late(&Underlying::Xlm, &t3), None);
}

/// A Chainlink read that fails is retried, never read as "no data": the caller could have caused it.
#[test]
fn late_waits_when_chainlink_cannot_be_read() {
    let f = setup();
    f.redstone(XLM_14, T - 60);
    f.record(T - 30);
    f.at(LATE);
    assert_eq!(
        f.guard.try_finalize(&Underlying::Xlm, &T),
        Err(Ok(Error::FixingUnavailable))
    );
    f.chainlink(XLM_14, T - 90);
    assert_eq!(f.guard.finalize(&Underlying::Xlm, &T).price, XLM_14);
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]
    /// The on-chain search finds the same two rounds as a plain scan, for any history.
    #[test]
    fn chainlink_search_matches_a_scan(gaps in prop::collection::vec(1u64..20_000, 1..120), back in 0u64..400_000) {
        let f = setup();
        let mut ts = T - back;
        let mut all = std::vec::Vec::new();
        for (n, g) in gaps.iter().enumerate() {
            f.chainlink(XLM_14 + n as i128 * 1_000_000, ts);
            all.push(ts);
            ts += g;
        }
        let cfg = f.guard.config();
        let a = f.guard.asset(&Underlying::Xlm);
        let (at, after) = f.env.as_contract(&f.guard.address, || chainlink_around(&f.env, &cfg, &a, T)).unwrap();
        prop_assert_eq!(at.map(|v| v.ts), all.iter().rev().find(|t| **t <= T).copied());
        prop_assert_eq!(after.map(|v| v.ts), all.iter().find(|t| **t > T).copied());
    }
}

mod limits;
