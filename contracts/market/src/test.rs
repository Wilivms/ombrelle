#![cfg(test)]
extern crate std;

use super::*;
use ed25519_dalek::{Signer, SigningKey};
use ombrelle_common::{Underlying, AMOUNT_SCALE as S};
use oracle_guard::{
    AssetConfig, Config as GuardConfig, OracleGuard, OracleGuardClient as GuardClient,
};
use proptest::prelude::*;
use soroban_sdk::events::Event as _;
use soroban_sdk::testutils::{
    Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke, MuxedAddress as _,
};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::{
    contract, contractimpl, contracttype, Env, IntoVal, MuxedAddress, String, Symbol, I256, U256,
};

// ------------------------------------------------------------ oracle mocks

#[contracttype]
#[derive(Clone)]
pub enum RAsset {
    Stellar(Address),
    Other(Symbol),
}
#[contracttype]
#[derive(Clone)]
pub struct RPrice {
    pub price: i128,
    pub timestamp: u64,
}
#[contracttype]
#[derive(Clone)]
pub struct CRound {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}
#[contracttype]
#[derive(Clone)]
pub struct RsData {
    pub package_timestamp: u64,
    pub price: U256,
    pub write_timestamp: u64,
}

/// One mock answering as Reflector, Chainlink and RedStone: a single price
/// (1e14) per underlying symbol, stamped with the ledger time it was set.
#[contract]
pub struct MockOracle;
#[contractimpl]
impl MockOracle {
    pub fn set(env: Env, sym: Symbol, price_14: i128) {
        env.storage()
            .instance()
            .set(&sym, &(price_14, env.ledger().timestamp()));
    }
    pub fn lastprice(env: Env, asset: RAsset) -> Option<RPrice> {
        let RAsset::Other(sym) = asset else {
            return None;
        };
        let (p, t): (i128, u64) = env.storage().instance().get(&sym)?;
        Some(RPrice {
            price: p,
            timestamp: t / 300 * 300,
        })
    }
    pub fn price(env: Env, asset: RAsset, timestamp: u64) -> Option<RPrice> {
        let RAsset::Other(sym) = asset else {
            return None;
        };
        let (p, _t): (i128, u64) = env.storage().instance().get(&sym)?;
        Some(RPrice {
            price: p,
            timestamp,
        })
    }
    pub fn latest_round(env: Env, data_id: BytesN<32>, _decimals: u32) -> CRound {
        let sym = if data_id.to_array()[0] == 1 {
            Symbol::new(&env, "XLM")
        } else {
            Symbol::new(&env, "BTC")
        };
        let (p, t): (i128, u64) = env.storage().instance().get(&sym).unwrap();
        CRound {
            answer: I256::from_i128(&env, p * 10_000),
            round_id: 1,
            timestamp: t,
        }
    }
    pub fn read_price_data_for_feed(env: Env, feed_id: String) -> RsData {
        let sym = if feed_id == String::from_str(&env, "XLM") {
            Symbol::new(&env, "XLM")
        } else {
            Symbol::new(&env, "BTC")
        };
        let (p, t): (i128, u64) = env.storage().instance().get(&sym).unwrap();
        RsData {
            package_timestamp: t * 1000,
            price: U256::from_u128(&env, (p / 1_000_000) as u128),
            write_timestamp: t * 1000,
        }
    }
}

// ----------------------------------------------------------------- fixture

/// 2026-12-16 09:00:00 UTC
const NOW: u64 = 1_797_411_600;
/// 2026-12-17 08:00:00 UTC (grid)
const EXP: u64 = 1_797_494_400;

struct M {
    env: Env,
    market: MarketClient<'static>,
    guard: GuardClient<'static>,
    oracle: MockOracleClient<'static>,
    usdc: TokenClient<'static>,
    xlm: TokenClient<'static>,
    admin: Address,
    maker: Address,
    taker: Address,
    key: SigningKey,
    nonce: core::cell::Cell<u64>,
}

fn at(env: &Env, ts: u64) {
    let seq = 1_000 + ((ts - (NOW - 86_400)) / 5) as u32;
    env.ledger().with_mut(|l| {
        l.timestamp = ts;
        l.sequence_number = seq;
    });
}

fn setup() -> M {
    let env = Env::default();
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().with_mut(|l| {
        l.min_persistent_entry_ttl = 120_960;
        l.min_temp_entry_ttl = 720;
        l.max_entry_ttl = 3_110_400;
    });
    at(&env, NOW);
    let admin = Address::generate(&env);
    let maker = Address::generate(&env);
    let taker = Address::generate(&env);

    let usdc_sac = env.register_stellar_asset_contract_v2(admin.clone());
    let xlm_sac = env.register_stellar_asset_contract_v2(admin.clone());
    let oracle = env.register(MockOracle, ());
    let oracle_c = MockOracleClient::new(&env, &oracle);
    oracle_c.set(&Symbol::new(&env, "XLM"), &11_000_000_000_000); // 0.11
    oracle_c.set(&Symbol::new(&env, "BTC"), &4_400_000_000_000_000_000); // 44,000

    let guard = env.register(
        OracleGuard,
        (
            admin.clone(),
            GuardConfig {
                reflector: oracle.clone(),
                chainlink: oracle.clone(),
                redstone: oracle.clone(),
                pyth: None,
                window_secs: 1800,
                extend_secs: 7200,
                degraded_after_secs: 86_400,
                max_dev_bps: 150,
                pyth_tolerance_secs: 60,
                finalize_delay_secs: 120,
                spot_max_age_secs: 900,
                min_twap_buckets: 4,
            },
        ),
    );
    let guard_c = GuardClient::new(&env, &guard);
    for (u, sym, id) in [(Underlying::Xlm, "XLM", 1u8), (Underlying::Btc, "BTC", 2u8)] {
        guard_c.set_asset(
            &u,
            &AssetConfig {
                reflector_symbol: Symbol::new(&env, sym),
                chainlink_feed: BytesN::from_array(&env, &[id; 32]),
                redstone_feed: String::from_str(&env, sym),
                pyth_feed: 0,
                max_age_secs: 8 * 3600,
            },
        );
    }

    let market = env.register(
        Market,
        (
            admin.clone(),
            MarketConfig {
                usdc: usdc_sac.address(),
                xlm: xlm_sac.address(),
                oracle_guard: guard.clone(),
                max_quote_ttl_secs: 600,
                min_time_to_expiry_secs: 3600,
                max_horizon_secs: 35 * 86_400,
                expiry_time_of_day_secs: 8 * 3600,
                fill_cutoff_secs: 60,
            },
        ),
    );
    let mc = MarketClient::new(&env, &market);
    mc.set_params(
        &Underlying::Xlm,
        &UnderlyingParams {
            strike_tick: 50_000, // 0.005
            min_size: 10 * S,
            max_size_per_fill: 100_000 * S,
            max_oi_per_series: 250_000 * S,
        },
    );
    mc.set_params(
        &Underlying::Btc,
        &UnderlyingParams {
            strike_tick: 500 * S,
            min_size: S / 1000,
            max_size_per_fill: 2 * S,
            max_oi_per_series: 5 * S,
        },
    );
    let key = SigningKey::from_bytes(&[7u8; 32]);
    mc.register_maker(
        &maker,
        &BytesN::from_array(&env, &key.verifying_key().to_bytes()),
    );

    // balances
    let usdc_admin = StellarAssetClient::new(&env, &usdc_sac.address());
    let xlm_admin = StellarAssetClient::new(&env, &xlm_sac.address());
    usdc_admin.mint(&maker, &(1_000_000 * S));
    usdc_admin.mint(&taker, &(100_000 * S));
    xlm_admin.mint(&maker, &(1_000_000 * S));
    xlm_admin.mint(&taker, &(1_000_000 * S));
    mc.maker_deposit(&maker, &usdc_sac.address(), &(500_000 * S));
    mc.maker_deposit(&maker, &xlm_sac.address(), &(500_000 * S));

    let e2 = env.clone();
    M {
        market: MarketClient::new(&e2, &market),
        guard: GuardClient::new(&e2, &guard),
        oracle: MockOracleClient::new(&e2, &oracle),
        usdc: TokenClient::new(&e2, &usdc_sac.address()),
        xlm: TokenClient::new(&e2, &xlm_sac.address()),
        env,
        admin,
        maker,
        taker,
        key,
        nonce: core::cell::Cell::new(1),
    }
}

impl M {
    fn put(&self, strike: i128) -> u32 {
        self.market
            .list_series(&Underlying::Xlm, &OptionKind::Put, &strike, &EXP)
    }
    fn call(&self, strike: i128) -> u32 {
        self.market
            .list_series(&Underlying::Xlm, &OptionKind::Call, &strike, &EXP)
    }
    fn quote(&self, instrument: Instrument, side: Side, size: i128, premium: i128) -> Quote {
        let n = self.nonce.get();
        self.nonce.set(n + 1);
        let first = match instrument {
            Instrument::Put(a)
            | Instrument::CoveredCall(a)
            | Instrument::CallSpread(a, _)
            | Instrument::PutSpread(a, _) => a,
        };
        let (underlying, expiry) = match self.market.try_series(&first) {
            Ok(Ok(s)) => (s.underlying, s.expiry),
            _ => (Underlying::Xlm, EXP),
        };
        Quote {
            underlying,
            expiry,
            maker: self.maker.clone(),
            instrument,
            side,
            size,
            premium,
            valid_until: self.env.ledger().timestamp() + 60,
            nonce: n,
            taker: None,
        }
    }
    fn sign(&self, q: &Quote) -> BytesN<64> {
        self.sign_with(&self.key, q)
    }
    fn sign_with(&self, key: &SigningKey, q: &Quote) -> BytesN<64> {
        let d = self.market.quote_digest(q);
        BytesN::from_array(&self.env, &key.sign(&d.to_array()).to_bytes())
    }
    fn fill(&self, q: &Quote) -> u64 {
        self.market.fill_rfq(&self.taker, q, &self.sign(q))
    }
    fn try_fill(
        &self,
        q: &Quote,
    ) -> Result<Result<u64, soroban_sdk::Error>, Result<Error, soroban_sdk::InvokeError>> {
        self.market.try_fill_rfq(&self.taker, q, &self.sign(q))
    }
    /// Move the oracle to `price_14` just before expiry, record fixings, settle.
    fn settle_at(&self, price_14: i128) -> ExpirySettlement {
        at(&self.env, EXP - 600);
        self.oracle.set(&Symbol::new(&self.env, "XLM"), &price_14);
        self.guard.record_fixing(&Underlying::Xlm, &EXP);
        at(&self.env, EXP + 30);
        self.guard.record_fixing(&Underlying::Xlm, &EXP);
        at(&self.env, EXP + 600);
        self.market.settle_expiry(&Underlying::Xlm, &EXP)
    }
    fn vault(&self, token: &TokenClient) -> i128 {
        self.market.maker_balance(&self.maker, &token.address)
    }
    /// A self-registered maker: mint `usdc`, deposit it all, `join_as_maker`.
    fn open_maker(&self, seed: u8, usdc: i128) -> (Address, SigningKey) {
        let a = Address::generate(&self.env);
        let k = SigningKey::from_bytes(&[seed; 32]);
        StellarAssetClient::new(&self.env, &self.usdc.address).mint(&a, &usdc);
        self.market.maker_deposit(&a, &self.usdc.address, &usdc);
        self.market.join_as_maker(
            &a,
            &BytesN::from_array(&self.env, &k.verifying_key().to_bytes()),
            &String::from_str(&self.env, "https://maker.example/rfq"),
        );
        (a, k)
    }
    /// A quote from `maker`, signed with `key`, filled by the taker.
    fn try_fill_as(
        &self,
        maker: &Address,
        key: &SigningKey,
        mut q: Quote,
    ) -> Result<Result<u64, soroban_sdk::Error>, Result<Error, soroban_sdk::InvokeError>> {
        q.maker = maker.clone();
        self.market.try_fill_rfq(&self.taker, &q, &self.sign_with(key, &q))
    }
}

// ----------------------------------------------------------------- listing

#[test]
fn list_series_on_grid() {
    let m = setup();
    let id = m.put(1_100_000);
    let s = m.market.series(&id);
    assert_eq!(
        (s.strike, s.expiry, s.kind, s.test),
        (1_100_000, EXP, OptionKind::Put, false)
    );
    assert_eq!(m.put(1_100_000), id, "idempotent");
    assert_eq!(m.market.expiry_series(&Underlying::Xlm, &EXP).len(), 1);
}

#[test]
fn list_series_rejections() {
    let m = setup();
    let x = Underlying::Xlm;
    let k = OptionKind::Put;
    // not 08:00 UTC
    assert_eq!(
        m.market.try_list_series(&x, &k, &1_100_000, &(EXP + 3600)),
        Err(Ok(Error::OffGrid))
    );
    // strike not a multiple of 0.005
    assert_eq!(
        m.market.try_list_series(&x, &k, &1_100_001, &EXP),
        Err(Ok(Error::OffGrid))
    );
    // beyond 35-day horizon
    assert_eq!(
        m.market
            .try_list_series(&x, &k, &1_100_000, &(EXP + 40 * 86_400)),
        Err(Ok(Error::ExpiryOutOfRange))
    );
    // expiry in less than an hour
    at(&m.env, EXP - 1800);
    m.oracle
        .set(&Symbol::new(&m.env, "XLM"), &11_000_000_000_000);
    assert_eq!(
        m.market.try_list_series(&x, &k, &1_100_000, &EXP),
        Err(Ok(Error::ExpiryOutOfRange))
    );
    // strike outside 0.5x..2x of spot (0.11)
    let e2 = EXP + 86_400;
    assert_eq!(
        m.market.try_list_series(&x, &k, &250_000, &e2),
        Err(Ok(Error::StrikeOutOfBand))
    );
    assert_eq!(
        m.market.try_list_series(&x, &k, &2_250_000, &e2),
        Err(Ok(Error::StrikeOutOfBand))
    );
    // stale spot -> oracle_guard error propagates
    at(&m.env, EXP - 1800 + 1000);
    assert!(m.market.try_list_series(&x, &k, &1_100_000, &e2).is_err());
}

#[test]
fn paused_market_blocks_listing_and_fills_but_not_claims() {
    let m = setup();
    let id = m.put(1_100_000);
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S));
    m.market.set_paused(&true);
    assert_eq!(
        m.market
            .try_list_series(&Underlying::Xlm, &OptionKind::Put, &1_050_000, &EXP),
        Err(Ok(Error::Paused))
    );
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    assert_eq!(m.try_fill(&q), Err(Ok(Error::Paused)));
    m.settle_at(10_000_000_000_000);
    assert_eq!(m.market.claim(&pos), (10 * S, 100 * S));
}

#[test]
fn test_series_is_admin_only_and_flagged() {
    let m = setup();
    let id =
        m.market
            .list_test_series(&Underlying::Xlm, &OptionKind::Put, &1_100_123, &(NOW + 300));
    assert_eq!(m.env.auths()[0].0, m.admin);
    assert!(m.market.series(&id).test);
    assert_eq!(
        m.market
            .try_list_test_series(&Underlying::Xlm, &OptionKind::Put, &1_100_000, &(NOW + 30)),
        Err(Ok(Error::ExpiryOutOfRange))
    );
}

// --------------------------------------------------------------------- RFQ

#[test]
fn buy_put_moves_premium_and_locks_collateral() {
    let m = setup();
    let id = m.put(1_100_000);
    let (t0, v0) = (m.usdc.balance(&m.taker), m.vault(&m.usdc));
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    let pos_id = m.fill(&q);
    assert_eq!(m.usdc.balance(&m.taker), t0 - 2 * S);
    // maker vault: -110 collateral +2 premium
    assert_eq!(m.vault(&m.usdc), v0 - 110 * S + 2 * S);
    let p = m.market.position(&pos_id);
    assert_eq!(
        (p.holder.clone(), p.writer.clone(), p.collateral),
        (m.taker.clone(), m.maker.clone(), 110 * S)
    );
    assert_eq!(m.market.open_interest(&id), 1000 * S);
    assert!(m.market.nonce_used(&m.maker, &q.nonce));
    assert_eq!(m.market.expiry_positions(&Underlying::Xlm, &EXP).len(), 1);
}

#[test]
fn fill_requires_taker_auth_only() {
    let m = setup();
    let id = m.put(1_100_000);
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    let sig = m.sign(&q);
    m.market.fill_rfq(&m.taker, &q, &sig);
    let auths = m.env.auths();
    assert_eq!(
        auths.len(),
        1,
        "only the taker authorises; the maker authorised off-chain"
    );
    assert_eq!(auths[0].0, m.taker);
}

#[test]
fn fill_without_taker_auth_fails() {
    let m = setup();
    let id = m.put(1_100_000);
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    let sig = m.sign(&q);
    let other = Address::generate(&m.env);
    // only `other` signs, but `taker` is named as the taker
    m.env.mock_auths(&[MockAuth {
        address: &other,
        invoke: &MockAuthInvoke {
            contract: &m.market.address,
            fn_name: "fill_rfq",
            args: (m.taker.clone(), q.clone(), sig.clone()).into_val(&m.env),
            sub_invokes: &[],
        },
    }]);
    assert!(m.market.try_fill_rfq(&m.taker, &q, &sig).is_err());
}

#[test]
fn fill_emits_event() {
    let m = setup();
    let id = m.put(1_100_000);
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    let pos = m.fill(&q);
    let expected = Filled {
        position_id: pos,
        maker: m.maker.clone(),
        taker: m.taker.clone(),
        instrument: Instrument::Put(id),
        side: Side::TakerBuys,
        size: 1000 * S,
        premium: 2 * S,
        collateral_token: m.usdc.address.clone(),
        collateral: 110 * S,
        nonce: q.nonce,
    };
    let evs = m.env.events().all();
    assert!(evs
        .events()
        .iter()
        .any(|e| *e == expected.to_xdr(&m.env, &m.market.address)));
}

#[test]
fn bad_signature_rejected() {
    let m = setup();
    let id = m.put(1_100_000);
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    // signed by an unregistered key
    let wrong = SigningKey::from_bytes(&[9u8; 32]);
    assert!(m
        .market
        .try_fill_rfq(&m.taker, &q, &m.sign_with(&wrong, &q))
        .is_err());
    // valid signature on different terms (taker lowers the premium)
    let sig = m.sign(&q);
    let mut tampered = q.clone();
    tampered.premium = 1;
    assert!(m.market.try_fill_rfq(&m.taker, &tampered, &sig).is_err());
    assert!(
        !m.market.nonce_used(&m.maker, &q.nonce),
        "failed fills consume nothing"
    );
}

#[test]
fn signature_is_bound_to_this_contract() {
    let m = setup();
    let id = m.put(1_100_000);
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    // a second market deployment computes a different digest for the same quote
    let other = m.env.register(Market, (m.admin.clone(), m.market.config()));
    let other = MarketClient::new(&m.env, &other);
    assert_ne!(other.quote_digest(&q), m.market.quote_digest(&q));
}

#[test]
fn replayed_nonce_rejected() {
    let m = setup();
    let id = m.put(1_100_000);
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    let sig = m.sign(&q);
    m.market.fill_rfq(&m.taker, &q, &sig);
    assert_eq!(
        m.market.try_fill_rfq(&m.taker, &q, &sig),
        Err(Ok(Error::NonceUsed))
    );
}

#[test]
fn expired_and_long_lived_quotes_rejected() {
    let m = setup();
    let id = m.put(1_100_000);
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    at(&m.env, q.valid_until + 1);
    m.oracle
        .set(&Symbol::new(&m.env, "XLM"), &11_000_000_000_000);
    assert_eq!(m.try_fill(&q), Err(Ok(Error::QuoteExpired)));
    let mut q2 = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    q2.valid_until = m.env.ledger().timestamp() + 601;
    assert_eq!(m.try_fill(&q2), Err(Ok(Error::QuoteTtlTooLong)));
}

#[test]
fn wrong_taker_and_self_trade_rejected() {
    let m = setup();
    let id = m.put(1_100_000);
    let mut q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    q.taker = Some(Address::generate(&m.env));
    assert_eq!(m.try_fill(&q), Err(Ok(Error::WrongTaker)));
    let q2 = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    assert_eq!(
        m.market.try_fill_rfq(&m.maker, &q2, &m.sign(&q2)),
        Err(Ok(Error::SelfTrade))
    );
    // a quote reserved for this taker works
    let mut q3 = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    q3.taker = Some(m.taker.clone());
    m.fill(&q3);
}

#[test]
fn quote_underlying_and_expiry_must_match_the_series() {
    let m = setup();
    let id = m.put(1_100_000);
    let mut q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    q.underlying = Underlying::Btc;
    assert_eq!(m.try_fill(&q), Err(Ok(Error::InvalidInstrument)));
    let mut q2 = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    q2.expiry = EXP + 86_400;
    assert_eq!(m.try_fill(&q2), Err(Ok(Error::InvalidInstrument)));
}

#[test]
fn unknown_maker_rejected() {
    let m = setup();
    let id = m.put(1_100_000);
    let mut q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    q.maker = Address::generate(&m.env);
    assert_eq!(m.try_fill(&q), Err(Ok(Error::UnknownMaker)));
    m.market.remove_maker(&m.maker);
    let q2 = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
    assert_eq!(m.try_fill(&q2), Err(Ok(Error::UnknownMaker)));
}

#[test]
fn size_and_oi_caps() {
    let m = setup();
    let id = m.put(1_100_000);
    assert_eq!(
        m.try_fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 5 * S, 1)),
        Err(Ok(Error::SizeOutOfRange))
    );
    assert_eq!(
        m.try_fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 100_001 * S, 1)),
        Err(Ok(Error::SizeOutOfRange))
    );
    m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 100_000 * S, 1));
    m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 100_000 * S, 1));
    // 250k cap per series
    assert_eq!(
        m.try_fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 60_000 * S, 1)),
        Err(Ok(Error::CapExceeded))
    );
    m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 50_000 * S, 1));
}

#[test]
fn insufficient_collateral_rejected() {
    let m = setup();
    let id = m.put(1_100_000);
    // maker vault too small for the collateral
    m.market
        .maker_withdraw(&m.maker, &m.usdc.address, &(499_950 * S));
    assert_eq!(
        m.try_fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S)),
        Err(Ok(Error::InsufficientMakerBalance))
    );
    // taker writing a put without the USDC to secure it: token transfer fails
    let poor = Address::generate(&m.env);
    let q = m.quote(Instrument::Put(id), Side::TakerSells, 1000 * S, 2 * S);
    assert!(m.market.try_fill_rfq(&poor, &q, &m.sign(&q)).is_err());
}

#[test]
fn fills_close_to_expiry_rejected() {
    let m = setup();
    let id = m.put(1_100_000);
    at(&m.env, EXP - 60);
    m.oracle
        .set(&Symbol::new(&m.env, "XLM"), &11_000_000_000_000);
    assert_eq!(
        m.try_fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S)),
        Err(Ok(Error::SeriesClosed))
    );
}

#[test]
fn taker_sells_put_locks_taker_usdc() {
    let m = setup();
    let id = m.put(1_100_000);
    let (t0, v0) = (m.usdc.balance(&m.taker), m.vault(&m.usdc));
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerSells, 1000 * S, 3 * S));
    assert_eq!(m.usdc.balance(&m.taker), t0 - 110 * S + 3 * S);
    assert_eq!(m.vault(&m.usdc), v0 - 3 * S);
    let p = m.market.position(&pos);
    assert_eq!((p.holder, p.writer), (m.maker.clone(), m.taker.clone()));
}

#[test]
fn spreads_lock_only_max_loss() {
    let m = setup();
    let (c1, c2) = (m.call(1_100_000), m.call(1_200_000));
    let v0 = m.vault(&m.usdc);
    let pos = m.fill(&m.quote(Instrument::CallSpread(c1, c2), Side::TakerBuys, 1000 * S, S));
    // width 0.01 * 1000 = 10 USDC, not a naked call's unbounded exposure
    assert_eq!(m.market.position(&pos).collateral, 10 * S);
    assert_eq!(m.vault(&m.usdc), v0 - 10 * S + S);
    // both legs count towards OI
    assert_eq!(
        (m.market.open_interest(&c1), m.market.open_interest(&c2)),
        (1000 * S, 1000 * S)
    );
    let (p1, p2) = (m.put(1_000_000), m.put(1_100_000));
    let pos2 = m.fill(&m.quote(Instrument::PutSpread(p1, p2), Side::TakerSells, 1000 * S, S));
    assert_eq!(m.market.position(&pos2).collateral, 10 * S);
}

#[test]
fn invalid_spreads_and_instruments_rejected() {
    let m = setup();
    let (c1, c2, p1) = (m.call(1_100_000), m.call(1_200_000), m.put(1_000_000));
    let bad = [
        Instrument::CallSpread(c2, c1), // strikes reversed
        Instrument::CallSpread(c1, c1), // same strike
        Instrument::CallSpread(c1, p1), // mixed kinds
        Instrument::PutSpread(c1, c2),  // calls in a put spread
        Instrument::Put(c1),            // call series as a put
        Instrument::CallSpread(c1, m.call_on(1_200_000, EXP + 86_400)), // different expiries
    ];
    for ins in bad {
        assert_eq!(
            m.try_fill(&m.quote(ins, Side::TakerBuys, 1000 * S, S)),
            Err(Ok(Error::InvalidInstrument))
        );
    }
    assert_eq!(
        m.try_fill(&m.quote(Instrument::Put(999), Side::TakerBuys, 1000 * S, S)),
        Err(Ok(Error::UnknownSeries))
    );
}

impl M {
    fn call_on(&self, strike: i128, expiry: u64) -> u32 {
        self.market
            .list_series(&Underlying::Xlm, &OptionKind::Call, &strike, &expiry)
    }
}

#[test]
fn plain_calls_only_xlm_covered() {
    let m = setup();
    // BTC call cannot be a covered call
    let btc_call = m
        .market
        .list_series(&Underlying::Btc, &OptionKind::Call, &(44_000 * S), &EXP);
    assert_eq!(
        m.try_fill(&m.quote(
            Instrument::CoveredCall(btc_call),
            Side::TakerBuys,
            S / 100,
            S
        )),
        Err(Ok(Error::InvalidInstrument))
    );
    // XLM covered call written by the taker locks XLM
    let c = m.call(1_200_000);
    let x0 = m.xlm.balance(&m.taker);
    let pos = m.fill(&m.quote(Instrument::CoveredCall(c), Side::TakerSells, 1000 * S, S));
    assert_eq!(m.xlm.balance(&m.taker), x0 - 1000 * S);
    assert_eq!(m.market.position(&pos).collateral_token, m.xlm.address);
}

// -------------------------------------------------------------- settlement

#[test]
fn settle_and_claim_put_in_the_money() {
    let m = setup();
    let id = m.put(1_100_000);
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S));
    at(&m.env, EXP - 10);
    assert_eq!(m.market.try_settle_series(&id), Err(Ok(Error::NotExpired)));
    let st = m.settle_at(10_000_000_000_000); // 0.10
    assert_eq!(st.price, 1_000_000);
    assert_eq!(st.rule, SettlementRule::Median);
    let (t0, v0) = (m.usdc.balance(&m.taker), m.vault(&m.usdc));
    assert_eq!(m.market.claim(&pos), (10 * S, 100 * S));
    assert_eq!(m.usdc.balance(&m.taker), t0 + 10 * S);
    assert_eq!(m.vault(&m.usdc), v0 + 100 * S);
    assert_eq!(m.market.try_claim(&pos), Err(Ok(Error::AlreadyClaimed)));
    assert_eq!(m.market.open_interest(&id), 0);
    // settlement record is in contract storage (survives RPC retention)
    assert_eq!(
        m.market.settlement(&Underlying::Xlm, &EXP).unwrap().price,
        1_000_000
    );
    assert_eq!(
        m.guard
            .settlement(&Underlying::Xlm, &EXP)
            .unwrap()
            .used
            .len(),
        3
    );
}

#[test]
fn claim_spread_and_covered_call() {
    let m = setup();
    let (c1, c2) = (m.call(1_100_000), m.call(1_200_000));
    let cs = m.fill(&m.quote(Instrument::CallSpread(c1, c2), Side::TakerBuys, 1000 * S, S));
    let cc = m.fill(&m.quote(Instrument::CoveredCall(c1), Side::TakerSells, 1000 * S, S));
    m.settle_at(12_500_000_000_000); // 0.125: above both strikes
    assert_eq!(m.market.claim(&cs), (10 * S, 0)); // capped at width
                                                  // covered call 0.11 at 0.125: holder (maker) gets (0.015/0.125)*1000 = 120 XLM
    let x0 = m.xlm.balance(&m.taker);
    assert_eq!(m.market.claim(&cc), (120 * S, 880 * S));
    assert_eq!(m.xlm.balance(&m.taker), x0 + 880 * S);
}

#[test]
fn otm_position_returns_all_collateral() {
    let m = setup();
    let id = m.put(1_000_000);
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerSells, 1000 * S, S));
    m.settle_at(11_000_000_000_000);
    let t0 = m.usdc.balance(&m.taker);
    assert_eq!(m.market.claim(&pos), (0, 100 * S));
    assert_eq!(m.usdc.balance(&m.taker), t0 + 100 * S);
}

#[test]
fn claim_waits_for_oracle_agreement() {
    let m = setup();
    let id = m.put(1_100_000);
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S));
    // no fixings recorded at all and Reflector history unavailable -> delayed
    at(&m.env, EXP + 600);
    assert!(m.market.try_claim(&pos).is_err());
    assert_eq!(m.market.position(&pos).status, PositionStatus::Open);
}

#[test]
fn claim_is_permissionless_but_pays_parties() {
    let m = setup();
    let id = m.put(1_100_000);
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S));
    m.settle_at(10_000_000_000_000);
    m.env.set_auths(&[]); // nobody signs
    let t0 = m.usdc.balance(&m.taker);
    m.market.claim(&pos);
    assert_eq!(m.usdc.balance(&m.taker), t0 + 10 * S);
}

// ------------------------------------------------- claim_to (CAP-84 payouts)

fn has_event(m: &M, ev: &MuxedPayout) -> bool {
    m.env
        .events()
        .all()
        .events()
        .iter()
        .any(|e| *e == ev.to_xdr(&m.env, &m.market.address))
}

#[test]
fn claim_to_pays_the_owner_through_a_muxed_contract_address() {
    let m = setup();
    let id = m.put(1_100_000);
    // the taker is a contract (Address::generate): W... = taker + client id
    let ids = [0u64, 42, u64::MAX];
    let pos: std::vec::Vec<u64> = ids
        .iter()
        .map(|_| m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S)))
        .collect();
    m.settle_at(10_000_000_000_000); // 0.10: each put pays 10 USDC
    for (p, cid) in pos.iter().zip(ids) {
        let to = MuxedAddress::new(&m.taker, cid);
        assert!(std::string::ToString::to_string(&to.to_strkey()).starts_with('W'));
        let (t0, v0) = (m.usdc.balance(&m.taker), m.vault(&m.usdc));
        assert_eq!(m.market.claim_to(p, &to), (10 * S, 100 * S));
        // (auths and events describe the last invocation: check them first)
        // only the owner authorized
        assert_eq!(m.env.auths().len(), 1);
        assert_eq!(m.env.auths()[0].0, m.taker);
        let ok = has_event(
            &m,
            &MuxedPayout {
                position_id: *p,
                owner: m.taker.clone(),
                muxed_id: Some(cid),
                amount: 10 * S,
                token: m.usdc.address.clone(),
            },
        );
        assert!(ok);
        // funds land on the underlying contract; the maker side is paid as by claim
        assert_eq!(m.usdc.balance(&m.taker), t0 + 10 * S);
        assert_eq!(m.vault(&m.usdc), v0 + 100 * S);
        assert_eq!(m.market.position(p).status, PositionStatus::Claimed);
    }
}

#[test]
fn claim_to_writer_side_and_plain_address() {
    let m = setup();
    let id = m.put(1_000_000);
    // taker sells the put: the taker is the writer and gets the collateral back
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerSells, 1000 * S, S));
    m.settle_at(11_000_000_000_000); // OTM
    let t0 = m.usdc.balance(&m.taker);
    // a plain address is a valid MuxedAddress with no id
    assert_eq!(
        m.market.claim_to(&pos, MuxedAddress::from(&m.taker)),
        (0, 100 * S)
    );
    assert!(has_event(
        &m,
        &MuxedPayout {
            position_id: pos,
            owner: m.taker.clone(),
            muxed_id: None,
            amount: 100 * S,
            token: m.usdc.address.clone(),
        }
    ));
    assert_eq!(m.usdc.balance(&m.taker), t0 + 100 * S);
}

#[test]
fn claim_to_zero_payout_still_records_the_payout() {
    let m = setup();
    let id = m.put(1_000_000);
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S));
    m.settle_at(11_000_000_000_000); // OTM: holder gets 0
    let t0 = m.usdc.balance(&m.taker);
    assert_eq!(
        m.market.claim_to(&pos, MuxedAddress::new(&m.taker, 3)),
        (0, 100 * S)
    );
    assert!(has_event(
        &m,
        &MuxedPayout {
            position_id: pos,
            owner: m.taker.clone(),
            muxed_id: Some(3),
            amount: 0,
            token: m.usdc.address.clone(),
        }
    ));
    assert_eq!(m.usdc.balance(&m.taker), t0);
}

#[test]
fn claim_to_cannot_redirect_a_payout() {
    let m = setup();
    let id = m.put(1_100_000);
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S));
    m.settle_at(10_000_000_000_000);
    let stranger = Address::generate(&m.env);
    for to in [
        MuxedAddress::new(&stranger, 1),         // someone else's account
        MuxedAddress::new(&m.maker, 1),          // the maker: its payouts go to its vault
        MuxedAddress::new(&m.market.address, 1), // the market itself
    ] {
        assert_eq!(
            m.market.try_claim_to(&pos, &to),
            Err(Ok(Error::InvalidPayoutAddress))
        );
    }
    assert_eq!(m.market.position(&pos).status, PositionStatus::Open);
}

#[test]
fn claim_to_requires_the_owner_signature() {
    let m = setup();
    let id = m.put(1_100_000);
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S));
    m.settle_at(10_000_000_000_000);
    m.env.set_auths(&[]); // nobody signs
    assert!(m
        .market
        .try_claim_to(&pos, MuxedAddress::new(&m.taker, 1))
        .is_err());
    assert_eq!(m.market.position(&pos).status, PositionStatus::Open);
    // plain claim stays permissionless
    m.market.claim(&pos);
}

#[test]
fn claim_to_double_claim_and_unsettled() {
    let m = setup();
    let id = m.put(1_100_000);
    let a = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S));
    let b = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S));
    let to = MuxedAddress::new(&m.taker, 9);
    // before expiry: not settled
    assert_eq!(m.market.try_claim_to(&a, &to), Err(Ok(Error::NotExpired)));
    // after expiry with no oracle agreement: settlement delayed, nothing paid
    at(&m.env, EXP + 600);
    assert!(m.market.try_claim_to(&a, &to).is_err());
    assert_eq!(m.market.position(&a).status, PositionStatus::Open);
    m.settle_at(10_000_000_000_000);
    m.market.claim_to(&a, &to);
    assert_eq!(
        m.market.try_claim_to(&a, &to),
        Err(Ok(Error::AlreadyClaimed))
    );
    assert_eq!(m.market.try_claim(&a), Err(Ok(Error::AlreadyClaimed)));
    m.market.claim(&b);
    assert_eq!(
        m.market.try_claim_to(&b, &to),
        Err(Ok(Error::AlreadyClaimed))
    );
    assert_eq!(
        m.market.try_claim_to(&999, &to),
        Err(Ok(Error::UnknownPosition))
    );
}

#[test]
fn maker_vault_requires_maker_auth() {
    let m = setup();
    m.market.maker_withdraw(&m.maker, &m.usdc.address, &S);
    assert_eq!(m.env.auths()[0].0, m.maker);
    // anyone may fund a vault before `join_as_maker`, and take it back
    let stranger = Address::generate(&m.env);
    StellarAssetClient::new(&m.env, &m.usdc.address).mint(&stranger, &S);
    assert_eq!(m.market.maker_deposit(&stranger, &m.usdc.address, &S), S);
    assert_eq!(m.market.maker_withdraw(&stranger, &m.usdc.address, &S), 0);
    assert_eq!(m.usdc.balance(&stranger), S);
    assert_eq!(
        m.market
            .try_maker_withdraw(&m.maker, &m.usdc.address, &(10_000_000 * S)),
        Err(Ok(Error::InsufficientMakerBalance))
    );
    let junk = Address::generate(&m.env);
    assert_eq!(
        m.market.try_maker_deposit(&m.maker, &junk, &S),
        Err(Ok(Error::UnsupportedToken))
    );
}

#[test]
fn ttl_extension_keeps_records_alive() {
    let m = setup();
    let id = m.put(1_100_000);
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S));
    m.market.extend_ttl(
        &soroban_sdk::vec![&m.env, id],
        &soroban_sdk::vec![&m.env, pos],
    );
    // 50 days later the position is still readable (archived entries would panic)
    at(&m.env, EXP + 50 * 86_400);
    assert_eq!(m.market.position(&pos).id, pos);
}

// ----------------------------------------------- property: conservation ---

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]
    /// Random fills on every instrument, random settlement price. Invariants:
    /// payout <= collateral per position, holder + writer payouts == collateral,
    /// and the contract's token balances always equal maker vaults + locked
    /// collateral (nothing created or lost).
    #[test]
    fn conservation_of_funds(
        trades in prop::collection::vec((0u8..4, any::<bool>(), 10i128..20_000, 0i128..50), 1..8),
        settle in 5_000_000_000_000i128..20_000_000_000_000,
    ) {
        let m = setup();
        let (c1, c2, p1, p2) = (m.call(1_100_000), m.call(1_200_000), m.put(1_000_000), m.put(1_100_000));
        let mut positions = std::vec::Vec::new();
        for (kind, buys, size, prem) in trades {
            let ins = match kind {
                0 => Instrument::Put(p2),
                1 => Instrument::CoveredCall(c1),
                2 => Instrument::CallSpread(c1, c2),
                _ => Instrument::PutSpread(p1, p2),
            };
            let side = if buys { Side::TakerBuys } else { Side::TakerSells };
            positions.push(m.fill(&m.quote(ins, side, size * S, prem * S / 10)));
        }
        let held = |t: &TokenClient| t.balance(&m.market.address);
        let locked = |tok: &Address| positions.iter().map(|id| m.market.position(id))
            .filter(|p| p.collateral_token == *tok && p.status == PositionStatus::Open).map(|p| p.collateral).sum::<i128>();
        prop_assert_eq!(held(&m.usdc), m.vault(&m.usdc) + locked(&m.usdc.address));
        prop_assert_eq!(held(&m.xlm), m.vault(&m.xlm) + locked(&m.xlm.address));
        m.settle_at(settle);
        for id in &positions {
            let p = m.market.position(id);
            let (h, w) = m.market.claim(id);
            prop_assert!(h >= 0 && w >= 0 && h <= p.collateral);
            prop_assert_eq!(h + w, p.collateral);
        }
        prop_assert_eq!(held(&m.usdc), m.vault(&m.usdc));
        prop_assert_eq!(held(&m.xlm), m.vault(&m.xlm));
    }
}

// ------------------------------------------------------------ time travel ---

/// Every day from 2026-12-16 to 2027-01-29: list tomorrow's grid series, trade,
/// record fixings around 08:00 UTC, settle and claim. The ledger sequence moves
/// with the clock (5 s per ledger), so any entry whose TTL is too short would
/// be archived and this test would fail when touching it.
#[test]
fn every_day_until_2027_01_29() {
    let m = setup();
    let first_day = NOW - 9 * 3600; // 2026-12-16 00:00 UTC
    let last_day = 1_801_180_800; // 2027-01-29 00:00 UTC
    let x = Symbol::new(&m.env, "XLM");
    let mut day = first_day;
    let mut settled = 0;
    let mut first_pos = None;
    while day <= last_day {
        let exp = day + 86_400 + 8 * 3600; // tomorrow 08:00
        at(&m.env, day + 9 * 3600);
        let spot = 11_000_000_000_000 + ((day / 86_400) % 7) as i128 * 100_000_000_000;
        m.oracle.set(&x, &spot);
        let put = m
            .market
            .list_series(&Underlying::Xlm, &OptionKind::Put, &1_100_000, &exp);
        let n = m.nonce.get();
        m.nonce.set(n + 1);
        let q = Quote {
            underlying: Underlying::Xlm,
            expiry: exp,
            maker: m.maker.clone(),
            instrument: Instrument::Put(put),
            side: Side::TakerBuys,
            size: 100 * S,
            premium: S / 10,
            valid_until: day + 9 * 3600 + 60,
            nonce: n,
            taker: None,
        };
        let pos = m.fill(&q);
        first_pos.get_or_insert(pos);
        // fixings and settlement around tomorrow 08:00
        at(&m.env, exp - 600);
        m.oracle.set(&x, &spot);
        m.guard.record_fixing(&Underlying::Xlm, &exp);
        at(&m.env, exp + 200);
        m.guard.record_fixing(&Underlying::Xlm, &exp);
        let st = m.market.settle_series(&put);
        assert_eq!(st.price_14, spot);
        // alternate the two payout paths: plain claim and claim_to(W...:id)
        let (h, w) = if settled % 2 == 0 {
            m.market.claim(&pos)
        } else {
            let t0 = m.usdc.balance(&m.taker);
            let r = m.market.claim_to(&pos, MuxedAddress::new(&m.taker, settled as u64));
            assert_eq!(m.usdc.balance(&m.taker), t0 + r.0);
            r
        };
        assert_eq!(h + w, 110 * S / 10);
        // keeper: keep the first position's record alive
        m.market.extend_ttl(
            &soroban_sdk::vec![&m.env],
            &soroban_sdk::vec![&m.env, first_pos.unwrap()],
        );
        settled += 1;
        day += 86_400;
    }
    assert_eq!(settled, 45);
    assert_eq!(
        m.market.position(&first_pos.unwrap()).status,
        PositionStatus::Claimed
    );
}

// S3: an expiry's position list is stored in pages of 200, so a fill never
// rewrites an entry that grows without bound; the view concatenates pages.
#[test]
fn expiry_position_list_is_paged() {
    let m = setup();
    m.env.cost_estimate().budget().reset_unlimited();
    let id = m.put(1_000_000);
    let mut ids = std::vec::Vec::new();
    for _ in 0..450 {
        let q = m.quote(Instrument::Put(id), Side::TakerBuys, 10 * S, 0);
        ids.push(m.fill(&q));
    }
    let (u, e) = (Underlying::Xlm, EXP);
    assert_eq!(m.market.expiry_positions_pages(&u, &e), 3);
    assert_eq!(m.market.expiry_positions_page(&u, &e, &0).len(), 200);
    assert_eq!(m.market.expiry_positions_page(&u, &e, &1).len(), 200);
    assert_eq!(m.market.expiry_positions_page(&u, &e, &2).len(), 50);
    let all = m.market.expiry_positions(&u, &e);
    assert_eq!(all.len(), 450);
    for (i, pid) in ids.iter().enumerate() {
        assert_eq!(all.get(i as u32).unwrap(), *pid);
    }
    // TTL extension reaches every page; claims still work across pages
    m.market.extend_ttl(&soroban_sdk::vec![&m.env, id], &soroban_sdk::vec![&m.env]);
    m.settle_at(900_000_000_000);
    // put 0.10 × 10 XLM settled at 0.009: holder 0.91 USDC, writer 0.09 of the 1 USDC collateral
    assert_eq!(m.market.claim(&ids[449]), (9_100_000, 900_000));
}

mod limits;
mod makers;
mod tokens;

// -------------------------------------------------------------- lifetime (E12)

/// Live-until ledger of a contract's instance (instance().extend_ttl would also
/// extend the code, so an unchanged instance means no code bump either).
fn instance_live_until(env: &Env, c: &Address) -> u32 {
    use soroban_sdk::testutils::Deployer as _;
    env.ledger().sequence() + env.deployer().get_contract_instance_ttl(c)
}

#[test]
fn fills_fixings_settlement_and_claims_never_extend_code_or_instance() {
    // every instance starts at the 7-day minimum, far under the old 30-day
    // bump threshold: the old code extended instance + code to 60 days here
    let m = setup();
    let id = m.put(1_100_000);
    let (mk0, g0) = (instance_live_until(&m.env, &m.market.address), instance_live_until(&m.env, &m.guard.address));
    assert!(mk0 - m.env.ledger().sequence() < 30 * 17_280);
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S));
    let fill_rent = m.env.cost_estimate().resources().persistent_entry_rent_bumps;
    let st = m.settle_at(10_000_000_000_000); // two record_fixing + settle
    m.market.claim(&pos);
    m.market.extend_ttl(&soroban_sdk::vec![&m.env, id], &soroban_sdk::vec![&m.env, pos]);
    assert_eq!(st.price, 1_000_000);
    assert_eq!(instance_live_until(&m.env, &m.market.address), mk0, "market instance/code untouched");
    assert_eq!(instance_live_until(&m.env, &m.guard.address), g0, "guard instance/code untouched");
    // the fill only extends its own data entries (position, nonce, balances, series lists)
    assert!(fill_rent <= 12, "fill bumped {fill_rent} entries");
}

/// How long the network keeps what a user would miss. Written in days on purpose, not with the contract's constants.
#[test]
fn a_position_outlives_its_expiry_by_two_weeks_and_a_vault_lasts_120_days() {
    use soroban_sdk::testutils::storage::Persistent as _;
    const DAY: u32 = 86_400 / 5;
    let m = setup();
    let id = m.put(1_100_000);
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S));
    let ttl = |k: DataKey| m.env.as_contract(&m.market.address, || m.env.storage().persistent().get_ttl(&k));
    let to_expiry = ((EXP - NOW) / 5) as u32;
    for k in [
        DataKey::Position(pos),
        DataKey::Series(id),
        DataKey::OpenInterest(id),
        DataKey::ExpiryPositions(Underlying::Xlm, EXP),
    ] {
        assert_eq!(ttl(k), to_expiry + 14 * DAY);
    }
    let vault = DataKey::Balance(m.maker.clone(), m.usdc.address.clone());
    assert_eq!(ttl(vault.clone()), 120 * DAY);
    // it isn't extended at each trade (that would cost rent every time), only once half of it is used
    at(&m.env, NOW + 1_000);
    m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S));
    assert_eq!(ttl(vault), 120 * DAY - 200);
}

#[test]
fn no_contract_source_extends_instance_or_code() {
    for (name, src) in [
        ("market", include_str!("lib.rs")),
        ("tokens", include_str!("tokens.rs")),
        ("oracle_guard", include_str!("../../oracle_guard/src/lib.rs")),
    ] {
        for pat in ["instance().extend_ttl", ".instance()\n        .extend_ttl", "extend_ttl_for_code", "extend_ttl_for_contract_instance"] {
            assert!(!src.contains(pat), "{name} contains {pat:?}");
        }
    }
}
