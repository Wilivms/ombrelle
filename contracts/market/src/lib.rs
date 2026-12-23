//! # Ombrelle market
//!
//! European, cash-settled options on XLM and BTC, fully collateralised.
//!
//! * **Series** live on a fixed grid (08:00 UTC daily expiries, strike ticks,
//!   strikes within 0.5x–2x of spot) and are listed permissionlessly.
//! * **RFQ**: a registered market maker signs a [`Quote`] off-chain (ed25519
//!   over a domain-separated digest, see [`Market::quote_digest`]). The taker
//!   submits it with `fill_rfq`, which checks signature, expiry, nonce, taker
//!   and caps, then atomically moves premium and collateral and records the
//!   position. Makers trade from a vault balance held in this contract.
//! * **Collateral** (decision D1): puts and put spreads in USDC; cash calls
//!   only as call spreads (USDC = max loss); plain calls only XLM-covered.
//! * **Settlement** is pull-based and permissionless: `settle_series` reads the
//!   final price from `oracle_guard`, then anyone can `claim` each position.
#![no_std]

mod payoff;
mod tokens;

pub use tokens::{Leg, TokenPool};

#[cfg(test)]
mod test;

use ombrelle_common::{OracleGuardClient, SettlementRule, Underlying, PRICE_TO_AMOUNT_DIVISOR};
use payoff::Payoff;
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    token::TokenClient, xdr::ToXdr, Address, Bytes, BytesN, ContractExecutable, Env, MuxedAddress,
    String, Vec,
};

const DAY_SECS: u64 = 86_400;
const DAY_LEDGERS: u32 = 17_280;
const LEDGER_SECS: u64 = 5;
/// Records are kept alive this long after the expiry they relate to.
/// Positions and series stay live this long after expiry (claims, history).
/// Was 60 days; 14 since the open-maker upgrade (DECISIONS E16).
const RETENTION_AFTER_EXPIRY_LEDGERS: u32 = 14 * DAY_LEDGERS;
const BALANCE_TTL: u32 = 120 * DAY_LEDGERS;
const QUOTE_DOMAIN: &[u8] = b"ombrelle.quote.v1";
/// Position ids per storage page of an expiry's position list. Bounds the
/// entry each fill rewrites (SECURITY.md S3).
const POSITIONS_PAGE: u32 = 200;
/// A self-registered maker's bond: 100 USDC (7 decimals), moved out of its
/// tradable vault when it joins and back when it leaves or is removed, so no
/// fill can ever pay it out. Admin-registered makers have none (DECISIONS E18).
pub const MAKER_MIN_USDC: i128 = 100 * 10_000_000;
/// All self-registered makers together may open at most this share of a
/// series' `max_oi_per_series` (basis points), counted gross: closing or
/// netting never frees it. The rest stays for admin-registered makers.
pub const OPEN_MAKERS_OI_BPS: i128 = 5_000;
/// One self-registered maker's share of a series' cap (basis points), gross.
pub const OPEN_MAKER_OI_BPS: i128 = 1_000;
/// Longest RFQ URL a maker may store on-chain, in bytes.
pub const MAX_RFQ_URL_LEN: u32 = 128;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    Paused = 1,
    UnknownUnderlying = 2,
    OffGrid = 3,
    ExpiryOutOfRange = 4,
    StrikeOutOfBand = 5,
    UnknownSeries = 6,
    InvalidInstrument = 7,
    QuoteExpired = 8,
    QuoteTtlTooLong = 9,
    WrongTaker = 10,
    UnknownMaker = 11,
    NonceUsed = 12,
    SizeOutOfRange = 13,
    CapExceeded = 14,
    InsufficientMakerBalance = 15,
    SeriesClosed = 16,
    NotExpired = 17,
    AlreadyClaimed = 18,
    UnknownPosition = 19,
    InvalidAmount = 20,
    UnsupportedToken = 21,
    SelfTrade = 22,
    Overflow = 23,
    InvalidConfig = 24,
    /// claim_to: the payout address is not the position's holder or writer,
    /// or it is the maker (maker payouts are credited to its vault).
    InvalidPayoutAddress = 25,
    /// The instrument has no option tokens yet (secondary trade, redemption).
    NotTokenized = 26,
    /// The position was converted into tokens: redeem them instead of claiming.
    PositionTokenized = 27,
    /// Option tokens are not enabled (no token WASM set by the admin).
    TokensDisabled = 28,
    /// The admin removed this maker: only the admin can register it again.
    MakerBanned = 29,
    /// Already registered by the admin: `join_as_maker` cannot change it.
    AlreadyMaker = 30,
    /// The RFQ URL is not `https://…` or is longer than [`MAX_RFQ_URL_LEN`].
    InvalidUrl = 31,
    /// `join_as_maker` needs [`MAKER_MIN_USDC`] free in the vault, moved into
    /// the bond; working capital for fills comes on top of it.
    MakerBondTooLow = 32,
    /// Self-registered makers' share of this series' cap is used up (their
    /// own [`OPEN_MAKER_OI_BPS`] or all of theirs [`OPEN_MAKERS_OI_BPS`]).
    OpenMakerCapExceeded = 33,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum OptionKind {
    Call = 0,
    Put = 1,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Series {
    pub id: u32,
    pub underlying: Underlying,
    pub kind: OptionKind,
    /// USD per unit of underlying, 7 decimals.
    pub strike: i128,
    /// Unix seconds.
    pub expiry: u64,
    /// Listed by the admin outside the grid for end-to-end tests (TEST MODE).
    pub test: bool,
}

/// What a quote trades. Spreads reference (lower strike, upper strike) series.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Instrument {
    Put(u32),
    CoveredCall(u32),
    CallSpread(u32, u32),
    PutSpread(u32, u32),
}

/// Direction from the taker's point of view.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Side {
    /// Taker is the holder, maker writes and locks collateral.
    TakerBuys = 0,
    /// Taker writes and locks collateral, maker is the holder.
    TakerSells = 1,
    /// Secondary: the taker sells LONG tokens back to the maker for the premium.
    TakerSellsLong = 2,
    /// Secondary: the taker hands SHORT tokens to the maker, gets their
    /// collateral back from the maker's vault and pays the premium.
    TakerBuysBack = 3,
}

/// A firm quote signed by a market maker.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    pub maker: Address,
    pub instrument: Instrument,
    pub side: Side,
    /// Underlying units, 7 decimals.
    pub size: i128,
    /// Total premium in USDC (7 decimals), paid by the holder to the writer.
    pub premium: i128,
    /// Unix seconds after which the quote cannot be filled.
    pub valid_until: u64,
    /// Unique per maker; a filled nonce can never be filled again.
    pub nonce: u64,
    /// Only this taker may fill, if set.
    pub taker: Option<Address>,
    /// Underlying and expiry of the series traded. Redundant with the
    /// instrument's series and checked against them: they let a smart-account
    /// policy enforce asset and duration limits from the call arguments alone
    /// (a policy cannot call back into the market during auth).
    pub underlying: Underlying,
    pub expiry: u64,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PositionStatus {
    Open = 0,
    Claimed = 1,
    /// Held as LONG/SHORT tokens (`tokens.rs`): redeemed, never claimed.
    Tokenized = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Position {
    pub id: u64,
    pub instrument: Instrument,
    pub underlying: Underlying,
    pub expiry: u64,
    pub size: i128,
    pub premium: i128,
    pub holder: Address,
    pub writer: Address,
    pub maker: Address,
    pub collateral_token: Address,
    pub collateral: i128,
    pub status: PositionStatus,
    pub holder_payout: i128,
    pub writer_payout: i128,
    pub opened_at: u64,
}

/// Market-side copy of the oracle_guard settlement.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExpirySettlement {
    /// USD, 7 decimals.
    pub price: i128,
    /// USD, 14 decimals (oracle_guard precision).
    pub price_14: i128,
    pub rule: SettlementRule,
    pub settled_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MarketConfig {
    pub usdc: Address,
    /// Native XLM Stellar Asset Contract (covered-call collateral).
    pub xlm: Address,
    pub oracle_guard: Address,
    /// Quotes may not be valid for longer than this (600 s).
    pub max_quote_ttl_secs: u64,
    /// Grid series must expire at least this far in the future when listed (3600 s).
    pub min_time_to_expiry_secs: u64,
    /// Grid series may expire at most this far ahead (35 days).
    pub max_horizon_secs: u64,
    /// Expiry time of day, seconds after 00:00 UTC (08:00 = 28800).
    pub expiry_time_of_day_secs: u64,
    /// No fills this close to expiry (60 s).
    pub fill_cutoff_secs: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UnderlyingParams {
    /// Strikes must be multiples of this (7 decimals).
    pub strike_tick: i128,
    pub min_size: i128,
    pub max_size_per_fill: i128,
    /// Cap on open size per series (each leg of a spread counts).
    pub max_oi_per_series: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum DataKey {
    Admin,
    Config,
    Paused,
    Params(Underlying),
    NextSeries,
    NextPosition,
    Series(u32),
    SeriesIndex(Underlying, OptionKind, i128, u64),
    ExpirySeries(Underlying, u64),
    ExpiryPositions(Underlying, u64),
    Position(u64),
    OpenInterest(u32),
    Settled(Underlying, u64),
    Maker(Address),
    Balance(Address, Address),
    Nonce(Address, u64),
    /// Pages 1.. of an expiry's position ids (page 0 is `ExpiryPositions`).
    ExpiryPositionsPage(Underlying, u64, u32),
    /// Number of pages of an expiry's position ids (absent = 1).
    ExpiryPositionsPages(Underlying, u64),
    /// Hash of the uploaded `option_token` WASM; set = new fills are tokenised.
    TokenWasm,
    /// The instrument's option tokens and collateral pool.
    Tokens(Instrument),
    /// A self-registered maker's RFQ URL (absent for admin-registered makers).
    OpenMaker(Address),
    /// Removed by the admin: cannot `join_as_maker` again.
    MakerBanned(Address),
    /// A self-registered maker's bond (USDC), outside its tradable vault.
    MakerBond(Address),
    /// Gross size all self-registered makers opened on a series (never decreases).
    OpenMakersOi(u32),
    /// Gross size one self-registered maker opened on a series (never decreases).
    OpenMakerOi(u32, Address),
}

fn positions_page_key(u: Underlying, expiry: u64, page: u32) -> DataKey {
    if page == 0 {
        DataKey::ExpiryPositions(u, expiry)
    } else {
        DataKey::ExpiryPositionsPage(u, expiry, page)
    }
}

fn positions_pages(env: &Env, u: Underlying, expiry: u64) -> u32 {
    env.storage()
        .persistent()
        .get(&DataKey::ExpiryPositionsPages(u, expiry))
        .unwrap_or(1)
}

// ------------------------------------------------------------------ events

#[contractevent(topics = ["series"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SeriesListed {
    #[topic]
    pub id: u32,
    pub underlying: Underlying,
    pub kind: OptionKind,
    pub strike: i128,
    pub expiry: u64,
    pub test: bool,
}

#[contractevent(topics = ["fill"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Filled {
    #[topic]
    pub position_id: u64,
    #[topic]
    pub maker: Address,
    #[topic]
    pub taker: Address,
    pub instrument: Instrument,
    pub side: Side,
    pub size: i128,
    pub premium: i128,
    pub collateral_token: Address,
    pub collateral: i128,
    pub nonce: u64,
}

#[contractevent(topics = ["settle"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExpirySettled {
    #[topic]
    pub underlying: Underlying,
    #[topic]
    pub expiry: u64,
    pub price: i128,
    pub rule: SettlementRule,
}

#[contractevent(topics = ["claim"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Claimed {
    #[topic]
    pub position_id: u64,
    pub holder: Address,
    pub holder_payout: i128,
    pub writer: Address,
    pub writer_payout: i128,
    pub token: Address,
}

/// A position party's payout sent to a (possibly muxed, CAP-84) address of
/// its own: `muxed_id` is the client id a custodian uses to credit the payout.
#[contractevent(topics = ["muxed_payout"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MuxedPayout {
    #[topic]
    pub position_id: u64,
    #[topic]
    pub owner: Address,
    pub muxed_id: Option<u64>,
    pub amount: i128,
    pub token: Address,
}

#[contractevent(topics = ["maker_funds"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MakerFunds {
    #[topic]
    pub maker: Address,
    pub token: Address,
    pub delta: i128,
    pub balance: i128,
}

#[contractevent(topics = ["maker"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MakerRegistered {
    #[topic]
    pub maker: Address,
    pub pubkey: BytesN<32>,
    pub active: bool,
}

/// A maker registered itself (`join_as_maker`). `MakerRegistered` is
/// published too, so key consumers need nothing new.
#[contractevent(topics = ["maker_joined"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MakerJoined {
    #[topic]
    pub maker: Address,
    pub pubkey: BytesN<32>,
    pub rfq_url: String,
}

/// A self-registered maker left (`leave_as_maker`) or was removed by the admin
/// (`banned: true`).
#[contractevent(topics = ["maker_left"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MakerLeft {
    #[topic]
    pub maker: Address,
    pub banned: bool,
}

// ----------------------------------------------------------------- helpers

// No call extends the market's instance or code TTL. Since the 2026-12 testnet
// rent spike a code extension can cost tens of thousands of XLM, and a bump
// with a threshold would make whichever fill, claim or listing crosses it pay
// for it. The keeper keeps the instance and code alive with ExtendFootprintTTL
// in short steps (keeper `lifetime`, DECISIONS E12).

/// Keep `key` alive until `expiry + retention` (capped by the network max).
fn bump_until(env: &Env, key: &DataKey, expiry: u64) {
    let now = env.ledger().timestamp();
    let to_expiry = (expiry.saturating_sub(now) / LEDGER_SECS).min(u32::MAX as u64) as u32;
    let ttl = to_expiry
        .saturating_add(RETENTION_AFTER_EXPIRY_LEDGERS)
        .min(env.storage().max_ttl());
    env.storage().persistent().extend_ttl(key, ttl / 2, ttl);
}

fn bump_balance(env: &Env, key: &DataKey) {
    let ttl = BALANCE_TTL.min(env.storage().max_ttl());
    env.storage().persistent().extend_ttl(key, ttl / 2, ttl);
}

fn admin(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Admin).unwrap()
}

fn config(env: &Env) -> MarketConfig {
    env.storage().instance().get(&DataKey::Config).unwrap()
}

fn ensure_not_paused(env: &Env) -> Result<(), Error> {
    if env
        .storage()
        .instance()
        .get(&DataKey::Paused)
        .unwrap_or(false)
    {
        return Err(Error::Paused);
    }
    Ok(())
}

fn params(env: &Env, u: Underlying) -> Result<UnderlyingParams, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Params(u))
        .ok_or(Error::UnknownUnderlying)
}

fn load_series(env: &Env, id: u32) -> Result<Series, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Series(id))
        .ok_or(Error::UnknownSeries)
}

fn validate_config(c: &MarketConfig) -> Result<(), Error> {
    let ok = c.max_quote_ttl_secs > 0
        && c.max_quote_ttl_secs <= 3600
        && c.expiry_time_of_day_secs < DAY_SECS
        && c.max_horizon_secs > c.min_time_to_expiry_secs
        && c.fill_cutoff_secs > 0;
    if ok {
        Ok(())
    } else {
        Err(Error::InvalidConfig)
    }
}

fn next_id(env: &Env, key: &DataKey) -> u64 {
    let id: u64 = env.storage().instance().get(key).unwrap_or(1);
    env.storage().instance().set(key, &(id + 1));
    id
}

fn balance_of(env: &Env, maker: &Address, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Balance(maker.clone(), token.clone()))
        .unwrap_or(0)
}

fn add_balance(env: &Env, maker: &Address, token: &Address, delta: i128) -> Result<i128, Error> {
    let key = DataKey::Balance(maker.clone(), token.clone());
    let bal = balance_of(env, maker, token)
        .checked_add(delta)
        .ok_or(Error::Overflow)?;
    if bal < 0 {
        return Err(Error::InsufficientMakerBalance);
    }
    env.storage().persistent().set(&key, &bal);
    bump_balance(env, &key);
    Ok(bal)
}

/// Move a self-registered maker's bond back into its vault (leave, removal,
/// or admin registration). No-op when there is none.
fn release_bond(env: &Env, maker: &Address) -> Result<(), Error> {
    let k = DataKey::MakerBond(maker.clone());
    let bond: i128 = env.storage().persistent().get(&k).unwrap_or(0);
    if bond > 0 {
        env.storage().persistent().remove(&k);
        let usdc = config(env).usdc;
        let bal = add_balance(env, maker, &usdc, bond)?;
        MakerFunds {
            maker: maker.clone(),
            token: usdc,
            delta: bond,
            balance: bal,
        }
        .publish(env);
    }
    Ok(())
}

/// Count a self-registered maker's fill against its share and all
/// self-registered makers' share of each leg's cap. Gross: never decremented.
fn charge_open_share(env: &Env, maker: &Address, legs: &Vec<u32>, size: i128, cap: i128, expiry: u64) -> Result<(), Error> {
    if !env.storage().persistent().has(&DataKey::OpenMaker(maker.clone())) {
        return Ok(());
    }
    for id in legs.iter() {
        for (key, bps) in [
            (DataKey::OpenMakersOi(id), OPEN_MAKERS_OI_BPS),
            (DataKey::OpenMakerOi(id, maker.clone()), OPEN_MAKER_OI_BPS),
        ] {
            let used: i128 = env.storage().persistent().get(&key).unwrap_or(0);
            let next = used.checked_add(size).ok_or(Error::Overflow)?;
            if next > cap / 10_000 * bps {
                return Err(Error::OpenMakerCapExceeded);
            }
            env.storage().persistent().set(&key, &next);
            bump_until(env, &key, expiry);
        }
    }
    Ok(())
}

fn valid_url(url: &String) -> bool {
    const P: &[u8] = b"https://";
    let n = url.len();
    if n <= P.len() as u32 || n > MAX_RFQ_URL_LEN {
        return false;
    }
    let mut buf = [0u8; MAX_RFQ_URL_LEN as usize];
    url.copy_into_slice(&mut buf[..n as usize]);
    let b = &buf[..n as usize];
    // printable ASCII only, no spaces
    b.starts_with(P) && b.iter().all(|c| (0x21..0x7f).contains(c))
}

/// Resolve an instrument into (payoff, collateral token, underlying, expiry, legs).
fn resolve(
    env: &Env,
    cfg: &MarketConfig,
    ins: &Instrument,
) -> Result<(Payoff, Address, Series, Vec<u32>), Error> {
    let mut legs = Vec::new(env);
    let (p, token, s) = match ins {
        Instrument::Put(id) => {
            let s = load_series(env, *id)?;
            if s.kind != OptionKind::Put {
                return Err(Error::InvalidInstrument);
            }
            legs.push_back(*id);
            (Payoff::Put { k: s.strike }, cfg.usdc.clone(), s)
        }
        Instrument::CoveredCall(id) => {
            let s = load_series(env, *id)?;
            if s.kind != OptionKind::Call || s.underlying != Underlying::Xlm {
                return Err(Error::InvalidInstrument);
            }
            legs.push_back(*id);
            (Payoff::CoveredCall { k: s.strike }, cfg.xlm.clone(), s)
        }
        Instrument::CallSpread(lo, hi) | Instrument::PutSpread(lo, hi) => {
            let (a, b) = (load_series(env, *lo)?, load_series(env, *hi)?);
            let want = if matches!(ins, Instrument::CallSpread(..)) {
                OptionKind::Call
            } else {
                OptionKind::Put
            };
            if a.kind != want
                || b.kind != want
                || a.underlying != b.underlying
                || a.expiry != b.expiry
                || a.strike >= b.strike
            {
                return Err(Error::InvalidInstrument);
            }
            legs.push_back(*lo);
            legs.push_back(*hi);
            let p = if want == OptionKind::Call {
                Payoff::CallSpread {
                    k1: a.strike,
                    k2: b.strike,
                }
            } else {
                Payoff::PutSpread {
                    k1: a.strike,
                    k2: b.strike,
                }
            };
            (p, cfg.usdc.clone(), a)
        }
    };
    Ok((p, token, s, legs))
}

fn transfer(env: &Env, token: &Address, from: &Address, to: &Address, amount: i128) {
    if amount > 0 {
        TokenClient::new(env, token).transfer(from, to, &amount);
    }
}

/// Pay `amount` of `token` to `party`: credit the vault if it is the maker.
fn pay(
    env: &Env,
    token: &Address,
    party: &Address,
    maker: &Address,
    amount: i128,
) -> Result<(), Error> {
    if amount <= 0 {
        return Ok(());
    }
    if party == maker {
        let bal = add_balance(env, maker, token, amount)?;
        MakerFunds {
            maker: maker.clone(),
            token: token.clone(),
            delta: amount,
            balance: bal,
        }
        .publish(env);
    } else {
        transfer(env, token, &env.current_contract_address(), party, amount);
    }
    Ok(())
}

fn claim_impl(
    env: &Env,
    position_id: u64,
    to: Option<MuxedAddress>,
) -> Result<(i128, i128), Error> {
    let key = DataKey::Position(position_id);
    let mut pos: Position = env
        .storage()
        .persistent()
        .get(&key)
        .ok_or(Error::UnknownPosition)?;
    if pos.status == PositionStatus::Claimed {
        return Err(Error::AlreadyClaimed);
    }
    if pos.status == PositionStatus::Tokenized {
        return Err(Error::PositionTokenized);
    }
    if let Some(to) = &to {
        let owner = to.address();
        if (owner != pos.holder && owner != pos.writer) || owner == pos.maker {
            return Err(Error::InvalidPayoutAddress);
        }
        owner.require_auth();
    }
    let st = Market::settle_expiry(env.clone(), pos.underlying, pos.expiry)?;
    let cfg = config(env);
    let (payoff, _, _, legs) = resolve(env, &cfg, &pos.instrument)?;
    let holder_payout = payoff
        .payoff(pos.size, st.price)
        .ok_or(Error::Overflow)?
        .min(pos.collateral);
    let writer_payout = pos.collateral - holder_payout;
    pos.status = PositionStatus::Claimed;
    pos.holder_payout = holder_payout;
    pos.writer_payout = writer_payout;
    env.storage().persistent().set(&key, &pos);
    bump_until(env, &key, pos.expiry);
    for id in legs.iter() {
        let k = DataKey::OpenInterest(id);
        let oi: i128 = env.storage().persistent().get(&k).unwrap_or(0);
        env.storage().persistent().set(&k, &(oi - pos.size).max(0));
    }
    for (party, amount) in [(&pos.holder, holder_payout), (&pos.writer, writer_payout)] {
        match &to {
            Some(to) if to.address() == *party => {
                if amount > 0 {
                    TokenClient::new(env, &pos.collateral_token).transfer(
                        &env.current_contract_address(),
                        to,
                        &amount,
                    );
                }
                MuxedPayout {
                    position_id,
                    owner: party.clone(),
                    muxed_id: to.id(),
                    amount,
                    token: pos.collateral_token.clone(),
                }
                .publish(env);
            }
            _ => pay(env, &pos.collateral_token, party, &pos.maker, amount)?,
        }
    }
    Claimed {
        position_id,
        holder: pos.holder,
        holder_payout,
        writer: pos.writer,
        writer_payout,
        token: pos.collateral_token,
    }
    .publish(env);
    Ok((holder_payout, writer_payout))
}

#[contract]
pub struct Market;

#[contractimpl]
impl Market {
    pub fn __constructor(env: Env, admin: Address, config: MarketConfig) {
        if let Err(e) = validate_config(&config) {
            panic_with_error!(&env, e);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Config, &config);
    }

    // ------------------------------------------------------------- admin

    pub fn set_config(env: Env, config: MarketConfig) -> Result<(), Error> {
        admin(&env).require_auth();
        validate_config(&config)?;
        env.storage().instance().set(&DataKey::Config, &config);
        Ok(())
    }

    pub fn set_params(
        env: Env,
        underlying: Underlying,
        params: UnderlyingParams,
    ) -> Result<(), Error> {
        admin(&env).require_auth();
        if params.strike_tick <= 0
            || params.min_size <= 0
            || params.max_size_per_fill < params.min_size
            || params.max_oi_per_series < params.max_size_per_fill
        {
            return Err(Error::InvalidConfig);
        }
        env.storage()
            .instance()
            .set(&DataKey::Params(underlying), &params);
        Ok(())
    }

    /// Pause new listings and fills. Settlement and claims always stay open.
    pub fn set_paused(env: Env, paused: bool) {
        admin(&env).require_auth();
        env.storage().instance().set(&DataKey::Paused, &paused);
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

    /// Register (or rotate) a market maker's quote-signing ed25519 key.
    /// On a self-registered maker it becomes admin-registered: its bond goes
    /// back to its vault and its on-chain URL is cleared.
    pub fn register_maker(env: Env, maker: Address, pubkey: BytesN<32>) -> Result<(), Error> {
        admin(&env).require_auth();
        env.storage()
            .persistent()
            .remove(&DataKey::MakerBanned(maker.clone()));
        let open = DataKey::OpenMaker(maker.clone());
        if env.storage().persistent().has(&open) {
            env.storage().persistent().remove(&open);
            release_bond(&env, &maker)?;
            MakerLeft {
                maker: maker.clone(),
                banned: false,
            }
            .publish(&env);
        }
        env.storage()
            .persistent()
            .set(&DataKey::Maker(maker.clone()), &pubkey);
        bump_balance(&env, &DataKey::Maker(maker.clone()));
        MakerRegistered {
            maker,
            pubkey,
            active: true,
        }
        .publish(&env);
        Ok(())
    }

    /// Safety action: unregister a maker. A maker removed this way cannot
    /// `join_as_maker` (or deposit) again: only the admin can re-register it.
    /// Its vault, open positions, settlement and claims are untouched.
    pub fn remove_maker(env: Env, maker: Address) -> Result<(), Error> {
        admin(&env).require_auth();
        let key = DataKey::Maker(maker.clone());
        let ban = DataKey::MakerBanned(maker.clone());
        env.storage().persistent().set(&ban, &true);
        bump_balance(&env, &ban);
        let open = DataKey::OpenMaker(maker.clone());
        if env.storage().persistent().has(&open) {
            env.storage().persistent().remove(&open);
            release_bond(&env, &maker)?;
            MakerLeft {
                maker: maker.clone(),
                banned: true,
            }
            .publish(&env);
        }
        if let Some(pubkey) = env.storage().persistent().get::<_, BytesN<32>>(&key) {
            env.storage().persistent().remove(&key);
            MakerRegistered {
                maker,
                pubkey,
                active: false,
            }
            .publish(&env);
        }
        Ok(())
    }

    /// Open registration: a maker registers (or rotates) its own quote key and
    /// RFQ URL. Signed by the maker. The first join moves [`MAKER_MIN_USDC`]
    /// from its vault into its bond (deposit first); a rotation keeps the bond.
    /// Cannot touch an admin-registered maker or a maker the admin removed.
    pub fn join_as_maker(
        env: Env,
        maker: Address,
        quote_key: BytesN<32>,
        rfq_url: String,
    ) -> Result<(), Error> {
        ensure_not_paused(&env)?;
        maker.require_auth();
        let st = env.storage().persistent();
        if st.has(&DataKey::MakerBanned(maker.clone())) {
            return Err(Error::MakerBanned);
        }
        let open = DataKey::OpenMaker(maker.clone());
        let key = DataKey::Maker(maker.clone());
        if st.has(&key) && !st.has(&open) {
            return Err(Error::AlreadyMaker);
        }
        if !valid_url(&rfq_url) {
            return Err(Error::InvalidUrl);
        }
        let bond = DataKey::MakerBond(maker.clone());
        if !st.has(&bond) {
            let usdc = config(&env).usdc;
            if balance_of(&env, &maker, &usdc) < MAKER_MIN_USDC {
                return Err(Error::MakerBondTooLow);
            }
            let bal = add_balance(&env, &maker, &usdc, -MAKER_MIN_USDC)?;
            st.set(&bond, &MAKER_MIN_USDC);
            MakerFunds {
                maker: maker.clone(),
                token: usdc,
                delta: -MAKER_MIN_USDC,
                balance: bal,
            }
            .publish(&env);
        }
        bump_balance(&env, &bond);
        st.set(&key, &quote_key);
        st.set(&open, &rfq_url);
        bump_balance(&env, &key);
        bump_balance(&env, &open);
        MakerRegistered {
            maker: maker.clone(),
            pubkey: quote_key.clone(),
            active: true,
        }
        .publish(&env);
        MakerJoined {
            maker,
            pubkey: quote_key,
            rfq_url,
        }
        .publish(&env);
        Ok(())
    }

    /// A self-registered maker unregisters. Its bond goes back to its vault,
    /// which stays withdrawable; its positions settle and pay as usual.
    pub fn leave_as_maker(env: Env, maker: Address) -> Result<(), Error> {
        maker.require_auth();
        let st = env.storage().persistent();
        let open = DataKey::OpenMaker(maker.clone());
        if !st.has(&open) {
            return Err(Error::UnknownMaker);
        }
        let key = DataKey::Maker(maker.clone());
        let pubkey: BytesN<32> = st.get(&key).ok_or(Error::UnknownMaker)?;
        st.remove(&open);
        st.remove(&key);
        release_bond(&env, &maker)?;
        MakerRegistered {
            maker: maker.clone(),
            pubkey,
            active: false,
        }
        .publish(&env);
        MakerLeft {
            maker,
            banned: false,
        }
        .publish(&env);
        Ok(())
    }

    /// The RFQ URL of a self-registered maker (None for admin-registered ones).
    pub fn maker_url(env: Env, maker: Address) -> Option<String> {
        env.storage().persistent().get(&DataKey::OpenMaker(maker))
    }

    /// A self-registered maker's bond in USDC (0 when it has none).
    pub fn maker_bond(env: Env, maker: Address) -> i128 {
        env.storage().persistent().get(&DataKey::MakerBond(maker)).unwrap_or(0)
    }

    /// Gross size opened on a series by all self-registered makers, and by
    /// `maker` alone when given (counts only go up).
    pub fn open_maker_oi(env: Env, series_id: u32, maker: Option<Address>) -> i128 {
        let key = match maker {
            Some(m) => DataKey::OpenMakerOi(series_id, m),
            None => DataKey::OpenMakersOi(series_id),
        };
        env.storage().persistent().get(&key).unwrap_or(0)
    }

    /// Grid-exempt series for end-to-end tests on testnet. **TEST MODE**:
    /// admin-only, flagged `test: true` in storage and events.
    pub fn list_test_series(
        env: Env,
        underlying: Underlying,
        kind: OptionKind,
        strike: i128,
        expiry: u64,
    ) -> Result<u32, Error> {
        admin(&env).require_auth();
        params(&env, underlying)?;
        if strike <= 0 || expiry <= env.ledger().timestamp() + config(&env).fill_cutoff_secs {
            return Err(Error::ExpiryOutOfRange);
        }
        Ok(Self::insert_series(
            &env, underlying, kind, strike, expiry, true,
        ))
    }

    // ----------------------------------------------------------- listing

    /// List a series on the grid. Permissionless and idempotent.
    pub fn list_series(
        env: Env,
        underlying: Underlying,
        kind: OptionKind,
        strike: i128,
        expiry: u64,
    ) -> Result<u32, Error> {
        ensure_not_paused(&env)?;
        let cfg = config(&env);
        let p = params(&env, underlying)?;
        let now = env.ledger().timestamp();
        if expiry % DAY_SECS != cfg.expiry_time_of_day_secs {
            return Err(Error::OffGrid);
        }
        if expiry < now + cfg.min_time_to_expiry_secs || expiry > now + cfg.max_horizon_secs {
            return Err(Error::ExpiryOutOfRange);
        }
        if strike <= 0 || strike % p.strike_tick != 0 {
            return Err(Error::OffGrid);
        }
        if let Some(id) = env
            .storage()
            .persistent()
            .get(&DataKey::SeriesIndex(underlying, kind, strike, expiry))
        {
            return Ok(id);
        }
        let spot = OracleGuardClient::new(&env, &cfg.oracle_guard).spot(&underlying)
            / PRICE_TO_AMOUNT_DIVISOR;
        if strike.checked_mul(2).ok_or(Error::Overflow)? < spot
            || strike > spot.checked_mul(2).ok_or(Error::Overflow)?
        {
            return Err(Error::StrikeOutOfBand);
        }
        Ok(Self::insert_series(
            &env, underlying, kind, strike, expiry, false,
        ))
    }

    // --------------------------------------------------------- makers

    pub fn maker_deposit(
        env: Env,
        maker: Address,
        token: Address,
        amount: i128,
    ) -> Result<i128, Error> {
        maker.require_auth();
        let cfg = config(&env);
        if token != cfg.usdc && token != cfg.xlm {
            return Err(Error::UnsupportedToken);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        // a would-be maker deposits before `join_as_maker`; a banned one cannot
        if env
            .storage()
            .persistent()
            .has(&DataKey::MakerBanned(maker.clone()))
        {
            return Err(Error::MakerBanned);
        }
        transfer(
            &env,
            &token,
            &maker,
            &env.current_contract_address(),
            amount,
        );
        let bal = add_balance(&env, &maker, &token, amount)?;
        MakerFunds {
            maker,
            token,
            delta: amount,
            balance: bal,
        }
        .publish(&env);
        Ok(bal)
    }

    pub fn maker_withdraw(
        env: Env,
        maker: Address,
        token: Address,
        amount: i128,
    ) -> Result<i128, Error> {
        maker.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let bal = add_balance(&env, &maker, &token, -amount)?;
        // the bond is not in the vault: everything here is withdrawable
        transfer(
            &env,
            &token,
            &env.current_contract_address(),
            &maker,
            amount,
        );
        MakerFunds {
            maker,
            token,
            delta: -amount,
            balance: bal,
        }
        .publish(&env);
        Ok(bal)
    }

    // ------------------------------------------------------------- RFQ

    /// Digest the maker signs: `sha256("ombrelle.quote.v1" ‖ network_id ‖
    /// XDR(market address) ‖ XDR(quote))`. Binding the network and this
    /// contract prevents cross-network and cross-deployment replay.
    pub fn quote_digest(env: Env, quote: Quote) -> BytesN<32> {
        let mut b = Bytes::from_slice(&env, QUOTE_DOMAIN);
        b.append(&Bytes::from_array(
            &env,
            &env.ledger().network_id().to_array(),
        ));
        b.append(&env.current_contract_address().to_xdr(&env));
        b.append(&quote.to_xdr(&env));
        env.crypto().sha256(&b).into()
    }

    /// Fill a signed quote. Atomically: verify, move premium and collateral,
    /// record the position. Returns the position id.
    pub fn fill_rfq(
        env: Env,
        taker: Address,
        quote: Quote,
        signature: BytesN<64>,
    ) -> Result<u64, Error> {
        ensure_not_paused(&env)?;
        taker.require_auth();
        let cfg = config(&env);
        let now = env.ledger().timestamp();

        // quote validity
        if now > quote.valid_until {
            return Err(Error::QuoteExpired);
        }
        if quote.valid_until > now + cfg.max_quote_ttl_secs {
            return Err(Error::QuoteTtlTooLong);
        }
        if let Some(t) = &quote.taker {
            if *t != taker {
                return Err(Error::WrongTaker);
            }
        }
        if quote.maker == taker {
            return Err(Error::SelfTrade);
        }
        if quote.premium < 0 {
            return Err(Error::InvalidAmount);
        }
        let pubkey: BytesN<32> = env
            .storage()
            .persistent()
            .get(&DataKey::Maker(quote.maker.clone()))
            .ok_or(Error::UnknownMaker)?;
        let digest = Self::quote_digest(env.clone(), quote.clone());
        // panics (host error) on an invalid signature
        env.crypto().ed25519_verify(
            &pubkey,
            &Bytes::from_array(&env, &digest.to_array()),
            &signature,
        );
        let nonce_key = DataKey::Nonce(quote.maker.clone(), quote.nonce);
        if env.storage().temporary().has(&nonce_key) {
            return Err(Error::NonceUsed);
        }
        env.storage().temporary().set(&nonce_key, &true);
        // the nonce must outlive the quote: >= its remaining validity + margin
        let ttl = ((quote.valid_until - now) / LEDGER_SECS) as u32 + DAY_LEDGERS;
        env.storage().temporary().extend_ttl(&nonce_key, ttl, ttl);

        if matches!(quote.side, Side::TakerSellsLong | Side::TakerBuysBack) {
            tokens::secondary_fill(&env, &cfg, &taker, &quote)?;
            return Ok(0);
        }

        // instrument, caps, collateral
        let (payoff, token, s, legs) = resolve(&env, &cfg, &quote.instrument)?;
        if s.underlying != quote.underlying || s.expiry != quote.expiry {
            return Err(Error::InvalidInstrument);
        }
        if now + cfg.fill_cutoff_secs >= s.expiry {
            return Err(Error::SeriesClosed);
        }
        let p = params(&env, s.underlying)?;
        if quote.size < p.min_size || quote.size > p.max_size_per_fill {
            return Err(Error::SizeOutOfRange);
        }
        for id in legs.iter() {
            let key = DataKey::OpenInterest(id);
            let oi: i128 = env.storage().persistent().get(&key).unwrap_or(0);
            let new_oi = oi.checked_add(quote.size).ok_or(Error::Overflow)?;
            if new_oi > p.max_oi_per_series {
                return Err(Error::CapExceeded);
            }
            env.storage().persistent().set(&key, &new_oi);
            bump_until(&env, &key, s.expiry);
        }
        charge_open_share(&env, &quote.maker, &legs, quote.size, p.max_oi_per_series, s.expiry)?;
        let collateral = payoff.collateral(quote.size).ok_or(Error::Overflow)?;

        // funds: maker side is debited first (fails cleanly if short)
        let this = env.current_contract_address();
        let (holder, writer) = match quote.side {
            Side::TakerBuys => {
                let bal = add_balance(&env, &quote.maker, &token, -collateral)?;
                MakerFunds {
                    maker: quote.maker.clone(),
                    token: token.clone(),
                    delta: -collateral,
                    balance: bal,
                }
                .publish(&env);
                transfer(&env, &cfg.usdc, &taker, &this, quote.premium);
                let bal = add_balance(&env, &quote.maker, &cfg.usdc, quote.premium)?;
                if quote.premium > 0 {
                    MakerFunds {
                        maker: quote.maker.clone(),
                        token: cfg.usdc.clone(),
                        delta: quote.premium,
                        balance: bal,
                    }
                    .publish(&env);
                }
                (taker.clone(), quote.maker.clone())
            }
            // secondary sides returned above
            Side::TakerSellsLong | Side::TakerBuysBack => return Err(Error::InvalidInstrument),
            Side::TakerSells => {
                let bal = add_balance(&env, &quote.maker, &cfg.usdc, -quote.premium)?;
                if quote.premium > 0 {
                    MakerFunds {
                        maker: quote.maker.clone(),
                        token: cfg.usdc.clone(),
                        delta: -quote.premium,
                        balance: bal,
                    }
                    .publish(&env);
                }
                transfer(&env, &token, &taker, &this, collateral);
                transfer(&env, &cfg.usdc, &this, &taker, quote.premium);
                (quote.maker.clone(), taker.clone())
            }
        };

        let id = next_id(&env, &DataKey::NextPosition);
        let pos = Position {
            id,
            instrument: quote.instrument.clone(),
            underlying: s.underlying,
            expiry: s.expiry,
            size: quote.size,
            premium: quote.premium,
            holder,
            writer,
            maker: quote.maker.clone(),
            collateral_token: token.clone(),
            collateral,
            status: if tokens::enabled(&env) {
                PositionStatus::Tokenized
            } else {
                PositionStatus::Open
            },
            holder_payout: 0,
            writer_payout: 0,
            opened_at: now,
        };
        let key = DataKey::Position(id);
        env.storage().persistent().set(&key, &pos);
        bump_until(&env, &key, s.expiry);
        // append to the last page of this expiry's position list
        let mut pages = positions_pages(&env, s.underlying, s.expiry);
        let mut list_key = positions_page_key(s.underlying, s.expiry, pages - 1);
        let mut list: Vec<u64> = env
            .storage()
            .persistent()
            .get(&list_key)
            .unwrap_or(Vec::new(&env));
        if list.len() >= POSITIONS_PAGE {
            list_key = positions_page_key(s.underlying, s.expiry, pages);
            list = Vec::new(&env);
            pages += 1;
            let pk = DataKey::ExpiryPositionsPages(s.underlying, s.expiry);
            env.storage().persistent().set(&pk, &pages);
            bump_until(&env, &pk, s.expiry);
        }
        list.push_back(id);
        env.storage().persistent().set(&list_key, &list);
        bump_until(&env, &list_key, s.expiry);

        Filled {
            position_id: id,
            maker: quote.maker,
            taker,
            instrument: quote.instrument,
            side: quote.side,
            size: quote.size,
            premium: quote.premium,
            collateral_token: token,
            collateral,
            nonce: quote.nonce,
        }
        .publish(&env);
        if pos.status == PositionStatus::Tokenized {
            tokens::mint_position(&env, &cfg, &pos, false)?;
        }
        Ok(id)
    }

    // --------------------------------------------------- option tokens

    /// Enable option tokens: `wasm_hash` is the uploaded `option_token` WASM.
    /// From then on every fill mints LONG/SHORT tokens (admin).
    pub fn set_token_wasm(env: Env, wasm_hash: BytesN<32>) {
        admin(&env).require_auth();
        env.storage().instance().set(&DataKey::TokenWasm, &wasm_hash);
    }

    pub fn token_wasm(env: Env) -> Option<BytesN<32>> {
        env.storage().instance().get(&DataKey::TokenWasm)
    }

    /// The instrument's tokens and collateral pool, if tokenised.
    pub fn token_pool(env: Env, instrument: Instrument) -> Option<TokenPool> {
        tokens::load_pool(&env, &instrument).ok()
    }

    /// Convert an open position into tokens: LONG to its holder, SHORT to its
    /// writer, collateral into the instrument's pool. Permissionless (the
    /// keeper migrates every open position once): value goes to the same
    /// parties and the position can no longer be claimed, only redeemed.
    pub fn tokenize_position(env: Env, position_id: u64) -> Result<(), Error> {
        let key = DataKey::Position(position_id);
        let mut pos: Position = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::UnknownPosition)?;
        match pos.status {
            PositionStatus::Open => {}
            PositionStatus::Claimed => return Err(Error::AlreadyClaimed),
            PositionStatus::Tokenized => return Err(Error::PositionTokenized),
        }
        if env.ledger().timestamp() >= pos.expiry {
            return Err(Error::SeriesClosed);
        }
        pos.status = PositionStatus::Tokenized;
        env.storage().persistent().set(&key, &pos);
        bump_until(&env, &key, pos.expiry);
        tokens::mint_position(&env, &config(&env), &pos, true)
    }

    /// Redeem `amount` LONG after settlement; pays `to`, an address of the
    /// holder's own (a muxed `M...`/`W...` address allowed, CAP-84).
    pub fn redeem_long(
        env: Env,
        holder: Address,
        instrument: Instrument,
        amount: i128,
        to: MuxedAddress,
    ) -> Result<i128, Error> {
        tokens::redeem(&env, &holder, &instrument, Leg::Long, amount, &to)
    }

    /// Redeem `amount` SHORT after settlement (collateral minus payoff).
    pub fn redeem_short(
        env: Env,
        holder: Address,
        instrument: Instrument,
        amount: i128,
        to: MuxedAddress,
    ) -> Result<i128, Error> {
        tokens::redeem(&env, &holder, &instrument, Leg::Short, amount, &to)
    }

    /// Burn `amount` LONG + `amount` SHORT and get their collateral back:
    /// immediately before settlement, LONG + SHORT value after.
    pub fn redeem_pair(
        env: Env,
        holder: Address,
        instrument: Instrument,
        amount: i128,
        to: MuxedAddress,
    ) -> Result<i128, Error> {
        tokens::redeem(&env, &holder, &instrument, Leg::Pair, amount, &to)
    }

    /// After settlement, redeem all of `holder`'s LONG and SHORT of
    /// `instrument`. Permissionless (keeper): pays the holder itself, or its
    /// vault when the holder is a registered maker. Returns (long, short) payouts.
    pub fn redeem_for(env: Env, holder: Address, instrument: Instrument) -> Result<(i128, i128), Error> {
        tokens::redeem_for(&env, &holder, &instrument)
    }

    /// Keep tokenised instruments' pools alive (keeper). The token contracts'
    /// instances and code are extended by the keeper with ExtendFootprintTTL.
    pub fn extend_token_ttl(env: Env, instruments: Vec<Instrument>) {
        for ins in instruments.iter() {
            if let Ok(pool) = tokens::load_pool(&env, &ins) {
                let k = DataKey::Tokens(ins.clone());
                bump_until(&env, &k, pool.expiry);
            }
        }
    }

    // ------------------------------------------------------- settlement

    /// Settle every series of `(underlying, expiry)` from oracle_guard.
    /// Permissionless; idempotent. Propagates oracle_guard errors (e.g.
    /// `FixingUnavailable` = delayed settlement, retry later).
    pub fn settle_expiry(
        env: Env,
        underlying: Underlying,
        expiry: u64,
    ) -> Result<ExpirySettlement, Error> {
        let key = DataKey::Settled(underlying, expiry);
        if let Some(s) = env.storage().persistent().get(&key) {
            return Ok(s);
        }
        if env.ledger().timestamp() < expiry {
            return Err(Error::NotExpired);
        }
        let g =
            OracleGuardClient::new(&env, &config(&env).oracle_guard).finalize(&underlying, &expiry);
        let rec = ExpirySettlement {
            price: g.price / PRICE_TO_AMOUNT_DIVISOR,
            price_14: g.price,
            rule: g.rule,
            settled_at: env.ledger().timestamp(),
        };
        env.storage().persistent().set(&key, &rec);
        bump_until(&env, &key, expiry);
        ExpirySettled {
            underlying,
            expiry,
            price: rec.price,
            rule: rec.rule,
        }
        .publish(&env);
        Ok(rec)
    }

    pub fn settle_series(env: Env, series_id: u32) -> Result<ExpirySettlement, Error> {
        let s = load_series(&env, series_id)?;
        Self::settle_expiry(env, s.underlying, s.expiry)
    }

    /// Pay out a position after settlement. Permissionless (the keeper claims
    /// for everyone); funds always go to the holder / writer, never the caller.
    pub fn claim(env: Env, position_id: u64) -> Result<(i128, i128), Error> {
        claim_impl(&env, position_id, None)
    }

    /// Same as `claim`, but the caller's own payout goes to `to`, which may be
    /// a muxed address (`W...` contract + id, or `M...`, CAP-84), so a
    /// custodial account can credit the client `id` like any other deposit.
    /// `to.address()` must be the position's holder or writer (not the maker)
    /// and must authorize: a payout can never be redirected to someone else.
    /// The other party is paid exactly as by `claim`. `to` is never stored.
    pub fn claim_to(env: Env, position_id: u64, to: MuxedAddress) -> Result<(i128, i128), Error> {
        claim_impl(&env, position_id, Some(to))
    }

    /// Keep series, positions and settlement records alive (keeper, daily).
    pub fn extend_ttl(env: Env, series_ids: Vec<u32>, position_ids: Vec<u64>) {
        for id in series_ids.iter() {
            if let Some(s) = env
                .storage()
                .persistent()
                .get::<_, Series>(&DataKey::Series(id))
            {
                let pages = positions_pages(&env, s.underlying, s.expiry);
                for p in 1..pages {
                    bump_until(&env, &positions_page_key(s.underlying, s.expiry, p), s.expiry);
                }
                for k in [
                    DataKey::Series(id),
                    DataKey::ExpirySeries(s.underlying, s.expiry),
                    DataKey::ExpiryPositions(s.underlying, s.expiry),
                    DataKey::ExpiryPositionsPages(s.underlying, s.expiry),
                    DataKey::Settled(s.underlying, s.expiry),
                    DataKey::OpenInterest(id),
                    DataKey::SeriesIndex(s.underlying, s.kind, s.strike, s.expiry),
                ] {
                    if env.storage().persistent().has(&k) {
                        bump_until(&env, &k, s.expiry);
                    }
                }
            }
        }
        for id in position_ids.iter() {
            let k = DataKey::Position(id);
            if let Some(p) = env.storage().persistent().get::<_, Position>(&k) {
                bump_until(&env, &k, p.expiry);
            }
        }
    }

    // ------------------------------------------------------------ views

    pub fn admin(env: Env) -> Address {
        admin(&env)
    }
    pub fn config(env: Env) -> MarketConfig {
        config(&env)
    }
    pub fn params(env: Env, underlying: Underlying) -> Result<UnderlyingParams, Error> {
        params(&env, underlying)
    }
    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }
    pub fn series(env: Env, id: u32) -> Result<Series, Error> {
        load_series(&env, id)
    }
    pub fn expiry_series(env: Env, underlying: Underlying, expiry: u64) -> Vec<u32> {
        env.storage()
            .persistent()
            .get(&DataKey::ExpirySeries(underlying, expiry))
            .unwrap_or(Vec::new(&env))
    }
    /// Every position id of `(underlying, expiry)`, all pages concatenated.
    pub fn expiry_positions(env: Env, underlying: Underlying, expiry: u64) -> Vec<u64> {
        let mut out = Vec::new(&env);
        for p in 0..positions_pages(&env, underlying, expiry) {
            out.append(&Self::expiry_positions_page(env.clone(), underlying, expiry, p));
        }
        out
    }
    /// One page (≤ 200 ids) of `(underlying, expiry)`'s position ids, and the page count.
    pub fn expiry_positions_page(env: Env, underlying: Underlying, expiry: u64, page: u32) -> Vec<u64> {
        env.storage()
            .persistent()
            .get(&positions_page_key(underlying, expiry, page))
            .unwrap_or(Vec::new(&env))
    }
    pub fn expiry_positions_pages(env: Env, underlying: Underlying, expiry: u64) -> u32 {
        positions_pages(&env, underlying, expiry)
    }
    pub fn position(env: Env, id: u64) -> Result<Position, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Position(id))
            .ok_or(Error::UnknownPosition)
    }
    pub fn open_interest(env: Env, series_id: u32) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::OpenInterest(series_id))
            .unwrap_or(0)
    }
    pub fn settlement(env: Env, underlying: Underlying, expiry: u64) -> Option<ExpirySettlement> {
        env.storage()
            .persistent()
            .get(&DataKey::Settled(underlying, expiry))
    }
    pub fn maker_key(env: Env, maker: Address) -> Option<BytesN<32>> {
        env.storage().persistent().get(&DataKey::Maker(maker))
    }
    pub fn maker_balance(env: Env, maker: Address, token: Address) -> i128 {
        balance_of(&env, &maker, &token)
    }
    pub fn nonce_used(env: Env, maker: Address, nonce: u64) -> bool {
        env.storage().temporary().has(&DataKey::Nonce(maker, nonce))
    }
}

impl Market {
    fn insert_series(
        env: &Env,
        u: Underlying,
        kind: OptionKind,
        strike: i128,
        expiry: u64,
        test: bool,
    ) -> u32 {
        let idx = DataKey::SeriesIndex(u, kind, strike, expiry);
        if let Some(id) = env.storage().persistent().get(&idx) {
            return id;
        }
        let id = next_id(env, &DataKey::NextSeries) as u32;
        let s = Series {
            id,
            underlying: u,
            kind,
            strike,
            expiry,
            test,
        };
        env.storage().persistent().set(&DataKey::Series(id), &s);
        env.storage().persistent().set(&idx, &id);
        let ek = DataKey::ExpirySeries(u, expiry);
        let mut ids: Vec<u32> = env.storage().persistent().get(&ek).unwrap_or(Vec::new(env));
        ids.push_back(id);
        env.storage().persistent().set(&ek, &ids);
        for k in [DataKey::Series(id), idx, ek] {
            bump_until(env, &k, expiry);
        }
        SeriesListed {
            id,
            underlying: u,
            kind,
            strike,
            expiry,
            test,
        }
        .publish(env);
        id
    }
}
