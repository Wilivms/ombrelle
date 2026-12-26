//! Option tokens (tokens.rs): real `option_token` contracts deployed by the
//! market from the WASM built by build.rs.

use super::*;
use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
use soroban_sdk::testutils::AuthorizedFunction;

const TOKEN_WASM: &[u8] =
    include_bytes!("../../../option_token/target/wasm32v1-none/release/option_token.wasm");

mod token {
    soroban_sdk::contractimport!(
        file = "../option_token/target/wasm32v1-none/release/option_token.wasm"
    );
}

fn enable(m: &M) {
    let hash = m.env.deployer().upload_contract_wasm(TOKEN_WASM);
    m.market.set_token_wasm(&hash);
}

fn tsetup() -> M {
    let m = setup();
    enable(&m);
    m
}

impl M {
    fn pool(&self, ins: &Instrument) -> TokenPool {
        self.market.token_pool(ins).unwrap()
    }
    fn long(&self, ins: &Instrument) -> token::Client<'static> {
        token::Client::new(&self.env, &self.pool(ins).long)
    }
    fn short(&self, ins: &Instrument) -> token::Client<'static> {
        token::Client::new(&self.env, &self.pool(ins).short)
    }
    fn fill_as(&self, taker: &Address, q: &Quote) -> u64 {
        self.market.fill_rfq(taker, q, &self.sign(q))
    }
    fn plain(&self, a: &Address) -> MuxedAddress {
        a.clone().into()
    }
    fn settle_only(&self, price_14: i128) {
        self.settle_at(price_14);
    }
    /// USDC the market holds = maker vaults + USDC pools (single maker here).
    fn usdc_conserved(&self, pools: &[Instrument]) {
        let pooled: i128 = pools
            .iter()
            .map(|i| self.pool(i))
            .filter(|p| p.collateral_token == self.usdc.address)
            .map(|p| p.collateral)
            .sum();
        assert_eq!(
            self.usdc.balance(&self.market.address),
            self.vault(&self.usdc) + pooled,
            "market USDC = vault + pools"
        );
    }
}

// ------------------------------------------------------------- primary fills

#[test]
fn tokens_are_off_until_the_admin_sets_the_wasm() {
    let m = setup();
    let ins = Instrument::Put(m.put(1_100_000));
    let id = m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 2 * S));
    assert_eq!(m.market.position(&id).status, PositionStatus::Open);
    assert_eq!(m.market.token_pool(&ins), None);
    assert_eq!(m.market.token_wasm(), None);
}

#[test]
fn set_token_wasm_is_admin_only() {
    let m = setup();
    let hash = m.env.deployer().upload_contract_wasm(TOKEN_WASM);
    m.env.set_auths(&[]);
    assert!(m.market.try_set_token_wasm(&hash).is_err());
}

#[test]
fn buying_mints_long_to_the_buyer_and_short_to_the_writer() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_050_000));
    let vault0 = m.vault(&m.usdc);
    let id = m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 2 * S));
    let pos = m.market.position(&id);
    assert_eq!(pos.status, PositionStatus::Tokenized);
    let (long, short) = (m.long(&ins), m.short(&ins));
    assert_eq!(long.balance(&m.taker), 1000 * S);
    assert_eq!(short.balance(&m.maker), 1000 * S);
    assert_eq!(long.decimals(), 7);
    assert_eq!(long.name(), String::from_str(&m.env, "oXLM-P-0.105-17DEC26-L"));
    assert_eq!(long.symbol(), String::from_str(&m.env, "oXLMP-L"));
    assert_eq!(short.name(), String::from_str(&m.env, "oXLM-P-0.105-17DEC26-S"));
    assert_eq!(long.owner(), m.market.address);
    let p = m.pool(&ins);
    assert_eq!((p.collateral, p.long_supply, p.short_supply), (105 * S, 1000 * S, 1000 * S));
    // collateral locked as before; premium credited
    assert_eq!(m.vault(&m.usdc), vault0 - 105 * S + 2 * S);
    // a tokenised position is redeemed, never claimed
    m.settle_only(10_000_000_000_000);
    assert_eq!(
        m.market.try_claim(&id),
        Err(Ok(Error::PositionTokenized))
    );
}

#[test]
fn token_names_cover_every_instrument() {
    let m = tsetup();
    let c = m.call(1_200_000);
    let (lo, hi) = (m.call(1_100_000), m.call(1_150_000));
    let (plo, phi) = (m.put(1_000_000), m.put(1_100_000));
    for (ins, name) in [
        (Instrument::CoveredCall(c), "oXLM-C-0.12-17DEC26-L"),
        (Instrument::CallSpread(lo, hi), "oXLM-CS-0.11/0.115-17DEC26-L"),
        (Instrument::PutSpread(plo, phi), "oXLM-PS-0.1/0.11-17DEC26-L"),
    ] {
        m.fill(&m.quote(ins.clone(), Side::TakerBuys, 100 * S, S));
        assert_eq!(m.long(&ins).name(), String::from_str(&m.env, name));
    }
    let b = m
        .market
        .list_series(&Underlying::Btc, &OptionKind::Put, &(40_000 * S), &EXP);
    let ins = Instrument::Put(b);
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, S / 100, S));
    assert_eq!(m.short(&ins).name(), String::from_str(&m.env, "oBTC-P-40000-17DEC26-S"));
    assert_eq!(m.short(&ins).symbol(), String::from_str(&m.env, "oBTCP-S"));
}

#[test]
fn civil_dates() {
    use crate::tokens::names::civil;
    assert_eq!(civil(0), (1970, 1, 1));
    assert_eq!(civil(EXP / 86_400), (2026, 12, 17));
    assert_eq!(civil(1_801_382_400 / 86_400), (2027, 1, 31));
    assert_eq!(civil(1_709_164_800 / 86_400), (2024, 2, 29));
}

// --------------------------------------------- transfer, settle, redeem

#[test]
fn transferred_long_is_redeemed_by_its_new_holder() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_100_000));
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 2 * S));
    let friend = Address::generate(&m.env);
    m.long(&ins).transfer(&m.taker, &friend, &(400 * S));
    // settles at 0.10: put pays 0.01 per XLM
    m.settle_only(10_000_000_000_000);
    let got = m
        .market
        .redeem_long(&friend, &ins, &(400 * S), m.plain(&friend));
    assert_eq!(got, 4 * S);
    assert_eq!(m.usdc.balance(&friend), 4 * S);
    let got = m
        .market
        .redeem_long(&m.taker, &ins, &(600 * S), m.plain(&m.taker));
    assert_eq!(got, 6 * S);
    // the maker's SHORT through the keeper path goes back to its vault
    let v0 = m.vault(&m.usdc);
    assert_eq!(m.market.redeem_for(&m.maker, &ins), (0, 100 * S));
    assert_eq!(m.vault(&m.usdc), v0 + 100 * S);
    let p = m.pool(&ins);
    assert_eq!((p.collateral, p.long_supply, p.short_supply), (0, 0, 0));
    m.usdc_conserved(&[ins]);
}

#[test]
fn redeem_needs_the_holder_signature_and_its_own_address() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_100_000));
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 2 * S));
    m.settle_only(10_000_000_000_000);
    let thief = Address::generate(&m.env);
    // paying anyone else is refused, muxed or not
    assert_eq!(
        m.market
            .try_redeem_long(&m.taker, &ins, &(10 * S), m.plain(&thief)),
        Err(Ok(Error::InvalidPayoutAddress))
    );
    // the holder must sign
    m.env.set_auths(&[]);
    assert!(m
        .market
        .try_redeem_long(&m.taker, &ins, &(10 * S), m.plain(&m.taker))
        .is_err());
}

#[test]
fn redeem_to_a_muxed_address_of_the_holder() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_100_000));
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 2 * S));
    m.settle_only(10_000_000_000_000);
    let to = MuxedAddress::new(m.taker.clone(), 42);
    m.market.redeem_long(&m.taker, &ins, &(1000 * S), &to);
    let events = m.env.events().all();
    assert_eq!(m.usdc.balance(&m.taker), 100_000 * S - 2 * S + 10 * S);
    let ev = crate::tokens::Redeemed {
        holder: m.taker.clone(),
        instrument: ins.clone(),
        leg: Leg::Long,
        amount: 1000 * S,
        payout: 10 * S,
        token: m.usdc.address.clone(),
        muxed_id: Some(42),
        to_vault: false,
    };
    let found = events.events().iter().any(|e| {
        *e == ev.to_xdr(&m.env, &m.market.address)
    });
    assert!(found, "Redeemed event with muxed id 42");
    // another account's muxed address is refused
    let other = MuxedAddress::new(Address::generate(&m.env), 42);
    assert_eq!(
        m.market.try_redeem_short(&m.maker, &ins, &S, &other),
        Err(Ok(Error::InvalidPayoutAddress))
    );
}

#[test]
fn double_redeem_and_wrong_token_fail() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_100_000));
    let other = Instrument::Put(m.put(1_050_000));
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 2 * S));
    m.settle_only(10_000_000_000_000);
    let to = m.plain(&m.taker);
    m.market.redeem_long(&m.taker, &ins, &(1000 * S), &to);
    // nothing left: more than the remaining supply
    assert_eq!(
        m.market.try_redeem_long(&m.taker, &ins, &S, &to),
        Err(Ok(Error::InvalidAmount))
    );
    // an instrument with no tokens
    assert_eq!(
        m.market.try_redeem_long(&m.taker, &other, &S, &to),
        Err(Ok(Error::NotTokenized))
    );
    // the taker holds no SHORT: the burn fails, nothing is paid
    let before = m.usdc.balance(&m.taker);
    assert!(m.market.try_redeem_short(&m.taker, &ins, &S, &to).is_err());
    assert_eq!(m.usdc.balance(&m.taker), before);
    // keeper path is idempotent
    m.market.redeem_for(&m.maker, &ins);
    assert_eq!(m.market.redeem_for(&m.maker, &ins), (0, 0));
    assert_eq!(m.market.redeem_for(&m.taker, &ins), (0, 0));
}

#[test]
fn redemption_waits_for_settlement() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_100_000));
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 2 * S));
    let to = m.plain(&m.taker);
    assert_eq!(
        m.market.try_redeem_long(&m.taker, &ins, &S, &to),
        Err(Ok(Error::NotExpired))
    );
    assert_eq!(m.market.try_redeem_for(&m.taker, &ins), Err(Ok(Error::NotExpired)));
}

// ------------------------------------------------------------ redeem_pair

#[test]
fn redeem_pair_returns_collateral_before_expiry() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_100_000));
    // taker writes: holds SHORT; buy LONG from someone: here the taker also
    // receives LONG from a second fill where it buys
    m.fill(&m.quote(ins.clone(), Side::TakerSells, 500 * S, S));
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 300 * S, S));
    let (long, short) = (m.long(&ins), m.short(&ins));
    // the maker held LONG 500 then wrote 300: netted 300 pairs into its vault
    assert_eq!(long.balance(&m.maker), 200 * S);
    assert_eq!(short.balance(&m.maker), 0);
    assert_eq!((long.balance(&m.taker), short.balance(&m.taker)), (300 * S, 500 * S));
    let series = match ins {
        Instrument::Put(id) => id,
        _ => unreachable!(),
    };
    let oi0 = m.market.open_interest(&series);
    let before = m.usdc.balance(&m.taker);
    let got = m
        .market
        .redeem_pair(&m.taker, &ins, &(300 * S), m.plain(&m.taker));
    assert_eq!(got, 33 * S);
    assert_eq!(m.usdc.balance(&m.taker), before + 33 * S);
    assert_eq!(m.market.open_interest(&series), oi0 - 300 * S);
    assert_eq!((long.balance(&m.taker), short.balance(&m.taker)), (0, 200 * S));
    let p = m.pool(&ins);
    assert_eq!((p.collateral, p.long_supply, p.short_supply), (22 * S, 200 * S, 200 * S));
    m.usdc_conserved(&[ins]);
}

#[test]
fn redeem_pair_after_settlement_pays_both_legs() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_100_000));
    m.fill(&m.quote(ins.clone(), Side::TakerSells, 500 * S, S));
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 300 * S, S));
    m.settle_only(10_000_000_000_000);
    // 300 pairs: LONG pays 3, SHORT pays 30, together the 33 of collateral
    let got = m
        .market
        .redeem_pair(&m.taker, &ins, &(300 * S), m.plain(&m.taker));
    assert_eq!(got, 33 * S);
}

// ------------------------------------------------------------ early exit

#[test]
fn taker_sells_long_back_and_the_maker_nets_its_short() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_100_000));
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 2 * S));
    let v0 = m.vault(&m.usdc);
    let t0 = m.usdc.balance(&m.taker);
    // partial exit: the maker bids 0.5 for 400 LONG
    let q = m.quote(ins.clone(), Side::TakerSellsLong, 400 * S, S / 2);
    assert_eq!(m.fill(&q), 0);
    assert_eq!(m.usdc.balance(&m.taker), t0 + S / 2);
    let (long, short) = (m.long(&ins), m.short(&ins));
    assert_eq!(long.balance(&m.taker), 600 * S);
    // maker held 1000 SHORT + 400 LONG: 400 pairs netted -> 44 USDC back to the vault
    assert_eq!((long.balance(&m.maker), short.balance(&m.maker)), (0, 600 * S));
    assert_eq!(m.vault(&m.usdc), v0 - S / 2 + 44 * S);
    let p = m.pool(&ins);
    assert_eq!((p.collateral, p.long_supply), (66 * S, 600 * S));
    m.usdc_conserved(core::slice::from_ref(&ins));
    // only the taker signed, and only the market call: no token auth needed
    let q = m.quote(ins.clone(), Side::TakerSellsLong, 100 * S, 0);
    m.fill(&q);
    let auths = m.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, m.taker);
    match &auths[0].1.function {
        AuthorizedFunction::Contract((c, f, _)) => {
            assert_eq!(*c, m.market.address);
            assert_eq!(*f, Symbol::new(&m.env, "fill_rfq"));
        }
        _ => panic!("unexpected auth"),
    }
    assert!(auths[0].1.sub_invocations.is_empty());
}

#[test]
fn writer_buys_back_its_short() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_100_000));
    // the taker writes 1000 puts: locks 110 USDC, gets SHORT; the maker holds LONG
    m.fill(&m.quote(ins.clone(), Side::TakerSells, 1000 * S, 2 * S));
    let t0 = m.usdc.balance(&m.taker);
    let v0 = m.vault(&m.usdc);
    // buy back 250 for a premium of 0.4: collateral 27.5 comes back
    let q = m.quote(ins.clone(), Side::TakerBuysBack, 250 * S, 4 * S / 10);
    assert_eq!(m.fill(&q), 0);
    assert_eq!(m.usdc.balance(&m.taker), t0 + 275 * S / 10 - 4 * S / 10);
    let (long, short) = (m.long(&ins), m.short(&ins));
    assert_eq!(short.balance(&m.taker), 750 * S);
    // maker: 1000 LONG + 250 SHORT -> 250 netted, collateral back
    assert_eq!((long.balance(&m.maker), short.balance(&m.maker)), (750 * S, 0));
    assert_eq!(m.vault(&m.usdc), v0 - 275 * S / 10 + 4 * S / 10 + 275 * S / 10);
    m.usdc_conserved(&[ins]);
}

#[test]
fn covered_call_buy_back_returns_xlm() {
    let m = tsetup();
    let ins = Instrument::CoveredCall(m.call(1_200_000));
    m.fill(&m.quote(ins.clone(), Side::TakerSells, 1000 * S, 3 * S));
    let x0 = m.xlm.balance(&m.taker);
    let q = m.quote(ins.clone(), Side::TakerBuysBack, 1000 * S, S);
    m.fill(&q);
    assert_eq!(m.xlm.balance(&m.taker), x0 + 1000 * S);
    assert_eq!(m.pool(&ins).collateral, 0);
}

#[test]
fn secondary_trades_need_tokens_and_respect_cutoff_and_caps() {
    let m = setup();
    let ins = Instrument::Put(m.put(1_100_000));
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 2 * S));
    let q = m.quote(ins.clone(), Side::TakerSellsLong, 100 * S, S);
    assert_eq!(m.try_fill(&q), Err(Ok(Error::NotTokenized)));
    enable(&m);
    let ins2 = Instrument::Put(m.put(1_050_000));
    m.fill(&m.quote(ins2.clone(), Side::TakerBuys, 1000 * S, 2 * S));
    let q = m.quote(ins2.clone(), Side::TakerSellsLong, S, 0);
    assert_eq!(m.try_fill(&q), Err(Ok(Error::SizeOutOfRange)));
    // more than the taker holds: the token move fails
    let q = m.quote(ins2.clone(), Side::TakerSellsLong, 2000 * S, 0);
    assert!(m.try_fill(&q).is_err());
    at(&m.env, EXP - 30);
    let q = m.quote(ins2.clone(), Side::TakerSellsLong, 100 * S, 0);
    assert_eq!(m.try_fill(&q), Err(Ok(Error::SeriesClosed)));
}

// ------------------------------------------------------------- migration

#[test]
fn every_position_type_migrates_and_pays_like_a_claim() {
    // The same fills twice: run A claims the positions, run B migrates them
    // to tokens and redeems. A buyer and a separate writer face the maker on
    // each instrument, so the maker's LONG + SHORT net at migration while each
    // taker keeps one leg. Every party must end with exactly the same funds.
    let price = 11_250_000_000_000; // 0.1125
    let run = |tokenise: bool| -> std::vec::Vec<i128> {
        let m = setup();
        let writer = Address::generate(&m.env);
        StellarAssetClient::new(&m.env, &m.usdc.address).mint(&writer, &(100_000 * S));
        StellarAssetClient::new(&m.env, &m.xlm.address).mint(&writer, &(100_000 * S));
        let put = Instrument::Put(m.put(1_150_000));
        let cc = Instrument::CoveredCall(m.call(1_100_000));
        let cs = Instrument::CallSpread(m.call(1_050_000), m.call(1_150_000));
        let ps = Instrument::PutSpread(m.put(1_050_000), m.put(1_200_000));
        let all = [put, cc, cs, ps];
        let mut ids = std::vec::Vec::new();
        for ins in &all {
            ids.push(m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1234 * S + 5, 3 * S)));
            ids.push(m.fill_as(&writer, &m.quote(ins.clone(), Side::TakerSells, 1234 * S + 5, 2 * S)));
        }
        if tokenise {
            enable(&m);
            for id in &ids {
                m.market.tokenize_position(id);
                assert_eq!(m.market.position(id).status, PositionStatus::Tokenized);
            }
            assert_eq!(
                m.market.try_tokenize_position(&ids[0]),
                Err(Ok(Error::PositionTokenized))
            );
            for ins in &all {
                // the maker held both legs: fully netted at migration
                assert_eq!(m.long(ins).balance(&m.maker), 0);
                assert_eq!(m.short(ins).balance(&m.maker), 0);
            }
        }
        m.settle_only(price);
        if tokenise {
            for ins in &all {
                m.market.redeem_for(&m.taker, ins);
                m.market.redeem_for(&writer, ins);
                m.market.redeem_for(&m.maker, ins);
                let p = m.pool(ins);
                assert_eq!((p.collateral, p.long_supply, p.short_supply), (0, 0, 0));
            }
        } else {
            for id in &ids {
                m.market.claim(id);
            }
        }
        std::vec![
            m.usdc.balance(&m.taker),
            m.xlm.balance(&m.taker),
            m.usdc.balance(&writer),
            m.xlm.balance(&writer),
            m.vault(&m.usdc),
            m.vault(&m.xlm),
            m.usdc.balance(&m.market.address),
            m.xlm.balance(&m.market.address),
        ]
    };
    assert_eq!(run(false), run(true));
}

#[test]
fn migration_is_permissionless_but_only_before_expiry() {
    let m = setup();
    let ins = Instrument::Put(m.put(1_100_000));
    let id = m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 2 * S));
    let id2 = m.fill(&m.quote(ins.clone(), Side::TakerBuys, 500 * S, S));
    assert_eq!(m.market.try_tokenize_position(&id), Err(Ok(Error::TokensDisabled)));
    enable(&m);
    m.env.set_auths(&[]); // nobody signs
    m.market.tokenize_position(&id);
    assert_eq!(m.long(&ins).balance(&m.taker), 1000 * S);
    at(&m.env, EXP);
    assert_eq!(m.market.try_tokenize_position(&id2), Err(Ok(Error::SeriesClosed)));
    // the position left out keeps the claim path
    m.env.mock_all_auths();
    m.settle_only(10_000_000_000_000);
    assert_eq!(m.market.claim(&id2), (5 * S, 50 * S));
    assert_eq!(m.market.redeem_for(&m.taker, &ins), (10 * S, 0));
}

#[test]
fn tokenised_fills_stay_in_the_paged_expiry_list() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_100_000));
    for _ in 0..(POSITIONS_PAGE + 3) {
        m.fill(&m.quote(ins.clone(), Side::TakerBuys, 10 * S, 0));
    }
    assert_eq!(m.market.expiry_positions_pages(&Underlying::Xlm, &EXP), 2);
    assert_eq!(
        m.market.expiry_positions(&Underlying::Xlm, &EXP).len(),
        POSITIONS_PAGE + 3
    );
    assert_eq!(m.long(&ins).total_supply(), (POSITIONS_PAGE as i128 + 3) * 10 * S);
}

// ------------------------------------------------------------- rounding

proptest! {
    #![proptest_config(ProptestConfig::with_cases(24))]
    /// Holders redeem in arbitrary slices: no payout ever exceeds the pool,
    /// the last unit takes the dust, the pool ends empty, and every holder
    /// gets at least its floor share.
    #[test]
    fn rounding_never_overdraws(
        sizes in prop::collection::vec(10i128..5_000, 1..5),
        cuts in prop::collection::vec(1i128..997, 1..6),
        price in 900_000i128..1_300_000,
    ) {
        let m = tsetup();
        let ins = Instrument::Put(m.put(1_100_000));
        let holders: std::vec::Vec<Address> = sizes.iter().map(|_| Address::generate(&m.env)).collect();
        let mut total = 0;
        for (h, sz) in holders.iter().zip(sizes.iter()) {
            let amount = sz * S + 3; // odd sizes: collateral rounds up per fill
            m.fill(&m.quote(ins.clone(), Side::TakerBuys, amount, 0));
            m.long(&ins).transfer(&m.taker, h, &amount);
            total += amount;
        }
        m.settle_only(price * 10_000_000);
        let pool0 = m.pool(&ins);
        prop_assert_eq!(pool0.collateral, m.usdc.balance(&m.market.address) - m.vault(&m.usdc));
        let mut paid = 0;
        for (h, sz) in holders.iter().zip(sizes.iter()) {
            let mut left = sz * S + 3;
            for c in &cuts {
                let a = (left * c / 1000).max(1).min(left);
                paid += m.market.redeem_long(h, &ins, &a, m.plain(h));
                left -= a;
                if left == 0 { break; }
            }
            if left > 0 {
                paid += m.market.redeem_long(h, &ins, &left, m.plain(h));
            }
        }
        let (_, short) = m.market.redeem_for(&m.maker, &ins);
        let p = m.pool(&ins);
        prop_assert_eq!(p.collateral, 0);
        prop_assert_eq!(p.long_supply, 0);
        prop_assert_eq!(paid + short, pool0.collateral);
        let fair = Payoff::Put { k: 1_100_000 }.payoff(total, price).unwrap();
        prop_assert!(paid <= fair.min(pool0.collateral));
        prop_assert!(paid + sizes.len() as i128 * cuts.len() as i128 + 1 >= fair.min(pool0.collateral));
        m.usdc_conserved(&[ins]);
    }
}

// ------------------------------------------------------ dates and TTL

#[test]
fn tokens_work_for_every_daily_expiry_until_2027_01_31() {
    // One tokenised round per day: list the next 08:00 expiry, fill, exit,
    // settle, redeem. Ledger time stands in for faketime.
    let m = tsetup();
    let mut day = NOW / 86_400;
    let last = 1_801_382_400 / 86_400; // 2027-01-31
    while day <= last {
        let t0 = day * 86_400 + 9 * 3600;
        let exp = (day + 1) * 86_400 + 8 * 3600;
        at(&m.env, t0);
        m.oracle.set(&Symbol::new(&m.env, "XLM"), &11_000_000_000_000);
        let id = m
            .market
            .list_series(&Underlying::Xlm, &OptionKind::Put, &1_100_000, &exp);
        let ins = Instrument::Put(id);
        m.fill(&m.quote(ins.clone(), Side::TakerBuys, 100 * S, S / 10));
        m.fill(&m.quote(ins.clone(), Side::TakerSellsLong, 40 * S, S / 20));
        let pool = m.pool(&ins);
        assert_eq!(pool.expiry, exp);
        at(&m.env, exp - 600);
        m.oracle.set(&Symbol::new(&m.env, "XLM"), &10_000_000_000_000);
        m.guard.record_fixing(&Underlying::Xlm, &exp);
        at(&m.env, exp + 30);
        m.guard.record_fixing(&Underlying::Xlm, &exp);
        at(&m.env, exp + 600);
        assert_eq!(m.market.redeem_for(&m.taker, &ins), (6 * S / 10, 0));
        // the maker netted 40 pairs; its 60 SHORT pay 0.10 each
        assert_eq!(m.market.redeem_for(&m.maker, &ins), (0, 6 * S));
        day += 1;
    }
}

#[test]
fn pool_and_token_ttl_reach_past_expiry() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_100_000));
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 100 * S, 0));
    let pool = m.pool(&ins);
    m.market.extend_token_ttl(&soroban_sdk::vec![&m.env, ins.clone()]);
    let want = ((EXP - NOW) / 5) as u32 + 14 * 17_280;
    let ttl = m.env.as_contract(&m.market.address, || {
        m.env.storage().persistent().get_ttl(&DataKey::Tokens(ins.clone()))
    });
    assert!(ttl >= want / 2, "pool ttl {ttl}");
    // token instances and code are the keeper's (ExtendFootprintTTL, E12): the market never extends them
    let inst = m.env.as_contract(&pool.long, || m.env.storage().instance().get_ttl());
    assert!(inst <= 120_960, "token instance ttl {inst}");
}

#[test]
fn netting_does_not_free_a_self_registered_makers_share_of_the_cap() {
    // B writes 20 000, then buys 5 000 back: its LONG nets against its SHORT
    // and open interest falls, but the gross count it may open stays used
    let m = tsetup();
    let (b, kb) = m.open_maker(60, 5_000 * S);
    let id = m.put(1_000_000);
    let ins = Instrument::Put(id);
    assert!(m.try_fill_as(&b, &kb, m.quote(ins.clone(), Side::TakerBuys, 20_000 * S, S)).is_ok());
    assert!(m.try_fill_as(&b, &kb, m.quote(ins.clone(), Side::TakerSells, 5_000 * S, S)).is_ok());
    assert!(m.market.open_interest(&id) < 25_000 * S, "netted");
    assert_eq!(m.market.open_maker_oi(&id, &Some(b.clone())), 25_000 * S);
    assert_eq!(
        m.try_fill_as(&b, &kb, m.quote(ins, Side::TakerBuys, 10 * S, S)),
        Err(Ok(Error::OpenMakerCapExceeded))
    );
}

/// Selling back and buying back have their own copy of the size and series checks, and of the vault's events.
#[test]
fn early_exit_limits_and_vault_events() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_100_000));
    for _ in 0..2 {
        m.fill(&m.quote(ins.clone(), Side::TakerBuys, 100_000 * S, 2 * S));
    }
    let said = |delta: i128, balance: i128| {
        let e = MakerFunds { maker: m.maker.clone(), token: m.usdc.address.clone(), delta, balance };
        m.env.events().all().events().contains(&e.to_xdr(&m.env, &m.market.address))
    };
    let sell = |size: i128, premium: i128| m.quote(ins.clone(), Side::TakerSellsLong, size, premium);
    assert_eq!(m.try_fill(&sell(10 * S - 1, S)), Err(Ok(Error::SizeOutOfRange)));
    assert_eq!(m.try_fill(&sell(100_000 * S + 1, S)), Err(Ok(Error::SizeOutOfRange)));
    // signed for another asset or another day than the option's: the agent's limits are checked on these two fields
    for f in [|q: &mut Quote| q.underlying = Underlying::Btc, |q: &mut Quote| q.expiry = EXP + 86_400] {
        let mut q = sell(10 * S, S);
        f(&mut q);
        assert_eq!(m.try_fill(&q), Err(Ok(Error::InvalidInstrument)));
    }
    let v = m.vault(&m.usdc);
    m.fill(&sell(10 * S, S));
    assert!(said(-S, v - S));
    m.fill(&sell(100_000 * S, 0));
    assert!(!said(0, v - S), "an event for nothing");

    // the other way: the taker wrote the put, and buys its obligation back
    m.fill(&m.quote(ins.clone(), Side::TakerSells, 1000 * S, S));
    let v = m.vault(&m.usdc);
    m.fill(&m.quote(ins.clone(), Side::TakerBuysBack, 1000 * S, 3 * S));
    assert!(said(-110 * S, v - 110 * S));
    assert!(said(3 * S, v - 107 * S));
}

#[test]
fn the_keeper_can_keep_a_pool_alive_and_the_wasm_is_public() {
    let m = tsetup();
    assert_eq!(m.market.token_wasm(), Some(m.env.deployer().upload_contract_wasm(TOKEN_WASM)));
    let ins = Instrument::Put(m.put(1_100_000));
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 2 * S));
    let ttl = || m.env.as_contract(&m.market.address, || m.env.storage().persistent().get_ttl(&DataKey::Tokens(ins.clone())));
    at(&m.env, EXP + 8 * 86_400);
    assert!(ttl() < 7 * 17_280);
    m.market.extend_token_ttl(&soroban_sdk::vec![&m.env, ins.clone()]);
    assert_eq!(ttl(), 14 * 17_280);
}

/// The date in a token's name, checked day by day against a calendar that is counted, not computed.
#[test]
fn token_dates_follow_the_calendar_until_2110() {
    let (mut y, mut month, mut d) = (1970i64, 1u32, 1u32);
    for days in 0..51_500 {
        assert_eq!(crate::tokens::names::civil(days), (y, month, d));
        let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
        let last = match month {
            2 => 28 + leap as u32,
            4 | 6 | 9 | 11 => 30,
            _ => 31,
        };
        d += 1;
        if d > last {
            (d, month) = (1, month + 1);
        }
        if month > 12 {
            (month, y) = (1, y + 1);
        }
    }
    assert!(y > 2110, "past 2100, which is not a leap year");
}

#[test]
fn a_pool_ends_empty_once_everyone_is_paid() {
    let m = tsetup();
    let ins = Instrument::Put(m.put(1_100_000));
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 2 * S));
    m.settle_only(10_000_000_000_000); // 0.10: pays 10 of the 110 locked
    assert_eq!(m.market.redeem_long(&m.taker, &ins, &(400 * S), m.plain(&m.taker)), 4 * S);
    let p = m.pool(&ins);
    assert_eq!((p.collateral, p.long_pool, p.short_pool), (106 * S, 6 * S, 100 * S));
    m.market.redeem_for(&m.taker, &ins);
    m.market.redeem_for(&m.maker, &ins);
    let p = m.pool(&ins);
    assert_eq!((p.collateral, p.long_pool, p.short_pool, p.long_supply, p.short_supply), (0, 0, 0, 0, 0));
}

#[test]
fn upgrade_replaces_the_code_and_only_the_admin_can() {
    let m = setup();
    let hash = m.env.deployer().upload_contract_wasm(TOKEN_WASM);
    m.env.set_auths(&[]);
    assert!(m.market.try_upgrade(&hash).is_err());
    m.env.mock_all_auths();
    m.market.upgrade(&hash);
    assert!(m.market.try_config().is_err(), "the market's functions are gone: the new code answers");
}
