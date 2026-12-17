#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    vec, Bytes, Env, IntoVal, String, Symbol, Val,
};

const S: i128 = 10_000_000;

struct T {
    e: Env,
    c: TransferToPolicyClient<'static>,
    account: Address,
    token: Address,
    market: Address,
    rule: ContextRule,
}

fn signer(e: &Env) -> Signer {
    Signer::External(Address::generate(e), Bytes::from_array(e, &[7u8; 32]))
}

fn setup() -> T {
    let e = Env::default();
    e.mock_all_auths();
    e.ledger().with_mut(|l| l.sequence_number = 1_000);
    let id = e.register(TransferToPolicy, ());
    let c = TransferToPolicyClient::new(&e, &id);
    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let market = Address::generate(&e);
    let rule = ContextRule {
        id: 2,
        context_type: ContextRuleType::CallContract(token.clone()),
        name: String::from_str(&e, "agent-usdc"),
        signers: vec![&e, signer(&e)],
        signer_ids: vec![&e, 1],
        policies: vec![&e, id.clone()],
        policy_ids: vec![&e, 2],
        valid_until: None,
    };
    c.install(
        &TransferLimits {
            to: market.clone(),
            max_per_transfer: 100 * S,
            max_per_period: 150 * S,
            period_ledgers: 17_280,
        },
        &rule,
        &account,
    );
    T {
        e,
        c,
        account,
        token,
        market,
        rule,
    }
}

impl T {
    fn ctx(&self, f: &str, from: &Address, to: &Address, amount: i128) -> Context {
        let args: Vec<Val> = vec![
            &self.e,
            from.into_val(&self.e),
            to.into_val(&self.e),
            amount.into_val(&self.e),
        ];
        Context::Contract(ContractContext {
            contract: self.token.clone(),
            fn_name: Symbol::new(&self.e, f),
            args,
        })
    }
    fn run(&self, ctx: Context) -> Result<(), u32> {
        match self.c.try_enforce(
            &ctx,
            &vec![&self.e, signer(&self.e)],
            &self.rule,
            &self.account,
        ) {
            Ok(_) => Ok(()),
            Err(Ok(err)) => Err(err.get_code()),
            Err(Err(_)) => Err(u32::MAX),
        }
    }
    fn pay(&self, amount: i128) -> Result<(), u32> {
        self.run(self.ctx("transfer", &self.account, &self.market, amount))
    }
}

#[test]
fn transfer_to_market_within_limits() {
    let t = setup();
    assert_eq!(t.pay(100 * S), Ok(()));
    assert_eq!(t.c.state(&t.account, &2).history.len(), 1);
}

#[test]
fn recipient_sender_and_function_are_enforced() {
    let t = setup();
    let thief = Address::generate(&t.e);
    assert_eq!(
        t.run(t.ctx("transfer", &t.account, &thief, S)),
        Err(PolicyError::RecipientNotAllowed as u32)
    );
    assert_eq!(
        t.run(t.ctx("transfer", &thief, &t.market, S)),
        Err(PolicyError::WrongSender as u32)
    );
    assert_eq!(
        t.run(t.ctx("approve", &t.account, &t.market, S)),
        Err(PolicyError::FunctionNotAllowed as u32)
    );
    assert_eq!(t.pay(-1), Err(PolicyError::BadArguments as u32));
}

#[test]
fn caps_per_transfer_and_rolling_period() {
    let t = setup();
    assert_eq!(
        t.pay(100 * S + 1),
        Err(PolicyError::PerTransferExceeded as u32)
    );
    assert_eq!(t.pay(100 * S), Ok(()));
    assert_eq!(
        t.pay(50 * S + 1),
        Err(PolicyError::PerPeriodExceeded as u32)
    );
    assert_eq!(t.pay(50 * S), Ok(()));
    t.e.ledger().with_mut(|l| l.sequence_number += 17_280);
    assert_eq!(t.pay(100 * S), Ok(()));
}

#[test]
fn install_and_uninstall() {
    let t = setup();
    let lim = TransferLimits {
        to: t.market.clone(),
        max_per_transfer: S,
        max_per_period: S,
        period_ledgers: 1,
    };
    assert_eq!(
        t.c.try_install(&lim, &t.rule, &t.account)
            .err()
            .unwrap()
            .unwrap()
            .get_code(),
        PolicyError::AlreadyInstalled as u32
    );
    let mut r = t.rule.clone();
    r.id = 9;
    r.context_type = ContextRuleType::Default;
    assert_eq!(
        t.c.try_install(&lim, &r, &t.account)
            .err()
            .unwrap()
            .unwrap()
            .get_code(),
        PolicyError::OnlyCallContract as u32
    );
    t.c.uninstall(&t.rule, &t.account);
    assert_eq!(t.pay(S), Err(PolicyError::NotInstalled as u32));
}
