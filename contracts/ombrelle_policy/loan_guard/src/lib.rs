//! # LoanGuardPolicy
//!
//! An OpenZeppelin smart-account policy that lets the protection agent's key
//! repay the user's Blend loan with the put that covers it, and do nothing
//! else. The user signs one context rule: type `Default`, signer = the agent's
//! key, this policy. The rule matches every call, so this contract is the whole
//! gate: what is not listed here is refused.
//!
//! 1. **Sell the put**, `market.fill_rfq`: only the put the user named, only
//!    selling (`TakerSellsLong`), never more than `max_size` in all; only while
//!    the price is at or under `trigger_price` on the market's own oracle, read
//!    here at that moment; never for less than `min_intrinsic_bps` of
//!    `(strike - price) x size`.
//! 2. **Repay**, `pool.submit`: `from`, `spender` and `to` are the account, and
//!    the requests are `Repay` in USDC and nothing else, except
//!    `DeleteLiquidationAuction`. Blend refuses a repayment while a liquidation
//!    is open unless the same call closes it, which it accepts only if the loan
//!    is healthy again.
//! 3. **Pay for it**, `usdc.transfer` to the pool: exactly the amount the
//!    `submit` just approved, and only **money the put earned**: the premiums of
//!    the sales made under this rule, plus, once the market settled the expiry,
//!    the payout of what was not sold. The user's own USDC can't be used.
//!
//! So a stolen agent key can't take anything out, can't touch the user's money,
//! can't sell the cover while the loan is safe, and can't give it away.
//!
//! The market and the oracle may be read here only when they are not part of the
//! call being authorised (Soroban forbids re-entry): selling reads the oracle,
//! repaying reads the market. That is why the strike and expiry are signed
//! parameters; the account's owner, the site and the agent check them against
//! the series.
#![no_std]
#![allow(clippy::enum_variant_names)] // the market's own names

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, symbol_short, Address, Env, Symbol, TryFromVal, Val, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

#[cfg(test)]
mod test;

// ------------------------------------------------ other contracts' types (mirror)
// contracts/market: names and variants must match exactly.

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
    TakerSellsLong = 2,
    TakerBuysBack = 3,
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

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExpirySettlement {
    pub price: i128,
    pub price_14: i128,
    /// `SettlementRule`, an integer enum
    pub rule: u32,
    pub settled_at: u64,
}

#[allow(dead_code)]
#[contractclient(name = "MarketClient")]
pub trait Market {
    fn settlement(e: Env, underlying: Underlying, expiry: u64) -> Option<ExpirySettlement>;
}

/// `oracle_guard.spot`: USD, 14 decimals; fails when the feed is stale.
#[allow(dead_code)]
#[contractclient(name = "OracleClient")]
pub trait Oracle {
    fn spot(e: Env, underlying: Underlying) -> i128;
}

/// Blend v2's `Request` (pool/src/pool/actions.rs).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}
pub const REPAY: u32 = 5;
pub const DELETE_LIQUIDATION_AUCTION: u32 = 9;

// ------------------------------------------------------------- parameters

/// Amounts and strikes have 7 decimals; the oracle's prices have 14.
const SCALE: i128 = 10_000_000;
const PRICE_TO_7DP: i128 = 10_000_000;
const BPS: i128 = 10_000;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardParams {
    pub market: Address,
    pub oracle: Address,
    /// the Blend pool the loan is in
    pub pool: Address,
    /// the asset owed, and the one the market pays in
    pub usdc: Address,
    /// the put that covers the loan
    pub series: u32,
    pub underlying: Underlying,
    /// its strike, USD, 7 decimals
    pub strike: i128,
    /// its expiry, unix seconds
    pub expiry: u64,
    /// units of the underlying, 7 decimals: how much of the put the guard has
    pub max_size: i128,
    /// USD, 7 decimals: nothing is sold while the price is above
    pub trigger_price: i128,
    /// a sale must fetch at least this share of `(strike - price) x size`
    pub min_intrinsic_bps: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct State {
    pub params: GuardParams,
    /// units sold before expiry
    pub sold: i128,
    /// USDC those sales brought in
    pub earned: i128,
    /// USDC sent to the pool
    pub repaid: i128,
    /// what the last `submit` approved and its transfer has not used yet
    pub approved: i128,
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
    /// this policy is made for a `Default` rule
    WrongRuleType = 3,
    InvalidParams = 4,
    NoSigner = 5,
    /// not a call the guard needs
    CallNotAllowed = 6,
    BadArguments = 7,
    /// the call acts for, or pays, somebody other than the account
    NotOwnAccount = 8,
    /// not a sale of what the account holds
    SideNotAllowed = 9,
    /// not the put that covers the loan
    OptionNotAllowed = 10,
    MaxSizeExceeded = 11,
    /// the price is above the trigger: the loan is not in danger
    PriceAboveTrigger = 12,
    PremiumTooLow = 13,
    OracleUnavailable = 14,
    /// borrow, withdraw, supply, fill an auction...
    RequestNotAllowed = 15,
    NothingRepaid = 16,
    /// a transfer that no repayment asked for
    TransferNotAllowed = 17,
    /// more than the put earned: it would be the user's own money
    MoreThanEarned = 18,
}

#[contractevent(topics = ["loan_guard_installed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardInstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub params: GuardParams,
}

#[contractevent(topics = ["loan_guard_sold"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CoverSold {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub size: i128,
    pub premium: i128,
    /// USD, 7 decimals, from the oracle at that moment
    pub price: i128,
    pub sold: i128,
}

#[contractevent(topics = ["loan_guard_repaid"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LoanRepaid {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub amount: i128,
    pub repaid: i128,
    /// what the put had earned by then
    pub earned: i128,
}

#[contractevent(topics = ["loan_guard_uninstalled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardUninstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
}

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

fn arg<T: TryFromVal<Env, Val>>(e: &Env, args: &Vec<Val>, i: u32) -> T {
    args.get(i)
        .and_then(|v| T::try_from_val(e, &v).ok())
        .unwrap_or_else(|| panic_with_error!(e, PolicyError::BadArguments))
}

/// The least a sale of `size` may fetch at `price`, rounded up.
pub fn min_premium(p: &GuardParams, price: i128, size: i128) -> Option<i128> {
    let n = p
        .strike
        .checked_sub(price)?
        .max(0)
        .checked_mul(size)?
        .checked_mul(p.min_intrinsic_bps as i128)?;
    let d = SCALE * BPS;
    n.checked_add(d - 1).map(|x| x / d)
}

/// What the unsold part of the put pays once its expiry is settled; 0 before.
fn payout(e: &Env, s: &State) -> i128 {
    let p = &s.params;
    if e.ledger().timestamp() < p.expiry {
        return 0;
    }
    match MarketClient::new(e, &p.market).try_settlement(&p.underlying, &p.expiry) {
        Ok(Ok(Some(x))) => (p.strike - x.price)
            .max(0)
            .checked_mul(p.max_size - s.sold)
            .map_or(0, |v| v / SCALE),
        _ => 0,
    }
}

/// 1. `market.fill_rfq(taker, quote, signature)`
fn sell(e: &Env, s: &mut State, account: &Address, args: &Vec<Val>) -> (Quote, i128) {
    let taker: Address = arg(e, args, 0);
    let q: Quote = arg(e, args, 1);
    if taker != *account || q.taker.as_ref().is_some_and(|t| t != account) {
        panic_with_error!(e, PolicyError::NotOwnAccount)
    }
    if q.side != Side::TakerSellsLong {
        panic_with_error!(e, PolicyError::SideNotAllowed)
    }
    let p = &s.params;
    if q.instrument != Instrument::Put(p.series)
        || q.underlying != p.underlying
        || q.expiry != p.expiry
    {
        panic_with_error!(e, PolicyError::OptionNotAllowed)
    }
    if q.size <= 0 || q.premium < 0 {
        panic_with_error!(e, PolicyError::BadArguments)
    }
    if q.size > p.max_size - s.sold {
        panic_with_error!(e, PolicyError::MaxSizeExceeded)
    }
    let price = match OracleClient::new(e, &p.oracle).try_spot(&p.underlying) {
        Ok(Ok(x)) if x >= PRICE_TO_7DP => x / PRICE_TO_7DP,
        _ => panic_with_error!(e, PolicyError::OracleUnavailable),
    };
    if price > p.trigger_price {
        panic_with_error!(e, PolicyError::PriceAboveTrigger)
    }
    match min_premium(p, price, q.size) {
        Some(least) if q.premium >= least => {}
        _ => panic_with_error!(e, PolicyError::PremiumTooLow),
    }
    s.sold += q.size;
    s.earned += q.premium;
    (q, price)
}

/// 2. `pool.submit(from, spender, to, requests)`
fn repay(e: &Env, s: &mut State, account: &Address, args: &Vec<Val>) {
    for i in 0..3 {
        if arg::<Address>(e, args, i) != *account {
            panic_with_error!(e, PolicyError::NotOwnAccount)
        }
    }
    let mut amount = 0i128;
    for r in arg::<Vec<Request>>(e, args, 3).iter() {
        match r.request_type {
            REPAY if r.address == s.params.usdc => {
                if r.amount <= 0 {
                    panic_with_error!(e, PolicyError::BadArguments)
                }
                amount = amount
                    .checked_add(r.amount)
                    .unwrap_or_else(|| panic_with_error!(e, PolicyError::BadArguments));
            }
            DELETE_LIQUIDATION_AUCTION => {}
            _ => panic_with_error!(e, PolicyError::RequestNotAllowed),
        }
    }
    if amount == 0 {
        panic_with_error!(e, PolicyError::NothingRepaid)
    }
    s.approved = amount;
}

/// 3. `usdc.transfer(from, to, amount)`, made by the pool during that `submit`.
///
/// Returns the amount and what the put had earned.
fn pay(e: &Env, s: &mut State, account: &Address, args: &Vec<Val>) -> (i128, i128) {
    let amount: i128 = arg(e, args, 2);
    if arg::<Address>(e, args, 0) != *account || arg::<Address>(e, args, 1) != s.params.pool {
        panic_with_error!(e, PolicyError::NotOwnAccount)
    }
    if amount <= 0 || amount != s.approved {
        panic_with_error!(e, PolicyError::TransferNotAllowed)
    }
    let earned = s.earned + payout(e, s);
    if amount > earned - s.repaid {
        panic_with_error!(e, PolicyError::MoreThanEarned)
    }
    s.approved = 0;
    s.repaid += amount;
    (amount, earned)
}

#[contract]
pub struct LoanGuardPolicy;

#[contractimpl]
impl Policy for LoanGuardPolicy {
    type AccountParams = GuardParams;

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
        let Context::Contract(ContractContext {
            contract,
            fn_name,
            args,
        }) = context
        else {
            panic_with_error!(e, PolicyError::CallNotAllowed)
        };
        let context_rule_id = context_rule.id;
        let mut s = load(e, &smart_account, context_rule_id);
        if contract == s.params.market && fn_name == Symbol::new(e, "fill_rfq") {
            let (q, price) = sell(e, &mut s, &smart_account, &args);
            CoverSold {
                smart_account: smart_account.clone(),
                context_rule_id,
                size: q.size,
                premium: q.premium,
                price,
                sold: s.sold,
            }
            .publish(e);
        } else if contract == s.params.pool && fn_name == symbol_short!("submit") {
            repay(e, &mut s, &smart_account, &args);
        } else if contract == s.params.usdc && fn_name == symbol_short!("transfer") {
            let (amount, earned) = pay(e, &mut s, &smart_account, &args);
            LoanRepaid {
                smart_account: smart_account.clone(),
                context_rule_id,
                amount,
                repaid: s.repaid,
                earned,
            }
            .publish(e);
        } else {
            panic_with_error!(e, PolicyError::CallNotAllowed)
        }
        save(e, &smart_account, context_rule_id, &s);
    }

    fn install(e: &Env, params: GuardParams, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        if context_rule.context_type != ContextRuleType::Default {
            panic_with_error!(e, PolicyError::WrongRuleType)
        }
        let p = &params;
        let distinct = p.market != p.pool && p.market != p.usdc && p.pool != p.usdc;
        if !distinct
            || [&p.market, &p.pool, &p.usdc].contains(&&smart_account)
            || p.strike <= 0
            || p.trigger_price <= 0
            || p.max_size <= 0
            || p.min_intrinsic_bps as i128 > BPS
            || p.expiry <= e.ledger().timestamp()
        {
            panic_with_error!(e, PolicyError::InvalidParams)
        }
        let k = DataKey::State(smart_account.clone(), context_rule.id);
        if e.storage().persistent().has(&k) {
            panic_with_error!(e, PolicyError::AlreadyInstalled)
        }
        save(
            e,
            &smart_account,
            context_rule.id,
            &State {
                params: params.clone(),
                sold: 0,
                earned: 0,
                repaid: 0,
                approved: 0,
            },
        );
        GuardInstalled {
            smart_account,
            context_rule_id: context_rule.id,
            params,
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
        GuardUninstalled {
            smart_account,
            context_rule_id: context_rule.id,
        }
        .publish(e);
    }
}

#[contractimpl]
impl LoanGuardPolicy {
    /// What the user signed, and what was sold, earned and repaid so far.
    pub fn state(e: Env, smart_account: Address, context_rule_id: u32) -> State {
        load(&e, &smart_account, context_rule_id)
    }

    /// USDC the agent could still repay now: earned by the put, not used yet.
    pub fn available(e: Env, smart_account: Address, context_rule_id: u32) -> i128 {
        let s = load(&e, &smart_account, context_rule_id);
        s.earned + payout(&e, &s) - s.repaid
    }
}
