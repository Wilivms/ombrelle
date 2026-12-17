//! # MarketLimitsPolicy (rule A)
//!
//! An OpenZeppelin smart-account policy for a context rule
//! `CallContract(market)` whose signer is the protection agent's key. The
//! agent can then call `fill_rfq` on the Ombrelle market for the user's
//! account, but only within limits the user signed once:
//!
//! * only `fill_rfq`, and only with `taker == the smart account`;
//! * only the allowed (instrument, side) combinations, e.g. "buy puts" or
//!   "sell covered calls";
//! * only the allowed underlyings, with a size cap per fill and per period;
//! * premium paid capped per fill and per period (rolling window, ledgers);
//! * option expiry no later than `max_expiry` (the policy end date).
//!
//! The quote's `underlying` and `expiry` are checked against the series by
//! the market itself, so the policy can rely on them without calling back into
//! the market (Soroban forbids re-entry during auth).
//!
//! USDC/XLM leaving the account during the fill is a separate auth context on
//! the token contract, covered by `TransferToPolicy` (rule B).
#![no_std]

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    Env, Symbol, TryFromVal, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

#[cfg(test)]
mod test;

// ---------------------------------------------------- market types (mirror)
// Field names and variants must match contracts/market exactly: a contracttype
// struct is encoded as a map keyed by field name, enums by variant name/value.

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Underlying {
    Xlm = 0,
    Btc = 1,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Side {
    TakerBuys = 0,
    TakerSells = 1,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Instrument {
    Put(u32),
    CoveredCall(u32),
    CallSpread(u32, u32),
    PutSpread(u32, u32),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    pub maker: Address,
    pub instrument: Instrument,
    pub side: Side,
    pub size: i128,
    pub premium: i128,
    pub valid_until: u64,
    pub nonce: u64,
    pub taker: Option<Address>,
    pub underlying: Underlying,
    pub expiry: u64,
}

// ------------------------------------------------------------- parameters

/// Bit index of a trade type in `AgentLimits::allowed_trades`:
/// `instrument * 2 + side`, instrument Put=0, CoveredCall=1, CallSpread=2,
/// PutSpread=3; side TakerBuys=0, TakerSells=1.
pub const BUY_PUT: u32 = 1 << 0;
pub const SELL_PUT: u32 = 1 << 1;
pub const BUY_COVERED_CALL: u32 = 1 << 2;
pub const SELL_COVERED_CALL: u32 = 1 << 3;
pub const BUY_CALL_SPREAD: u32 = 1 << 4;
pub const SELL_CALL_SPREAD: u32 = 1 << 5;
pub const BUY_PUT_SPREAD: u32 = 1 << 6;
pub const SELL_PUT_SPREAD: u32 = 1 << 7;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetLimit {
    /// 0 = XLM, 1 = BTC
    pub underlying: u32,
    /// underlying units, 7 dp
    pub max_size_per_fill: i128,
    pub max_size_per_period: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentLimits {
    /// bitmask of allowed (instrument, side), see BUY_PUT etc.
    pub allowed_trades: u32,
    pub assets: Vec<AssetLimit>,
    /// USDC 7 dp, premium paid by the account (buys only)
    pub max_premium_per_fill: i128,
    pub max_premium_per_period: i128,
    /// rolling window length in ledgers (~5 s each)
    pub period_ledgers: u32,
    /// unix seconds: options must expire no later than this
    pub max_expiry: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Entry {
    pub ledger: u32,
    pub underlying: u32,
    pub size: i128,
    pub premium: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct State {
    pub limits: AgentLimits,
    pub history: Vec<Entry>,
}

#[contracttype]
pub enum DataKey {
    State(Address, u32),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PolicyError {
    NotInstalled = 1,
    AlreadyInstalled = 2,
    OnlyCallContract = 3,
    InvalidLimits = 4,
    NoSigner = 5,
    FunctionNotAllowed = 6,
    BadArguments = 7,
    WrongTaker = 8,
    TradeNotAllowed = 9,
    AssetNotAllowed = 10,
    SizePerFillExceeded = 11,
    SizePerPeriodExceeded = 12,
    PremiumPerFillExceeded = 13,
    PremiumPerPeriodExceeded = 14,
    ExpiryTooLate = 15,
    HistoryFull = 16,
}

#[contractevent(topics = ["limits_installed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LimitsInstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub limits: AgentLimits,
}

#[contractevent(topics = ["limits_enforced"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LimitsEnforced {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub underlying: u32,
    pub size: i128,
    pub premium: i128,
    pub size_in_period: i128,
    pub premium_in_period: i128,
}

#[contractevent(topics = ["limits_uninstalled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LimitsUninstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
}

const MAX_HISTORY: u32 = 200;
const TTL_THRESHOLD: u32 = 30 * 17_280;
const TTL_EXTEND: u32 = 120 * 17_280;

fn load(e: &Env, account: &Address, rule: u32) -> State {
    e.storage()
        .persistent()
        .get(&DataKey::State(account.clone(), rule))
        .unwrap_or_else(|| panic_with_error!(e, PolicyError::NotInstalled))
}

fn save(e: &Env, account: &Address, rule: u32, s: &State) {
    let k = DataKey::State(account.clone(), rule);
    e.storage().persistent().set(&k, s);
    e.storage()
        .persistent()
        .extend_ttl(&k, TTL_THRESHOLD, TTL_EXTEND);
}

fn validate(e: &Env, l: &AgentLimits) {
    let ok = l.allowed_trades != 0
        && l.allowed_trades < (1 << 8)
        && !l.assets.is_empty()
        && l.max_premium_per_fill >= 0
        && l.max_premium_per_period >= l.max_premium_per_fill
        && l.period_ledgers > 0
        && l.assets.iter().all(|a| {
            a.underlying <= 1
                && a.max_size_per_fill > 0
                && a.max_size_per_period >= a.max_size_per_fill
        });
    if !ok {
        panic_with_error!(e, PolicyError::InvalidLimits)
    }
}

fn trade_bit(q: &Quote) -> u32 {
    let instrument = match q.instrument {
        Instrument::Put(_) => 0,
        Instrument::CoveredCall(_) => 1,
        Instrument::CallSpread(_, _) => 2,
        Instrument::PutSpread(_, _) => 3,
    };
    1 << (instrument * 2 + q.side as u32)
}

/// Pure check + new state. Panics with a PolicyError when the fill is not allowed.
pub fn check(
    e: &Env,
    mut s: State,
    account: &Address,
    fn_name: &Symbol,
    args: &Vec<soroban_sdk::Val>,
) -> (State, Entry) {
    if *fn_name != Symbol::new(e, "fill_rfq") {
        panic_with_error!(e, PolicyError::FunctionNotAllowed)
    }
    if args.len() != 3 {
        panic_with_error!(e, PolicyError::BadArguments)
    }
    let taker = Address::try_from_val(e, &args.get_unchecked(0))
        .unwrap_or_else(|_| panic_with_error!(e, PolicyError::BadArguments));
    let q = Quote::try_from_val(e, &args.get_unchecked(1))
        .unwrap_or_else(|_| panic_with_error!(e, PolicyError::BadArguments));
    if taker != *account || q.taker.as_ref().is_some_and(|t| t != account) {
        panic_with_error!(e, PolicyError::WrongTaker)
    }
    let l = &s.limits;
    if l.allowed_trades & trade_bit(&q) == 0 {
        panic_with_error!(e, PolicyError::TradeNotAllowed)
    }
    let u = q.underlying as u32;
    let a = l
        .assets
        .iter()
        .find(|a| a.underlying == u)
        .unwrap_or_else(|| panic_with_error!(e, PolicyError::AssetNotAllowed));
    if q.size <= 0 || q.premium < 0 {
        panic_with_error!(e, PolicyError::BadArguments)
    }
    if q.size > a.max_size_per_fill {
        panic_with_error!(e, PolicyError::SizePerFillExceeded)
    }
    let paid = if q.side == Side::TakerBuys {
        q.premium
    } else {
        0
    };
    if paid > l.max_premium_per_fill {
        panic_with_error!(e, PolicyError::PremiumPerFillExceeded)
    }
    if q.expiry > l.max_expiry {
        panic_with_error!(e, PolicyError::ExpiryTooLate)
    }
    // rolling window
    let now = e.ledger().sequence();
    let mut kept = Vec::new(e);
    let (mut size_sum, mut prem_sum) = (0i128, 0i128);
    for x in s.history.iter() {
        if x.ledger.saturating_add(l.period_ledgers) > now {
            if x.underlying == u {
                size_sum += x.size;
            }
            prem_sum += x.premium;
            kept.push_back(x);
        }
    }
    if size_sum + q.size > a.max_size_per_period {
        panic_with_error!(e, PolicyError::SizePerPeriodExceeded)
    }
    if prem_sum + paid > l.max_premium_per_period {
        panic_with_error!(e, PolicyError::PremiumPerPeriodExceeded)
    }
    if kept.len() >= MAX_HISTORY {
        panic_with_error!(e, PolicyError::HistoryFull)
    }
    let entry = Entry {
        ledger: now,
        underlying: u,
        size: q.size,
        premium: paid,
    };
    kept.push_back(entry.clone());
    s.history = kept;
    (
        s,
        Entry {
            size: size_sum + q.size,
            premium: prem_sum + paid,
            ..entry
        },
    )
}

#[contract]
pub struct MarketLimitsPolicy;

#[contractimpl]
impl Policy for MarketLimitsPolicy {
    type AccountParams = AgentLimits;

    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        if authenticated_signers.is_empty() {
            panic_with_error!(e, PolicyError::NoSigner)
        }
        let Context::Contract(ContractContext { fn_name, args, .. }) = context else {
            panic_with_error!(e, PolicyError::FunctionNotAllowed)
        };
        let s = load(e, &smart_account, context_rule.id);
        let (s, totals) = check(e, s, &smart_account, &fn_name, &args);
        save(e, &smart_account, context_rule.id, &s);
        let last = s.history.last_unchecked();
        LimitsEnforced {
            smart_account,
            context_rule_id: context_rule.id,
            underlying: last.underlying,
            size: last.size,
            premium: last.premium,
            size_in_period: totals.size,
            premium_in_period: totals.premium,
        }
        .publish(e);
    }

    fn install(e: &Env, limits: AgentLimits, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        if !matches!(context_rule.context_type, ContextRuleType::CallContract(_)) {
            panic_with_error!(e, PolicyError::OnlyCallContract)
        }
        validate(e, &limits);
        let k = DataKey::State(smart_account.clone(), context_rule.id);
        if e.storage().persistent().has(&k) {
            panic_with_error!(e, PolicyError::AlreadyInstalled)
        }
        save(
            e,
            &smart_account,
            context_rule.id,
            &State {
                limits: limits.clone(),
                history: Vec::new(e),
            },
        );
        LimitsInstalled {
            smart_account,
            context_rule_id: context_rule.id,
            limits,
        }
        .publish(e);
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let k = DataKey::State(smart_account.clone(), context_rule.id);
        if !e.storage().persistent().has(&k) {
            panic_with_error!(e, PolicyError::NotInstalled)
        }
        e.storage().persistent().remove(&k);
        LimitsUninstalled {
            smart_account,
            context_rule_id: context_rule.id,
        }
        .publish(e);
    }
}

#[contractimpl]
impl MarketLimitsPolicy {
    /// Installed limits and current rolling-window usage, for the agent and UI.
    pub fn state(e: Env, smart_account: Address, context_rule_id: u32) -> State {
        load(&e, &smart_account, context_rule_id)
    }
}
