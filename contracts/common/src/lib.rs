//! Types shared between the Ombrelle `market` and `oracle_guard` contracts.
//!
//! Everything here crosses a contract boundary (it is part of `oracle_guard`'s
//! public interface and is decoded by `market`), so field names and variant
//! order are part of the on-chain ABI: do not reorder.
#![no_std]

use soroban_sdk::{contractclient, contracttype, Env, Vec};

/// Fixed-point scale of every price inside `oracle_guard` (Reflector native: 14 decimals).
pub const PRICE_DECIMALS: u32 = 14;
/// Scale of USDC / XLM amounts and of strikes in `market` (Stellar assets: 7 decimals).
pub const AMOUNT_SCALE: i128 = 10_000_000;
/// `oracle_guard` price (1e14) -> `market` price (1e7).
pub const PRICE_TO_AMOUNT_DIVISOR: i128 = 10_000_000;

/// Underlyings Ombrelle lists options on.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum Underlying {
    Xlm = 0,
    Btc = 1,
}

/// Independent price sources read by `oracle_guard`.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum Source {
    /// Reflector "External CEXs & DEXs" feed (never the SDEX feed).
    ReflectorCex = 0,
    Chainlink = 1,
    RedStone = 2,
    PythPro = 3,
}

/// Which rule of the settlement procedure produced the price.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum SettlementRule {
    /// Pyth signed update at T, corroborated by at least one other source.
    PythPreferred = 0,
    /// Median of >= 2 sources, all within `max_dev_bps` of the median.
    Median = 1,
    /// One outlier dropped from >= 3 sources; the rest agree.
    OutlierDropped = 2,
    /// Push-feed observations up to `extend_secs` after T were needed.
    ExtendedWindow = 3,
    /// No agreement 24 h after T: Reflector CEX TWAP alone. Flagged.
    Degraded = 4,
}

/// One normalised observation (price scaled to 1e14, timestamp in seconds).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SourceValue {
    pub source: Source,
    pub price: i128,
    pub ts: u64,
}

/// Final, immutable settlement of one (underlying, expiry).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Settlement {
    pub underlying: Underlying,
    pub expiry: u64,
    /// Settlement price, 1e14 USD.
    pub price: i128,
    pub rule: SettlementRule,
    /// Values actually used to compute `price`.
    pub used: Vec<SourceValue>,
    /// Values that were valid but rejected (outlier / uncorroborated).
    pub rejected: Vec<SourceValue>,
    pub settled_at: u64,
}

/// Interface of `oracle_guard` as seen by `market`.
#[contractclient(name = "OracleGuardClient")]
pub trait OracleGuardInterface {
    /// Fresh spot price (1e14) from the Reflector CEX feed.
    fn spot(env: Env, underlying: Underlying) -> i128;
    /// Settle (or return the stored settlement of) `underlying` at `expiry`.
    fn finalize(env: Env, underlying: Underlying, expiry: u64) -> Settlement;
}
