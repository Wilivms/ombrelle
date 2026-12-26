#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    vec, Bytes, IntoVal, String,
};

const S: i128 = 10_000_000;
const NOW: u64 = 1_798_300_000;
const EXPIRY: u64 = 1_798_358_400;

/// Answers `spot` and `settlement` with the prices set by the test (0: no answer).
#[contract]
struct Fake;
#[contractimpl]
impl Fake {
    pub fn set(e: Env, price: i128) {
        e.storage().instance().set(&0u32, &price);
    }
    pub fn spot(e: Env, _underlying: Underlying) -> i128 {
        let p: i128 = e.storage().instance().get(&0u32).unwrap();
        assert!(p != 0, "stale");
        p
    }
    pub fn settlement(e: Env, u: Underlying, expiry: u64) -> Option<ExpirySettlement> {
        let price: i128 = e.storage().instance().get(&0u32).unwrap_or(0);
        (price > 0 && u == Underlying::Xlm && expiry == EXPIRY).then_some(ExpirySettlement {
            price,
            price_14: price * PRICE_TO_7DP,
            rule: 1,
            settled_at: expiry,
        })
    }
}

struct T {
    e: Env,
    c: LoanGuardPolicyClient<'static>,
    oracle: FakeClient<'static>,
    market: FakeClient<'static>,
    account: Address,
    rule: ContextRule,
    p: GuardParams,
}

/// The guard of a put on 1,000 XLM struck at 0.10: sold only at 0.095 or under, for 80 % of its intrinsic value or more.
fn setup() -> T {
    let e = Env::default();
    e.mock_all_auths();
    e.ledger().set_timestamp(NOW);
    let id = e.register(LoanGuardPolicy, ());
    let c = LoanGuardPolicyClient::new(&e, &id);
    let oracle = FakeClient::new(&e, &e.register(Fake, ()));
    let market = FakeClient::new(&e, &e.register(Fake, ()));
    let account = Address::generate(&e);
    let p = GuardParams {
        market: market.address.clone(),
        oracle: oracle.address.clone(),
        pool: Address::generate(&e),
        usdc: Address::generate(&e),
        series: 7,
        underlying: Underlying::Xlm,
        strike: S / 10,
        expiry: EXPIRY,
        max_size: 1_000 * S,
        trigger_price: 950_000,
        min_intrinsic_bps: 8_000,
    };
    let rule = ContextRule {
        id: 4,
        context_type: ContextRuleType::Default,
        name: String::from_str(&e, "omb-loan"),
        signers: vec![&e, agent(&e)],
        signer_ids: vec![&e, 1],
        policies: vec![&e, id],
        policy_ids: vec![&e, 1],
        valid_until: None,
    };
    c.install(&p, &rule, &account);
    let t = T {
        e,
        c,
        oracle,
        market,
        account,
        rule,
        p,
    };
    t.price(900_000);
    t
}

fn agent(e: &Env) -> Signer {
    Signer::External(Address::generate(e), Bytes::from_array(e, &[7u8; 32]))
}
const NO: fn(PolicyError) -> Result<(), u32> = |e| Err(e as u32);

impl T {
    /// USD, 7 decimals
    fn price(&self, p: i128) {
        self.oracle.set(&(p * PRICE_TO_7DP));
    }
    fn settled_at(&self, price: i128) {
        self.market.set(&price);
        self.e.ledger().set_timestamp(EXPIRY + 300);
    }
    fn call(&self, contract: &Address, f: &str, args: Vec<Val>) -> Result<(), u32> {
        self.signed(contract, f, args, vec![&self.e, agent(&self.e)])
    }
    fn signed(
        &self,
        contract: &Address,
        f: &str,
        args: Vec<Val>,
        by: Vec<Signer>,
    ) -> Result<(), u32> {
        let ctx = Context::Contract(ContractContext {
            contract: contract.clone(),
            fn_name: Symbol::new(&self.e, f),
            args,
        });
        match self.c.try_enforce(&ctx, &by, &self.rule, &self.account) {
            Ok(_) => Ok(()),
            Err(Ok(err)) => Err(err.get_code()),
            Err(Err(x)) => panic!("{x:?}"),
        }
    }
    /// sells 500 XLM of the put for 5 USDC: exactly its intrinsic value at 0.09
    fn quote(&self) -> Quote {
        Quote {
            maker: Address::generate(&self.e),
            instrument: Instrument::Put(7),
            side: Side::TakerSellsLong,
            size: 500 * S,
            premium: 5 * S,
            valid_until: NOW + 60,
            nonce: 1,
            taker: None,
            underlying: Underlying::Xlm,
            expiry: EXPIRY,
        }
    }
    fn fill(&self, taker: &Address, q: Quote) -> Vec<Val> {
        vec![
            &self.e,
            taker.into_val(&self.e),
            q.into_val(&self.e),
            0u32.into_val(&self.e),
        ]
    }
    fn sell(&self, q: Quote) -> Result<(), u32> {
        self.call(&self.p.market, "fill_rfq", self.fill(&self.account, q))
    }
    fn req(&self, request_type: u32, address: &Address, amount: i128) -> Request {
        Request {
            request_type,
            address: address.clone(),
            amount,
        }
    }
    fn submit_args(&self, who: [&Address; 3], requests: Vec<Request>) -> Vec<Val> {
        vec![
            &self.e,
            who[0].into_val(&self.e),
            who[1].into_val(&self.e),
            who[2].into_val(&self.e),
            requests.into_val(&self.e),
        ]
    }
    fn submit(&self, requests: Vec<Request>) -> Result<(), u32> {
        self.call(
            &self.p.pool,
            "submit",
            self.submit_args([&self.account; 3], requests),
        )
    }
    fn transfer(&self, from: &Address, to: &Address, amount: i128) -> Result<(), u32> {
        let args = vec![
            &self.e,
            from.into_val(&self.e),
            to.into_val(&self.e),
            amount.into_val(&self.e),
        ];
        self.call(&self.p.usdc, "transfer", args)
    }
    /// the two calls Blend's `submit` makes the account authorise, in order
    fn repay(&self, amount: i128) -> Result<(), u32> {
        self.submit(vec![&self.e, self.req(REPAY, &self.p.usdc, amount)])?;
        self.transfer(&self.account, &self.p.pool, amount)
    }
    fn state(&self) -> State {
        self.c.state(&self.account, &4)
    }
}

// ---------------------------------------------------------------- what it is for

#[test]
fn sells_part_of_the_put_and_repays_with_it() {
    let t = setup();
    assert_eq!(t.sell(t.quote()), Ok(()));
    assert_eq!(t.c.available(&t.account, &4), 5 * S);
    assert_eq!(t.repay(3 * S), Ok(()));
    assert_eq!(t.repay(2 * S), Ok(()));
    let s = t.state();
    assert_eq!(
        (s.sold, s.earned, s.repaid, s.approved),
        (500 * S, 5 * S, 5 * S, 0)
    );
}

#[test]
fn closes_a_liquidation_with_the_repayment() {
    let t = setup();
    t.sell(t.quote()).unwrap();
    let both = vec![
        &t.e,
        t.req(REPAY, &t.p.usdc, 5 * S),
        t.req(DELETE_LIQUIDATION_AUCTION, &t.account, 0),
    ];
    assert_eq!(t.submit(both), Ok(()));
    assert_eq!(t.transfer(&t.account, &t.p.pool, 5 * S), Ok(()));
}

#[test]
fn at_expiry_the_payout_repays() {
    let t = setup();
    t.sell(t.quote()).unwrap(); // 500 sold, 500 left
    t.market.set(&800_000);
    assert_eq!(t.c.available(&t.account, &4), 5 * S); // a price before the expiry pays nothing
    t.settled_at(800_000); // 0.02 in the money on the 500 left: 10 USDC
    assert_eq!(t.c.available(&t.account, &4), 15 * S);
    assert_eq!(t.repay(15 * S), Ok(()));
    assert_eq!(t.repay(1), NO(PolicyError::MoreThanEarned));
}

// ---------------------------------------------------------------- the user's own money

#[test]
fn never_repays_with_the_users_own_money() {
    let t = setup();
    assert_eq!(t.repay(1), NO(PolicyError::MoreThanEarned));
    t.sell(t.quote()).unwrap();
    assert_eq!(t.repay(5 * S + 1), NO(PolicyError::MoreThanEarned));
    assert_eq!(t.repay(5 * S), Ok(()));
    assert_eq!(t.repay(1), NO(PolicyError::MoreThanEarned));
    // the option ends worthless, or the market has not settled yet: nothing more to use
    t.settled_at(0);
    assert_eq!(t.repay(1), NO(PolicyError::MoreThanEarned));
    t.settled_at(1_100_000);
    assert_eq!(t.repay(1), NO(PolicyError::MoreThanEarned));
}

#[test]
fn usdc_only_moves_for_a_repayment_and_only_to_the_pool() {
    let t = setup();
    t.sell(t.quote()).unwrap();
    let thief = Address::generate(&t.e);
    assert_eq!(
        t.transfer(&t.account, &t.p.pool, S),
        NO(PolicyError::TransferNotAllowed)
    );
    t.submit(vec![&t.e, t.req(REPAY, &t.p.usdc, S)]).unwrap();
    assert_eq!(
        t.transfer(&t.account, &thief, S),
        NO(PolicyError::NotOwnAccount)
    );
    assert_eq!(
        t.transfer(&thief, &t.p.pool, S),
        NO(PolicyError::NotOwnAccount)
    );
    for other in [S - 1, S + 1, 0, -S] {
        assert_eq!(
            t.transfer(&t.account, &t.p.pool, other),
            NO(PolicyError::TransferNotAllowed)
        );
    }
    assert_eq!(t.transfer(&t.account, &t.p.pool, S), Ok(()));
    // one approval, one transfer
    assert_eq!(
        t.transfer(&t.account, &t.p.pool, S),
        NO(PolicyError::TransferNotAllowed)
    );
}

// ---------------------------------------------------------------- the loan

#[test]
fn every_request_but_a_repayment_is_refused() {
    let t = setup();
    t.sell(t.quote()).unwrap();
    for kind in (0..=20u32).filter(|k| ![REPAY, DELETE_LIQUIDATION_AUCTION].contains(k)) {
        let alone = vec![&t.e, t.req(kind, &t.p.usdc, S)];
        assert_eq!(t.submit(alone), NO(PolicyError::RequestNotAllowed));
        let hidden = vec![&t.e, t.req(REPAY, &t.p.usdc, S), t.req(kind, &t.p.usdc, S)];
        assert_eq!(t.submit(hidden), NO(PolicyError::RequestNotAllowed));
    }
    let other = Address::generate(&t.e);
    assert_eq!(
        t.submit(vec![&t.e, t.req(REPAY, &other, S)]),
        NO(PolicyError::RequestNotAllowed)
    );
    for amount in [0, -1, i128::MIN] {
        assert_eq!(
            t.submit(vec![&t.e, t.req(REPAY, &t.p.usdc, amount)]),
            NO(PolicyError::BadArguments)
        );
    }
    let overflow = vec![
        &t.e,
        t.req(REPAY, &t.p.usdc, i128::MAX),
        t.req(REPAY, &t.p.usdc, 1),
    ];
    assert_eq!(t.submit(overflow), NO(PolicyError::BadArguments));
    let only_close = vec![&t.e, t.req(DELETE_LIQUIDATION_AUCTION, &t.account, 0)];
    assert_eq!(t.submit(only_close), NO(PolicyError::NothingRepaid));
    assert_eq!(t.submit(vec![&t.e]), NO(PolicyError::NothingRepaid));
}

#[test]
fn nobody_elses_loan() {
    let t = setup();
    let other = Address::generate(&t.e);
    for i in 0..3 {
        let mut who = [&t.account; 3];
        who[i] = &other;
        let args = t.submit_args(who, vec![&t.e, t.req(REPAY, &t.p.usdc, S)]);
        assert_eq!(
            t.call(&t.p.pool, "submit", args),
            NO(PolicyError::NotOwnAccount)
        );
    }
}

// ---------------------------------------------------------------- the put

#[test]
fn never_sold_while_the_loan_is_safe() {
    let t = setup();
    t.price(950_001);
    assert_eq!(t.sell(t.quote()), NO(PolicyError::PriceAboveTrigger));
    t.price(950_000);
    assert_eq!(t.sell(t.quote()), Ok(()));
}

#[test]
fn never_given_away() {
    let t = setup();
    // 500 XLM, 0.01 in the money: worth 5 USDC, 80 % of it is 4
    let q = t.quote();
    assert_eq!(
        t.sell(Quote {
            premium: 4 * S - 1,
            ..q.clone()
        }),
        NO(PolicyError::PremiumTooLow)
    );
    assert_eq!(
        t.sell(Quote {
            premium: 4 * S,
            ..q.clone()
        }),
        Ok(())
    );
    // the deeper the fall, the higher the least price
    t.price(500_000);
    assert_eq!(t.sell(q.clone()), NO(PolicyError::PremiumTooLow));
    assert_eq!(
        t.sell(Quote {
            premium: 20 * S,
            ..q
        }),
        Ok(())
    );
}

#[test]
fn never_more_than_the_guard_has() {
    let t = setup();
    let q = t.quote();
    assert_eq!(
        t.sell(Quote {
            size: 1_000 * S + 1,
            premium: 50 * S,
            ..q.clone()
        }),
        NO(PolicyError::MaxSizeExceeded)
    );
    t.sell(q.clone()).unwrap();
    t.sell(q.clone()).unwrap();
    assert_eq!(
        t.sell(Quote { size: 1, ..q }),
        NO(PolicyError::MaxSizeExceeded)
    );
}

#[test]
fn no_price_no_sale() {
    let t = setup();
    t.price(0);
    assert_eq!(t.sell(t.quote()), NO(PolicyError::OracleUnavailable));
    t.oracle.set(&-1);
    assert_eq!(t.sell(t.quote()), NO(PolicyError::OracleUnavailable));
}

#[test]
fn nothing_but_a_sale_of_that_put() {
    let t = setup();
    let q = t.quote();
    for side in [Side::TakerBuys, Side::TakerSells, Side::TakerBuysBack] {
        assert_eq!(
            t.sell(Quote { side, ..q.clone() }),
            NO(PolicyError::SideNotAllowed)
        );
    }
    for instrument in [
        Instrument::Put(8),
        Instrument::CoveredCall(7),
        Instrument::CallSpread(7, 7),
        Instrument::PutSpread(7, 7),
    ] {
        assert_eq!(
            t.sell(Quote {
                instrument,
                ..q.clone()
            }),
            NO(PolicyError::OptionNotAllowed)
        );
    }
    let btc = Quote {
        underlying: Underlying::Btc,
        ..q.clone()
    };
    assert_eq!(t.sell(btc), NO(PolicyError::OptionNotAllowed));
    let later = Quote {
        expiry: EXPIRY + 1,
        ..q.clone()
    };
    assert_eq!(t.sell(later), NO(PolicyError::OptionNotAllowed));
    for (size, premium) in [(0, 5 * S), (-S, 5 * S), (S, -1)] {
        assert_eq!(
            t.sell(Quote {
                size,
                premium,
                ..q.clone()
            }),
            NO(PolicyError::BadArguments)
        );
    }
    let other = Address::generate(&t.e);
    assert_eq!(
        t.call(&t.p.market, "fill_rfq", t.fill(&other, q.clone())),
        NO(PolicyError::NotOwnAccount)
    );
    assert_eq!(
        t.sell(Quote {
            taker: Some(other),
            ..q
        }),
        NO(PolicyError::NotOwnAccount)
    );
}

// ---------------------------------------------------------------- everything else

/// The rule matches every call, so whatever is not listed must be refused here.
#[test]
fn any_other_call_is_refused() {
    let t = setup();
    let elsewhere = Address::generate(&t.e);
    let sale = t.fill(&t.account, t.quote());
    let repay = t.submit_args([&t.account; 3], vec![&t.e, t.req(REPAY, &t.p.usdc, S)]);
    let send = vec![
        &t.e,
        t.account.into_val(&t.e),
        t.p.pool.into_val(&t.e),
        S.into_val(&t.e),
    ];
    let cases: [(&Address, &str, &Vec<Val>); 16] = [
        (&t.account, "add_context_rule", &sale),
        (&t.account, "add_signer", &sale),
        (&t.account, "remove_policy", &sale),
        (&t.account, "execute", &sale),
        (&t.account, "upgrade", &sale),
        (&t.p.usdc, "approve", &send),
        (&t.p.usdc, "transfer_from", &send),
        (&t.p.usdc, "burn", &send),
        (&t.p.pool, "submit_with_allowance", &repay),
        (&t.p.pool, "flash_loan", &repay),
        (&t.p.pool, "fill_rfq", &sale),
        (&t.p.market, "submit", &repay),
        (&t.p.market, "redeem_long", &sale),
        (&t.p.market, "join_as_maker", &sale),
        (&elsewhere, "fill_rfq", &sale),
        (&elsewhere, "transfer", &send),
    ];
    for (contract, f, args) in cases {
        assert_eq!(
            t.call(contract, f, args.clone()),
            NO(PolicyError::CallNotAllowed),
            "{f}"
        );
    }
    assert_eq!(
        t.signed(&t.p.market, "fill_rfq", sale.clone(), vec![&t.e]),
        NO(PolicyError::NoSigner)
    );
    for (contract, f) in [
        (&t.p.market, "fill_rfq"),
        (&t.p.pool, "submit"),
        (&t.p.usdc, "transfer"),
    ] {
        assert_eq!(
            t.call(contract, f, vec![&t.e]),
            NO(PolicyError::BadArguments)
        );
    }
}

#[test]
fn nonsense_is_not_installed_and_removal_ends_it() {
    let t = setup();
    let rule = ContextRule {
        id: 9,
        ..t.rule.clone()
    };
    let refused = |p: GuardParams, r: &ContextRule| {
        t.c.try_install(&p, r, &t.account)
            .unwrap_err()
            .unwrap()
            .get_code()
    };
    let p = &t.p;
    for bad in [
        GuardParams {
            strike: 0,
            ..p.clone()
        },
        GuardParams {
            trigger_price: 0,
            ..p.clone()
        },
        GuardParams {
            max_size: 0,
            ..p.clone()
        },
        GuardParams {
            min_intrinsic_bps: 10_001,
            ..p.clone()
        },
        GuardParams {
            expiry: NOW,
            ..p.clone()
        },
        GuardParams {
            pool: p.usdc.clone(),
            ..p.clone()
        },
        GuardParams {
            market: p.pool.clone(),
            ..p.clone()
        },
        GuardParams {
            pool: t.account.clone(),
            ..p.clone()
        },
    ] {
        assert_eq!(refused(bad, &rule), PolicyError::InvalidParams as u32);
    }
    let narrow = ContextRule {
        context_type: ContextRuleType::CallContract(p.pool.clone()),
        ..rule
    };
    assert_eq!(
        refused(p.clone(), &narrow),
        PolicyError::WrongRuleType as u32
    );
    assert_eq!(
        refused(p.clone(), &t.rule),
        PolicyError::AlreadyInstalled as u32
    );
    t.c.uninstall(&t.rule, &t.account);
    assert_eq!(t.sell(t.quote()), NO(PolicyError::NotInstalled));
}
