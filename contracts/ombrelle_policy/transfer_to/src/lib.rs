//! # TransferToPolicy (rule B)
//!
//! An OpenZeppelin smart-account policy for a context rule
//! `CallContract(token)` (USDC or XLM SAC). It allows only
//! `transfer(from = the smart account, to = <recipient>, amount)` with an
//! amount cap per transfer and per rolling period.
//!
//! Used with the Ombrelle market as the only recipient: when the agent fills a
//! quote, the market pulls the premium/collateral from the account, which
//! appears as this separate auth context. The OZ `spending_limit` policy is
//! not enough here, because it would let the agent transfer to any address
//! (including itself) within the limit.
#![no_std]

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    symbol_short, Address, Env, TryFromVal, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

#[cfg(test)]
mod test;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TransferLimits {
    /// the only allowed recipient (the Ombrelle market)
    pub to: Address,
    pub max_per_transfer: i128,
    pub max_per_period: i128,
    pub period_ledgers: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Spent {
    pub ledger: u32,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct State {
    pub limits: TransferLimits,
    pub history: Vec<Spent>,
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
    WrongSender = 8,
    RecipientNotAllowed = 9,
    PerTransferExceeded = 10,
    PerPeriodExceeded = 11,
    HistoryFull = 12,
}

#[contractevent(topics = ["transfer_limits_installed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Installed {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub limits: TransferLimits,
}

#[contractevent(topics = ["transfer_limits_enforced"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Enforced {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub amount: i128,
    pub spent_in_period: i128,
}

#[contractevent(topics = ["transfer_limits_uninstalled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Uninstalled {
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

/// Pure check + new state and period total. Panics when not allowed.
pub fn check(
    e: &Env,
    mut s: State,
    account: &Address,
    ctx: &ContractContext,
) -> (State, i128, i128) {
    if ctx.fn_name != symbol_short!("transfer") {
        panic_with_error!(e, PolicyError::FunctionNotAllowed)
    }
    if ctx.args.len() != 3 {
        panic_with_error!(e, PolicyError::BadArguments)
    }
    let from = Address::try_from_val(e, &ctx.args.get_unchecked(0))
        .unwrap_or_else(|_| panic_with_error!(e, PolicyError::BadArguments));
    let to = Address::try_from_val(e, &ctx.args.get_unchecked(1))
        .unwrap_or_else(|_| panic_with_error!(e, PolicyError::BadArguments));
    let amount = i128::try_from_val(e, &ctx.args.get_unchecked(2))
        .unwrap_or_else(|_| panic_with_error!(e, PolicyError::BadArguments));
    if from != *account {
        panic_with_error!(e, PolicyError::WrongSender)
    }
    if to != s.limits.to {
        panic_with_error!(e, PolicyError::RecipientNotAllowed)
    }
    if amount < 0 {
        panic_with_error!(e, PolicyError::BadArguments)
    }
    if amount > s.limits.max_per_transfer {
        panic_with_error!(e, PolicyError::PerTransferExceeded)
    }
    let now = e.ledger().sequence();
    let mut kept = Vec::new(e);
    let mut sum = 0i128;
    for x in s.history.iter() {
        if x.ledger.saturating_add(s.limits.period_ledgers) > now {
            sum += x.amount;
            kept.push_back(x);
        }
    }
    if sum + amount > s.limits.max_per_period {
        panic_with_error!(e, PolicyError::PerPeriodExceeded)
    }
    if kept.len() >= MAX_HISTORY {
        panic_with_error!(e, PolicyError::HistoryFull)
    }
    kept.push_back(Spent {
        ledger: now,
        amount,
    });
    s.history = kept;
    (s, amount, sum + amount)
}

#[contract]
pub struct TransferToPolicy;

#[contractimpl]
impl Policy for TransferToPolicy {
    type AccountParams = TransferLimits;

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
        let Context::Contract(ctx) = context else {
            panic_with_error!(e, PolicyError::FunctionNotAllowed)
        };
        let s = load(e, &smart_account, context_rule.id);
        let (s, amount, spent) = check(e, s, &smart_account, &ctx);
        save(e, &smart_account, context_rule.id, &s);
        Enforced {
            smart_account,
            context_rule_id: context_rule.id,
            amount,
            spent_in_period: spent,
        }
        .publish(e);
    }

    fn install(e: &Env, limits: TransferLimits, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        if !matches!(context_rule.context_type, ContextRuleType::CallContract(_)) {
            panic_with_error!(e, PolicyError::OnlyCallContract)
        }
        if limits.max_per_transfer < 0
            || limits.max_per_period < limits.max_per_transfer
            || limits.period_ledgers == 0
        {
            panic_with_error!(e, PolicyError::InvalidLimits)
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
                limits: limits.clone(),
                history: Vec::new(e),
            },
        );
        Installed {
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
        Uninstalled {
            smart_account,
            context_rule_id: context_rule.id,
        }
        .publish(e);
    }
}

#[contractimpl]
impl TransferToPolicy {
    pub fn state(e: Env, smart_account: Address, context_rule_id: u32) -> State {
        load(&e, &smart_account, context_rule_id)
    }
}
