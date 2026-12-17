#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _},
    vec, Bytes, Env, IntoVal, String, Val,
};

const S: i128 = 10_000_000;
const EXP: u64 = 1_797_494_400;

struct T {
    e: Env,
    c: MarketLimitsPolicyClient<'static>,
    account: Address,
    market: Address,
    rule: ContextRule,
}

fn limits(e: &Env) -> AgentLimits {
    AgentLimits {
        allowed_trades: BUY_PUT | SELL_COVERED_CALL,
        assets: vec![
            e,
            AssetLimit {
                underlying: 0,
                max_size_per_fill: 5_000 * S,
                max_size_per_period: 8_000 * S,
            },
        ],
        max_premium_per_fill: 50 * S,
        max_premium_per_period: 80 * S,
        period_ledgers: 17_280 * 7,
        max_expiry: EXP + 30 * 86_400,
    }
}

fn setup() -> T {
    let e = Env::default();
    e.mock_all_auths();
    e.ledger().with_mut(|l| l.sequence_number = 1_000);
    let id = e.register(MarketLimitsPolicy, ());
    let c = MarketLimitsPolicyClient::new(&e, &id);
    let account = Address::generate(&e);
    let market = Address::generate(&e);
    let rule = ContextRule {
        id: 1,
        context_type: ContextRuleType::CallContract(market.clone()),
        name: String::from_str(&e, "agent-market"),
        signers: vec![&e, agent(&e)],
        signer_ids: vec![&e, 1],
        policies: vec![&e, id.clone()],
        policy_ids: vec![&e, 1],
        valid_until: Some(100_000),
    };
    c.install(&limits(&e), &rule, &account);
    T {
        e,
        c,
        account,
        market,
        rule,
    }
}

fn agent(e: &Env) -> Signer {
    Signer::External(Address::generate(e), Bytes::from_array(e, &[7u8; 32]))
}

impl T {
    fn quote(
        &self,
        instrument: Instrument,
        side: Side,
        underlying: Underlying,
        size: i128,
        premium: i128,
    ) -> Quote {
        Quote {
            maker: Address::generate(&self.e),
            instrument,
            side,
            size,
            premium,
            valid_until: EXP - 3600,
            nonce: 1,
            taker: None,
            underlying,
            expiry: EXP,
        }
    }
    fn ctx(&self, f: &str, taker: &Address, q: &Quote) -> Context {
        let args: Vec<Val> = vec![
            &self.e,
            taker.into_val(&self.e),
            q.into_val(&self.e),
            BytesN::<64>::from_array(&self.e, &[0; 64]).into_val(&self.e),
        ];
        Context::Contract(ContractContext {
            contract: self.market.clone(),
            fn_name: Symbol::new(&self.e, f),
            args,
        })
    }
    fn fill(&self, q: &Quote) -> Result<(), u32> {
        self.enforce(self.ctx("fill_rfq", &self.account, q))
    }
    fn enforce(&self, ctx: Context) -> Result<(), u32> {
        match self.c.try_enforce(
            &ctx,
            &vec![&self.e, agent(&self.e)],
            &self.rule,
            &self.account,
        ) {
            Ok(_) => Ok(()),
            Err(Ok(err)) => Err(contract_code(err)),
            Err(Err(_)) => Err(u32::MAX),
        }
    }
    fn put(&self, size: i128, premium: i128) -> Quote {
        self.quote(
            Instrument::Put(1),
            Side::TakerBuys,
            Underlying::Xlm,
            size,
            premium,
        )
    }
}

use soroban_sdk::BytesN;
fn contract_code(e: soroban_sdk::Error) -> u32 {
    assert!(e.is_type(soroban_sdk::xdr::ScErrorType::Contract));
    e.get_code()
}
const fn code(e: PolicyError) -> u32 {
    e as u32
}

#[test]
fn buy_put_within_limits_records_usage_and_emits_event() {
    let t = setup();
    assert_eq!(t.fill(&t.put(1_000 * S, 10 * S)), Ok(()));
    assert_eq!(t.e.events().all().events().len(), 1, "limits_enforced");
    let s = t.c.state(&t.account, &1);
    assert_eq!(s.history.len(), 1);
    assert_eq!(s.history.get_unchecked(0).premium, 10 * S);
}

#[test]
fn only_fill_rfq_and_only_for_the_account() {
    let t = setup();
    let q = t.put(1_000 * S, 10 * S);
    assert_eq!(
        t.enforce(t.ctx("claim", &t.account, &q)),
        Err(code(PolicyError::FunctionNotAllowed))
    );
    assert_eq!(
        t.enforce(t.ctx("maker_withdraw", &t.account, &q)),
        Err(code(PolicyError::FunctionNotAllowed))
    );
    let other = Address::generate(&t.e);
    assert_eq!(
        t.enforce(t.ctx("fill_rfq", &other, &q)),
        Err(code(PolicyError::WrongTaker))
    );
    let mut q2 = q.clone();
    q2.taker = Some(other);
    assert_eq!(t.fill(&q2), Err(code(PolicyError::WrongTaker)));
}

#[test]
fn disallowed_trades_and_assets() {
    let t = setup();
    // selling a put (writing USDC-secured puts) is not allowed
    assert_eq!(
        t.fill(&t.quote(Instrument::Put(1), Side::TakerSells, Underlying::Xlm, S, 0)),
        Err(code(PolicyError::TradeNotAllowed))
    );
    assert_eq!(
        t.fill(&t.quote(
            Instrument::CallSpread(1, 2),
            Side::TakerBuys,
            Underlying::Xlm,
            S,
            0
        )),
        Err(code(PolicyError::TradeNotAllowed))
    );
    assert_eq!(
        t.fill(&t.quote(Instrument::Put(1), Side::TakerBuys, Underlying::Btc, S, 0)),
        Err(code(PolicyError::AssetNotAllowed))
    );
    // selling a covered call is allowed and the premium received does not count
    assert_eq!(
        t.fill(&t.quote(
            Instrument::CoveredCall(3),
            Side::TakerSells,
            Underlying::Xlm,
            1_000 * S,
            20 * S
        )),
        Ok(())
    );
    assert_eq!(
        t.c.state(&t.account, &1).history.get_unchecked(0).premium,
        0
    );
}

#[test]
fn per_fill_caps() {
    let t = setup();
    assert_eq!(
        t.fill(&t.put(5_001 * S, S)),
        Err(code(PolicyError::SizePerFillExceeded))
    );
    assert_eq!(
        t.fill(&t.put(1_000 * S, 51 * S)),
        Err(code(PolicyError::PremiumPerFillExceeded))
    );
    let mut q = t.put(1_000 * S, S);
    q.expiry = EXP + 31 * 86_400;
    assert_eq!(t.fill(&q), Err(code(PolicyError::ExpiryTooLate)));
}

#[test]
fn rolling_period_caps_and_window_reset() {
    let t = setup();
    assert_eq!(t.fill(&t.put(5_000 * S, 40 * S)), Ok(()));
    assert_eq!(
        t.fill(&t.put(3_001 * S, S)),
        Err(code(PolicyError::SizePerPeriodExceeded))
    );
    assert_eq!(
        t.fill(&t.put(1_000 * S, 41 * S)),
        Err(code(PolicyError::PremiumPerPeriodExceeded))
    );
    assert_eq!(t.fill(&t.put(3_000 * S, 40 * S)), Ok(()));
    // a week of ledgers later the window is empty again
    t.e.ledger().with_mut(|l| l.sequence_number += 17_280 * 7);
    assert_eq!(t.fill(&t.put(5_000 * S, 50 * S)), Ok(()));
    assert_eq!(t.c.state(&t.account, &1).history.len(), 1);
}

#[test]
fn failed_check_does_not_consume_budget() {
    let t = setup();
    assert!(t.fill(&t.put(9_000 * S, S)).is_err());
    assert_eq!(t.c.state(&t.account, &1).history.len(), 0);
}

#[test]
fn needs_an_authenticated_signer_and_account_auth() {
    let t = setup();
    let ctx = t.ctx("fill_rfq", &t.account, &t.put(S, 0));
    let r = t.c.try_enforce(&ctx, &vec![&t.e], &t.rule, &t.account);
    assert_eq!(
        contract_code(r.err().unwrap().unwrap()),
        code(PolicyError::NoSigner)
    );
    t.c.enforce(&ctx, &vec![&t.e, agent(&t.e)], &t.rule, &t.account);
    assert_eq!(
        t.e.auths()[0].0,
        t.account,
        "enforce requires the smart account's auth"
    );
}

#[test]
fn install_rules() {
    let t = setup();
    let again = t.c.try_install(&limits(&t.e), &t.rule, &t.account);
    assert_eq!(
        contract_code(again.err().unwrap().unwrap()),
        code(PolicyError::AlreadyInstalled)
    );
    let mut default_rule = t.rule.clone();
    default_rule.id = 2;
    default_rule.context_type = ContextRuleType::Default;
    let r = t.c.try_install(&limits(&t.e), &default_rule, &t.account);
    assert_eq!(
        contract_code(r.err().unwrap().unwrap()),
        code(PolicyError::OnlyCallContract)
    );
    let mut bad = limits(&t.e);
    bad.max_premium_per_period = 0;
    let mut r3 = t.rule.clone();
    r3.id = 3;
    assert_eq!(
        contract_code(
            t.c.try_install(&bad, &r3, &t.account)
                .err()
                .unwrap()
                .unwrap()
        ),
        code(PolicyError::InvalidLimits)
    );
    t.c.uninstall(&t.rule, &t.account);
    assert_eq!(t.fill(&t.put(S, 0)), Err(code(PolicyError::NotInstalled)));
}

#[test]
fn trade_bits() {
    let e = Env::default();
    let q = |i: Instrument, s: Side| Quote {
        maker: Address::generate(&e),
        instrument: i,
        side: s,
        size: 1,
        premium: 0,
        valid_until: 0,
        nonce: 0,
        taker: None,
        underlying: Underlying::Xlm,
        expiry: 0,
    };
    assert_eq!(trade_bit(&q(Instrument::Put(1), Side::TakerBuys)), BUY_PUT);
    assert_eq!(
        trade_bit(&q(Instrument::CoveredCall(1), Side::TakerSells)),
        SELL_COVERED_CALL
    );
    assert_eq!(
        trade_bit(&q(Instrument::PutSpread(1, 2), Side::TakerSells)),
        SELL_PUT_SPREAD
    );
    assert_eq!(
        trade_bit(&q(Instrument::CallSpread(1, 2), Side::TakerBuys)),
        BUY_CALL_SPREAD
    );
}
