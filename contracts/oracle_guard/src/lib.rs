//! # Ombrelle oracle guard
//!
//! Produces one manipulation-resistant settlement price per (underlying, expiry):
//!
//! * **Fixings are recorded on-chain.** `record_fixing` is permissionless and
//!   callable from `T - window` to `T + degraded_after`. It snapshots Chainlink
//!   and RedStone (each with its own timestamp) and, once `T` has passed, the
//!   Reflector CEX 5-minute TWAP over `[T - window, T]`. This keeps the inputs
//!   alive after Reflector's 24 h history and RedStone's 10-entry history roll
//!   over, and after RPC event retention (~7 days).
//! * `submit_pyth` stores a Pyth Pro signed update for `T` (verified on-chain).
//! * `finalize` runs the procedure in [`aggregate::settle`] and stores the
//!   immutable [`Settlement`] (sources used, rejected, rule applied).
//! * **An expiry can't stay stuck.** When the procedure can never succeed any
//!   more (nobody recorded in time, or the feeds disagree without Reflector),
//!   `finalize` settles late, on data nobody can choose (see `settle_late`).
//!
//! Every price is normalised to 1e14 USD. Timestamps are seconds.
#![no_std]

mod aggregate;
mod external;
mod pyth;

#[cfg(test)]
mod test;

use external::{
    ChainlinkClient, ChainlinkRound, PythVerifierClient, RedStoneClient, ReflectorAsset,
    ReflectorClient, CHAINLINK_DECIMALS, REDSTONE_DECIMALS, REFLECTOR_DECIMALS,
    REFLECTOR_RESOLUTION,
};
use ombrelle_common::{Settlement, SettlementRule, Source, SourceValue, Underlying};
use soroban_sdk::ContractExecutable;
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    Bytes, BytesN, Env, String, Symbol, Vec,
};

/// Max observations kept per push source per fixing.
const MAX_OBS: u32 = 24;
const DAY_LEDGERS: u32 = 17_280;
/// Persistent entries (fixings, settlements) are kept alive ~120 days on write.
const PERSISTENT_TTL: u32 = 120 * DAY_LEDGERS;
/// Reflector `history_retention_period()` is 86 400 s; keep a 5-min margin.
const REFLECTOR_HISTORY_SECS: u64 = 86_100;
/// Late settlement opens at T + this many times `degraded_after_secs` (48 h). Recording closed 24 h earlier; the
/// second day is for a Pyth update, which can still be fetched for T.
const LATE_AFTER_PERIODS: u64 = 2;
/// Expiries are daily: an expiry with no evidence at all takes the price of the first later day that has one.
const DAY_SECS: u64 = 86_400;
const MAX_LATE_DAYS: u64 = 60;
/// Steps of the search in Chainlink's rounds (2 x log2 of the rounds since T).
const MAX_SEARCH_STEPS: u32 = 64;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AssetNotConfigured = 1,
    OutsideFixingWindow = 2,
    AlreadyFinalized = 3,
    NotExpired = 4,
    FixingUnavailable = 5,
    PythNotConfigured = 6,
    PythInvalid = 7,
    PythOutOfWindow = 8,
    StaleSpot = 9,
    SpotUnavailable = 10,
    InvalidConfig = 11,
    TooEarly = 12,
}

/// Global parameters (decision D2, 2026-12-16).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// Reflector "External CEXs & DEXs" feed. Never the SDEX feed.
    pub reflector: Address,
    pub chainlink: Address,
    pub redstone: Address,
    pub pyth: Option<Address>,
    /// TWAP / fixing window before T (1800 s).
    pub window_secs: u64,
    /// Extended window after T for push feeds (7200 s).
    pub extend_secs: u64,
    /// Degraded (Reflector-only) settlement allowed after T + this (86400 s).
    pub degraded_after_secs: u64,
    /// Max deviation of each source from the median, in bps (150).
    pub max_dev_bps: u32,
    /// Pyth update must be in `[T - tol, T]` (60 s).
    pub pyth_tolerance_secs: u64,
    /// `finalize` waits this long after T so the keeper can submit Pyth and last fixings (120 s).
    pub finalize_delay_secs: u64,
    /// `spot` rejects Reflector values older than this (900 s).
    pub spot_max_age_secs: u64,
    /// Minimum Reflector buckets for a valid TWAP (4 of 7).
    pub min_twap_buckets: u32,
}

/// Per-underlying source identifiers.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetConfig {
    pub reflector_symbol: Symbol,
    pub chainlink_feed: BytesN<32>,
    pub redstone_feed: String,
    /// 0 = Pyth disabled for this underlying.
    pub pyth_feed: u32,
    /// Max age of a Chainlink / RedStone value at T (8 h).
    pub max_age_secs: u64,
}

/// Inputs recorded for one (underlying, expiry).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FixingData {
    /// Reflector CEX TWAP over `[T - window, T]` (0 or 1 element).
    pub reflector_twap: Vec<SourceValue>,
    pub reflector_buckets: u32,
    pub chainlink: Vec<SourceValue>,
    pub redstone: Vec<SourceValue>,
    /// Pyth Pro value closest to T (0 or 1 element).
    pub pyth: Vec<SourceValue>,
}

impl FixingData {
    pub fn twap(&self) -> Option<SourceValue> {
        self.reflector_twap.first()
    }
    pub fn pyth_value(&self) -> Option<SourceValue> {
        self.pyth.first()
    }
}

fn one(env: &Env, v: SourceValue) -> Vec<SourceValue> {
    let mut out = Vec::new(env);
    out.push_back(v);
    out
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum DataKey {
    Admin,
    Config,
    Asset(Underlying),
    Fixing(Underlying, u64),
    Final(Underlying, u64),
    /// Present only for a late settlement: the expiry whose data gave the price.
    Late(Underlying, u64),
}

#[contractevent(topics = ["fixing"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FixingRecorded {
    #[topic]
    pub underlying: Underlying,
    #[topic]
    pub expiry: u64,
    pub source: Source,
    pub price: i128,
    pub ts: u64,
}

#[contractevent(topics = ["settled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Finalized {
    #[topic]
    pub underlying: Underlying,
    #[topic]
    pub expiry: u64,
    pub price: i128,
    pub rule: SettlementRule,
    pub used: Vec<SourceValue>,
    pub rejected: Vec<SourceValue>,
}

/// Emitted with `settled` when the late rule was used. `price_from` is the
/// expiry whose data gave the price: `expiry` itself, or a later day.
#[contractevent(topics = ["settled_late"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LateSettled {
    #[topic]
    pub underlying: Underlying,
    #[topic]
    pub expiry: u64,
    pub price: i128,
    pub price_from: u64,
}

/// The Chainlink rounds on each side of a time: the last at or before it, the first after it.
type Around = (Option<SourceValue>, Option<SourceValue>);

#[contract]
pub struct OracleGuard;

// No call extends the guard's instance or code TTL (see the market: record_fixing
// and finalize must never pay a code extension). The keeper keeps both alive
// with ExtendFootprintTTL in short steps (DECISIONS E12).

fn bump_persistent(env: &Env, key: &DataKey) {
    let ttl = PERSISTENT_TTL.min(env.storage().max_ttl());
    env.storage().persistent().extend_ttl(key, ttl / 2, ttl);
}

fn config(env: &Env) -> Config {
    env.storage().instance().get(&DataKey::Config).unwrap()
}

fn asset_config(env: &Env, u: Underlying) -> Result<AssetConfig, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Asset(u))
        .ok_or(Error::AssetNotConfigured)
}

fn admin(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Admin).unwrap()
}

/// When the late rule opens for an expiry: every input is frozen from then on.
fn late_from(cfg: &Config, expiry: u64) -> u64 {
    expiry.saturating_add(LATE_AFTER_PERIODS * cfg.degraded_after_secs)
}

fn validate(cfg: &Config) -> Result<(), Error> {
    let ok = cfg.window_secs >= REFLECTOR_RESOLUTION
        && cfg.window_secs <= 6 * 3600
        && cfg.max_dev_bps > 0
        && cfg.max_dev_bps <= 1000
        && cfg.degraded_after_secs >= cfg.extend_secs
        && cfg.degraded_after_secs < 86_400 + 1 // Reflector keeps 24 h of history
        && cfg.min_twap_buckets >= 1;
    if ok {
        Ok(())
    } else {
        Err(Error::InvalidConfig)
    }
}

fn empty_fixing(env: &Env) -> FixingData {
    FixingData {
        reflector_twap: Vec::new(env),
        reflector_buckets: 0,
        chainlink: Vec::new(env),
        redstone: Vec::new(env),
        pyth: Vec::new(env),
    }
}

/// Insert keeping the list sorted by `ts`, unique, bounded and relevant.
/// Settlement only reads the latest value at or before T and the earliest
/// one after T, so after T only that earliest value is kept: later updates
/// cannot push the pre-T value out of the bounded list (SECURITY.md S2).
fn insert_obs(list: &mut Vec<SourceValue>, v: SourceValue, min_ts: u64, expiry: u64) -> bool {
    if v.price <= 0 || v.ts < min_ts || list.iter().any(|o| o.ts == v.ts) {
        return false;
    }
    if v.ts > expiry && list.iter().any(|o| o.ts > expiry && o.ts < v.ts) {
        return false;
    }
    let mut idx = list.len();
    for (i, o) in list.iter().enumerate() {
        if o.ts > v.ts {
            idx = i as u32;
            break;
        }
    }
    list.insert(idx, v);
    while list.len() > MAX_OBS {
        list.remove(0);
    }
    true
}

fn read_chainlink(env: &Env, cfg: &Config, a: &AssetConfig) -> Option<SourceValue> {
    let c = ChainlinkClient::new(env, &cfg.chainlink);
    let round = c
        .try_latest_round(&a.chainlink_feed, &CHAINLINK_DECIMALS)
        .ok()?
        .ok()?;
    let price = aggregate::normalize(round.answer.to_i128()?, CHAINLINK_DECIMALS)?;
    Some(SourceValue {
        source: Source::Chainlink,
        price,
        ts: round.timestamp,
    })
}

/// The rounds around `t`, found in Chainlink's own history: nothing comes from the caller. A read that fails is an
/// error, never "no data": a caller could make a nested call fail (call depth) to pick another price.
fn chainlink_around(env: &Env, cfg: &Config, a: &AssetConfig, t: u64) -> Result<Around, Error> {
    let c = ChainlinkClient::new(env, &cfg.chainlink);
    let latest = c
        .try_latest_round(&a.chainlink_feed, &CHAINLINK_DECIMALS)
        .ok()
        .and_then(|r| r.ok())
        .ok_or(Error::FixingUnavailable)?;
    let get = |id: u64| {
        c.try_get_round(&a.chainlink_feed, &id, &CHAINLINK_DECIMALS)
            .ok()
            .and_then(|r| r.ok())
            .ok_or(Error::FixingUnavailable)
    };
    let value = |r: &ChainlinkRound| {
        let price = r
            .answer
            .to_i128()
            .and_then(|p| aggregate::normalize(p, CHAINLINK_DECIMALS));
        price.filter(|p| *p > 0).map(|price| SourceValue {
            source: Source::Chainlink,
            price,
            ts: r.timestamp,
        })
    };
    if latest.timestamp <= t {
        return Ok((value(&latest), None));
    }
    // go back in doubling steps to a round at or before t, then halve the gap: `after` is always after t
    let (mut after, mut step, mut before) = (latest, 1u64, None);
    for _ in 0..MAX_SEARCH_STEPS {
        let mid = match &before {
            None if after.round_id <= 1 => return Ok((None, value(&after))),
            None => after.round_id.saturating_sub(step).max(1),
            Some(b) => {
                let b: &ChainlinkRound = b;
                if after.round_id - b.round_id <= 1 {
                    return Ok((value(b), value(&after)));
                }
                b.round_id + (after.round_id - b.round_id) / 2
            }
        };
        let r = get(mid)?;
        if r.timestamp <= t {
            before = Some(r);
        } else {
            after = r;
            step = step.saturating_mul(2);
        }
    }
    Err(Error::FixingUnavailable)
}

fn read_redstone(env: &Env, cfg: &Config, a: &AssetConfig) -> Option<SourceValue> {
    let c = RedStoneClient::new(env, &cfg.redstone);
    let d = c
        .try_read_price_data_for_feed(&a.redstone_feed)
        .ok()?
        .ok()?;
    let raw = i128::try_from(d.price.to_u128()?).ok()?;
    let price = aggregate::normalize(raw, REDSTONE_DECIMALS)?;
    Some(SourceValue {
        source: Source::RedStone,
        price,
        ts: d.package_timestamp / 1000,
    })
}

/// Reflector CEX TWAP over the 5-min buckets in `[T - window, T]`.
/// Returns `(value, buckets_found, buckets_expected)`.
fn reflector_twap(
    env: &Env,
    cfg: &Config,
    a: &AssetConfig,
    expiry: u64,
) -> (Option<SourceValue>, u32, u32) {
    let c = ReflectorClient::new(env, &cfg.reflector);
    let asset = ReflectorAsset::Other(a.reflector_symbol.clone());
    let start = expiry
        .saturating_sub(cfg.window_secs)
        .div_ceil(REFLECTOR_RESOLUTION)
        * REFLECTOR_RESOLUTION;
    let end = expiry / REFLECTOR_RESOLUTION * REFLECTOR_RESOLUTION;
    let (mut sum, mut n, mut expected) = (0i128, 0u32, 0u32);
    let mut ts = start;
    while ts <= end {
        expected += 1;
        if let Ok(Ok(Some(p))) = c.try_price(&asset, &ts) {
            if p.price > 0 && p.timestamp == ts {
                if let Some(v) = aggregate::normalize(p.price, REFLECTOR_DECIMALS) {
                    sum += v;
                    n += 1;
                }
            }
        }
        ts += REFLECTOR_RESOLUTION;
    }
    if n == 0 {
        return (None, 0, expected);
    }
    (
        Some(SourceValue {
            source: Source::ReflectorCex,
            price: sum / n as i128,
            ts: end,
        }),
        n,
        expected,
    )
}

/// Capture the Reflector TWAP once T has passed. Final once every bucket is
/// present, or once >= `min_twap_buckets` are present and 10 min have passed.
fn capture_twap(
    env: &Env,
    cfg: &Config,
    a: &AssetConfig,
    data: &mut FixingData,
    expiry: u64,
    now: u64,
) -> bool {
    // Reflector keeps 24 h of buckets; stop a little before they roll over, and never after recording closes.
    if now < expiry || now > expiry + REFLECTOR_HISTORY_SECS.min(cfg.degraded_after_secs) {
        return false;
    }
    let (twap, n, expected) = reflector_twap(env, cfg, a, expiry);
    let Some(v) = twap else { return false };
    let complete = n == expected;
    let late_enough = now >= expiry + 600 && n >= cfg.min_twap_buckets;
    let improves = n > data.reflector_buckets;
    if (complete || late_enough) && improves {
        data.reflector_twap = one(env, v);
        data.reflector_buckets = n;
        return true;
    }
    false
}

#[contractimpl]
impl OracleGuard {
    pub fn __constructor(env: Env, admin: Address, config: Config) {
        if let Err(e) = validate(&config) {
            panic_with_error!(&env, e);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Config, &config);
    }

    // ---------- admin ----------

    pub fn set_config(env: Env, config: Config) -> Result<(), Error> {
        admin(&env).require_auth();
        validate(&config)?;
        env.storage().instance().set(&DataKey::Config, &config);
        Ok(())
    }

    pub fn set_asset(env: Env, underlying: Underlying, asset: AssetConfig) {
        admin(&env).require_auth();
        env.storage()
            .instance()
            .set(&DataKey::Asset(underlying), &asset);
    }

    pub fn set_admin(env: Env, new_admin: Address) {
        admin(&env).require_auth();
        new_admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &new_admin);
    }

    pub fn upgrade(env: Env, wasm_hash: BytesN<32>) {
        admin(&env).require_auth();
        env.deployer()
            .update_current_contract(ContractExecutable::Wasm(wasm_hash));
    }

    // ---------- views ----------

    pub fn admin(env: Env) -> Address {
        admin(&env)
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }

    pub fn asset(env: Env, underlying: Underlying) -> Result<AssetConfig, Error> {
        asset_config(&env, underlying)
    }

    pub fn fixing(env: Env, underlying: Underlying, expiry: u64) -> FixingData {
        env.storage()
            .persistent()
            .get(&DataKey::Fixing(underlying, expiry))
            .unwrap_or(empty_fixing(&env))
    }

    pub fn settlement(env: Env, underlying: Underlying, expiry: u64) -> Option<Settlement> {
        env.storage()
            .persistent()
            .get(&DataKey::Final(underlying, expiry))
    }

    /// Fresh Reflector CEX spot (1e14). Used by `market` to bound listed strikes.
    pub fn spot(env: Env, underlying: Underlying) -> Result<i128, Error> {
        let cfg = config(&env);
        let a = asset_config(&env, underlying)?;
        let c = ReflectorClient::new(&env, &cfg.reflector);
        let p = c
            .try_lastprice(&ReflectorAsset::Other(a.reflector_symbol))
            .ok()
            .and_then(|r| r.ok())
            .flatten()
            .ok_or(Error::SpotUnavailable)?;
        if env.ledger().timestamp().saturating_sub(p.timestamp) > cfg.spot_max_age_secs {
            return Err(Error::StaleSpot);
        }
        aggregate::normalize(p.price, REFLECTOR_DECIMALS).ok_or(Error::SpotUnavailable)
    }

    /// Run the settlement procedure without storing anything (for UIs / keeper).
    pub fn preview(env: Env, underlying: Underlying, expiry: u64) -> Result<Settlement, Error> {
        if let Some(s) = Self::settlement(env.clone(), underlying, expiry) {
            return Ok(s);
        }
        let cfg = config(&env);
        let a = asset_config(&env, underlying)?;
        let data = Self::fixing(env.clone(), underlying, expiry);
        Self::procedure(&env, &cfg, &a, &data, underlying, expiry).map(|(s, _)| s)
    }

    /// For a late settlement, the expiry whose data gave its price (`expiry` itself, or a later day); else `None`.
    pub fn late(env: Env, underlying: Underlying, expiry: u64) -> Option<u64> {
        env.storage()
            .persistent()
            .get(&DataKey::Late(underlying, expiry))
    }

    // ---------- permissionless writes ----------

    /// Snapshot every source for `(underlying, expiry)`. Anyone may call this
    /// from `T - window` to `T + degraded_after`. Returns how many new values
    /// were stored.
    pub fn record_fixing(env: Env, underlying: Underlying, expiry: u64) -> Result<u32, Error> {
        let cfg = config(&env);
        let a = asset_config(&env, underlying)?;
        let now = env.ledger().timestamp();
        if now < expiry.saturating_sub(cfg.window_secs)
            || now > expiry.saturating_add(cfg.degraded_after_secs)
        {
            return Err(Error::OutsideFixingWindow);
        }
        if env
            .storage()
            .persistent()
            .has(&DataKey::Final(underlying, expiry))
        {
            return Err(Error::AlreadyFinalized);
        }
        let key = DataKey::Fixing(underlying, expiry);
        let mut data: FixingData = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or(empty_fixing(&env));
        let min_ts = expiry.saturating_sub(a.max_age_secs);
        let mut added = 0u32;
        let mut events: Vec<SourceValue> = Vec::new(&env);
        if let Some(v) = read_chainlink(&env, &cfg, &a) {
            if v.ts <= now && insert_obs(&mut data.chainlink, v.clone(), min_ts, expiry) {
                events.push_back(v);
            }
        }
        if let Some(v) = read_redstone(&env, &cfg, &a) {
            if v.ts <= now && insert_obs(&mut data.redstone, v.clone(), min_ts, expiry) {
                events.push_back(v);
            }
        }
        if capture_twap(&env, &cfg, &a, &mut data, expiry, now) {
            events.push_back(data.twap().unwrap());
        }
        for v in events.iter() {
            added += 1;
            FixingRecorded {
                underlying,
                expiry,
                source: v.source,
                price: v.price,
                ts: v.ts,
            }
            .publish(&env);
        }
        env.storage().persistent().set(&key, &data);
        bump_persistent(&env, &key);
        Ok(added)
    }

    /// Store a Pyth Pro signed update (`leEcdsa`) for T. Verified on-chain by
    /// the Pyth verifier; its timestamp must be in `[T - tolerance, T]`.
    pub fn submit_pyth(
        env: Env,
        underlying: Underlying,
        expiry: u64,
        update: Bytes,
    ) -> Result<(), Error> {
        let cfg = config(&env);
        let a = asset_config(&env, underlying)?;
        let verifier = cfg.pyth.clone().ok_or(Error::PythNotConfigured)?;
        if a.pyth_feed == 0 {
            return Err(Error::PythNotConfigured);
        }
        if env
            .storage()
            .persistent()
            .has(&DataKey::Final(underlying, expiry))
        {
            return Err(Error::AlreadyFinalized);
        }
        // the late rule must find the same inputs whoever calls it: nothing is added once it can apply
        if env.ledger().timestamp() >= late_from(&cfg, expiry) {
            return Err(Error::OutsideFixingWindow);
        }
        let payload = PythVerifierClient::new(&env, &verifier)
            .try_verify_update(&update)
            .ok()
            .and_then(|r| r.ok())
            .ok_or(Error::PythInvalid)?;
        let p = pyth::parse_feed(&payload, a.pyth_feed).map_err(|_| Error::PythInvalid)?;
        let ts = p.timestamp_us / 1_000_000;
        if ts > expiry || ts.saturating_add(cfg.pyth_tolerance_secs) < expiry || p.price <= 0 {
            return Err(Error::PythOutOfWindow);
        }
        let price = aggregate::normalize_pyth(p.price, p.exponent).ok_or(Error::PythInvalid)?;
        let key = DataKey::Fixing(underlying, expiry);
        let mut data: FixingData = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or(empty_fixing(&env));
        if data.pyth_value().is_some_and(|old| old.ts >= ts) {
            return Ok(()); // keep the update closest to T
        }
        let v = SourceValue {
            source: Source::PythPro,
            price,
            ts,
        };
        data.pyth = one(&env, v.clone());
        env.storage().persistent().set(&key, &data);
        bump_persistent(&env, &key);
        FixingRecorded {
            underlying,
            expiry,
            source: v.source,
            price: v.price,
            ts: v.ts,
        }
        .publish(&env);
        Ok(())
    }

    /// Settle `(underlying, expiry)`: returns the stored settlement, or runs the
    /// procedure and stores it. Permissionless. Errors with `FixingUnavailable`
    /// while no rule can be applied yet (delayed settlement: retry later).
    /// From 48 h after T, if the procedure fails, settles late (`settle_late`).
    pub fn finalize(env: Env, underlying: Underlying, expiry: u64) -> Result<Settlement, Error> {
        let final_key = DataKey::Final(underlying, expiry);
        if let Some(s) = env.storage().persistent().get::<_, Settlement>(&final_key) {
            return Ok(s);
        }
        let cfg = config(&env);
        let a = asset_config(&env, underlying)?;
        let now = env.ledger().timestamp();
        if now < expiry {
            return Err(Error::NotExpired);
        }
        if now < expiry + cfg.finalize_delay_secs {
            return Err(Error::TooEarly);
        }
        let key = DataKey::Fixing(underlying, expiry);
        let mut data: FixingData = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or(empty_fixing(&env));
        if capture_twap(&env, &cfg, &a, &mut data, expiry, now) {
            env.storage().persistent().set(&key, &data);
            bump_persistent(&env, &key);
        }
        let (s, late) = Self::procedure(&env, &cfg, &a, &data, underlying, expiry)?;
        env.storage().persistent().set(&final_key, &s);
        bump_persistent(&env, &final_key);
        if let Some(price_from) = late {
            let late_key = DataKey::Late(underlying, expiry);
            env.storage().persistent().set(&late_key, &price_from);
            bump_persistent(&env, &late_key);
            LateSettled {
                underlying,
                expiry,
                price: s.price,
                price_from,
            }
            .publish(&env);
        }
        Finalized {
            underlying,
            expiry,
            price: s.price,
            rule: s.rule,
            used: s.used.clone(),
            rejected: s.rejected.clone(),
        }
        .publish(&env);
        Ok(s)
    }

    /// Keep settlements and fixings alive (keeper calls this periodically).
    pub fn extend_ttl(env: Env, underlying: Underlying, expiries: Vec<u64>) {
        for e in expiries.iter() {
            for key in [
                DataKey::Fixing(underlying, e),
                DataKey::Final(underlying, e),
                DataKey::Late(underlying, e),
            ] {
                if env.storage().persistent().has(&key) {
                    bump_persistent(&env, &key);
                }
            }
        }
    }
}

impl OracleGuard {
    /// The procedure, then the late rule once it may apply. The second value is `Some(price_from)` for a late one.
    fn procedure(
        env: &Env,
        cfg: &Config,
        a: &AssetConfig,
        data: &FixingData,
        underlying: Underlying,
        expiry: u64,
    ) -> Result<(Settlement, Option<u64>), Error> {
        let inputs = Self::inputs(env, cfg, a, data, underlying, expiry);
        if let Some(s) = aggregate::settle(env, &inputs) {
            return Ok((s, None));
        }
        if inputs.now < late_from(cfg, expiry) {
            return Err(Error::FixingUnavailable);
        }
        let (s, from) = Self::settle_late(env, cfg, a, inputs)?;
        Ok((s, Some(from)))
    }

    /// Late settlement. Every input is frozen (`late_from`), so anyone, at any time, gets the same price:
    /// 1. the procedure again, with the Chainlink rounds around T read from the feed's history;
    /// 2. else the median of the evidence there is about T ([`aggregate::late`]);
    /// 3. with none, the price of the first later day (same time of day) that has one. Each day passed over must be
    ///    frozen too, so waiting can't change which day it is.
    fn settle_late(
        env: &Env,
        cfg: &Config,
        a: &AssetConfig,
        own: aggregate::Inputs,
    ) -> Result<(Settlement, u64), Error> {
        let (u, expiry, now) = (own.underlying, own.expiry, own.now);
        let mut around = chainlink_around(env, cfg, a, expiry)?;
        let mut inputs = own;
        for day in 0..=MAX_LATE_DAYS {
            let t = expiry + day * DAY_SECS;
            if day > 0 {
                if now < late_from(cfg, t) {
                    return Err(Error::FixingUnavailable);
                }
                if let Some(s) = Self::settlement(env.clone(), u, t) {
                    return Ok((
                        Settlement {
                            expiry,
                            rule: SettlementRule::Degraded,
                            settled_at: now,
                            ..s
                        },
                        t,
                    ));
                }
                let data = Self::fixing(env.clone(), u, t);
                inputs = Self::inputs(env, cfg, a, &data, u, t);
                if around.1.as_ref().is_some_and(|r| r.ts <= t) {
                    around = chainlink_around(env, cfg, a, t)?;
                }
            }
            for v in [around.0.clone(), around.1.clone()].into_iter().flatten() {
                insert_obs(
                    &mut inputs.chainlink,
                    v,
                    t.saturating_sub(a.max_age_secs),
                    t,
                );
            }
            let found = aggregate::settle(env, &inputs).or_else(|| aggregate::late(env, &inputs));
            if let Some(s) = found {
                return Ok((
                    Settlement {
                        expiry,
                        rule: SettlementRule::Degraded,
                        ..s
                    },
                    t,
                ));
            }
        }
        Err(Error::FixingUnavailable)
    }

    fn inputs(
        env: &Env,
        cfg: &Config,
        a: &AssetConfig,
        data: &FixingData,
        underlying: Underlying,
        expiry: u64,
    ) -> aggregate::Inputs {
        aggregate::Inputs {
            underlying,
            expiry,
            now: env.ledger().timestamp(),
            max_age_secs: a.max_age_secs,
            extend_secs: cfg.extend_secs,
            degraded_after_secs: cfg.degraded_after_secs,
            pyth_tolerance_secs: cfg.pyth_tolerance_secs,
            max_dev_bps: cfg.max_dev_bps,
            reflector_twap: data.twap(),
            chainlink: data.chainlink.clone(),
            redstone: data.redstone.clone(),
            pyth: data.pyth_value(),
        }
    }
}
