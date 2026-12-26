//! Limits tested on both sides: the last value accepted and the first refused. Written from what mutation testing
//! (`cargo mutants`) could break without a test noticing (docs/DECISIONS.md E32).

use super::*;

#[test]
fn market_config_limits() {
    let m = setup();
    let good = m.market.config();
    let set = |f: &dyn Fn(&mut MarketConfig)| {
        let mut c = good.clone();
        f(&mut c);
        m.market.try_set_config(&c).map(|r| r.unwrap()).map_err(|e| e.unwrap())
    };
    let bad = Err(Error::InvalidConfig);
    assert_eq!(set(&|c| c.max_quote_ttl_secs = 0), bad);
    assert_eq!(set(&|c| c.max_quote_ttl_secs = 1), Ok(()));
    assert_eq!(set(&|c| c.max_quote_ttl_secs = 3600), Ok(()));
    assert_eq!(set(&|c| c.max_quote_ttl_secs = 3601), bad);
    assert_eq!(set(&|c| c.expiry_time_of_day_secs = 86_399), Ok(()));
    assert_eq!(set(&|c| c.expiry_time_of_day_secs = 86_400), bad);
    assert_eq!(set(&|c| c.max_horizon_secs = c.min_time_to_expiry_secs), bad);
    assert_eq!(set(&|c| c.max_horizon_secs = c.min_time_to_expiry_secs + 1), Ok(()));
    assert_eq!(set(&|c| c.fill_cutoff_secs = 0), bad);
    assert_eq!(set(&|c| c.fill_cutoff_secs = 1), Ok(()));
}

#[test]
fn underlying_params_limits() {
    let m = setup();
    let good = m.market.params(&Underlying::Xlm);
    let set = |f: &dyn Fn(&mut UnderlyingParams)| {
        let mut p = good.clone();
        f(&mut p);
        m.market.try_set_params(&Underlying::Xlm, &p).map(|r| r.unwrap()).map_err(|e| e.unwrap())
    };
    let bad = Err(Error::InvalidConfig);
    assert_eq!(set(&|p| p.strike_tick = 0), bad);
    assert_eq!(set(&|p| p.strike_tick = 1), Ok(()));
    assert_eq!(set(&|p| p.min_size = 0), bad);
    assert_eq!(set(&|p| p.min_size = 1), Ok(()));
    assert_eq!(set(&|p| p.max_size_per_fill = p.min_size - 1), bad);
    assert_eq!(set(&|p| p.max_size_per_fill = p.min_size), Ok(()));
    assert_eq!(set(&|p| p.max_oi_per_series = p.max_size_per_fill - 1), bad);
    assert_eq!(set(&|p| p.max_oi_per_series = p.max_size_per_fill), Ok(()));
}

/// A spread's collateral is only its width because both legs settle on one price, on one day.
#[test]
fn a_spread_needs_two_legs_of_the_same_kind_asset_and_day() {
    let m = setup();
    let list = |u: Underlying, k: OptionKind, strike: i128, expiry: u64| m.market.list_series(&u, &k, &strike, &expiry);
    let (put, call) = (OptionKind::Put, OptionKind::Call);
    let lo = m.put(1_000_000);
    let hi = m.put(1_100_000);
    let (call_lo, call_hi) = (m.call(1_000_000), m.call(1_100_000));
    let tomorrow = list(Underlying::Xlm, put, 1_100_000, EXP + 86_400);
    let btc = list(Underlying::Btc, put, 44_000 * S, EXP);
    let btc_call = list(Underlying::Btc, call, 44_000 * S, EXP);
    // the maker signed it: only the contract stands between a wrong instrument and a wrong collateral
    let fill = |i: Instrument| m.try_fill(&m.quote(i, Side::TakerBuys, 10 * S, S));
    let refused = Err(Ok(Error::InvalidInstrument));
    assert_eq!(fill(Instrument::PutSpread(lo, tomorrow)), refused);
    assert_eq!(fill(Instrument::PutSpread(lo, btc)), refused);
    assert_eq!(fill(Instrument::PutSpread(lo, call_hi)), refused);
    assert_eq!(fill(Instrument::PutSpread(call_lo, hi)), refused);
    assert_eq!(fill(Instrument::PutSpread(call_lo, call_hi)), refused);
    assert_eq!(fill(Instrument::CallSpread(lo, hi)), refused);
    assert_eq!(fill(Instrument::PutSpread(hi, lo)), refused);
    assert_eq!(fill(Instrument::PutSpread(lo, lo)), refused);
    assert_eq!(fill(Instrument::Put(call_lo)), refused);
    assert_eq!(fill(Instrument::CoveredCall(lo)), refused);
    assert_eq!(fill(Instrument::CoveredCall(btc_call)), refused);
    assert!(fill(Instrument::PutSpread(lo, hi)).is_ok());
    assert!(fill(Instrument::CallSpread(call_lo, call_hi)).is_ok());
}

// ------------------------------------------------------------- exact limits

#[test]
fn a_series_can_be_listed_up_to_the_exact_limits() {
    let m = setup();
    let put = |strike: i128, expiry: u64| m.market.try_list_series(&Underlying::Xlm, &OptionKind::Put, &strike, &expiry).map(|_| ());
    let go = |t: u64| {
        at(&m.env, t);
        m.oracle.set(&Symbol::new(&m.env, "XLM"), &11_000_000_000_000); // a fresh price: a new strike is checked against it
    };
    // strikes from half the spot price (0.11) to twice, included
    assert_eq!(put(550_000, EXP), Ok(()));
    assert_eq!(put(500_000, EXP), Err(Ok(Error::StrikeOutOfBand)));
    assert_eq!(put(2_200_000, EXP), Ok(()));
    assert_eq!(put(2_250_000, EXP), Err(Ok(Error::StrikeOutOfBand)));
    // an hour before the expiry, included
    go(EXP - 3600);
    assert_eq!(put(1_000_000, EXP), Ok(()));
    go(EXP - 3599);
    assert_eq!(put(1_050_000, EXP), Err(Ok(Error::ExpiryOutOfRange)));
    // and 35 days ahead at most, included
    go(EXP);
    assert_eq!(put(1_000_000, EXP + 35 * 86_400), Ok(()));
    assert_eq!(put(1_000_000, EXP + 36 * 86_400), Err(Ok(Error::ExpiryOutOfRange)));
}

#[test]
fn a_quote_is_good_until_its_last_second_and_for_ten_minutes_at_most() {
    let m = setup();
    let id = m.put(1_100_000);
    let quote = |valid_until: u64| {
        let mut q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S);
        q.valid_until = valid_until;
        q
    };
    assert!(m.try_fill(&quote(NOW)).is_ok());
    assert_eq!(m.try_fill(&quote(NOW - 1)), Err(Ok(Error::QuoteExpired)));
    assert_eq!(m.try_fill(&quote(NOW + 601)), Err(Ok(Error::QuoteTtlTooLong)));
    let last = quote(NOW + 600);
    assert!(m.try_fill(&last).is_ok());
    // the record that it was used outlives it by a day: it can't be used twice
    use soroban_sdk::testutils::storage::Temporary as _;
    let nonce = DataKey::Nonce(m.maker.clone(), last.nonce);
    let ttl = m.env.as_contract(&m.market.address, || m.env.storage().temporary().get_ttl(&nonce));
    assert_eq!(ttl, 600 / 5 + 17_280);
}

#[test]
fn nothing_settles_before_the_expiry_second() {
    let m = setup();
    m.put(1_100_000);
    let settle = || m.market.try_settle_expiry(&Underlying::Xlm, &EXP).map(|_| ());
    at(&m.env, EXP - 1);
    assert_eq!(settle(), Err(Ok(Error::NotExpired)));
    at(&m.env, EXP); // from here it is the oracle guard that says when the price is final
    assert_ne!(settle(), Err(Ok(Error::NotExpired)));
}

/// The indexer rebuilds every vault from these events: each amount, sign and balance counts.
#[test]
fn vault_events_say_what_moved() {
    let m = setup();
    let events = |want: &[(&TokenClient, i128, i128)]| {
        let all = m.env.events().all();
        let got: std::vec::Vec<_> = all.events().to_vec();
        let mut from = 0;
        for (token, delta, balance) in want {
            let e = MakerFunds { maker: m.maker.clone(), token: token.address.clone(), delta: *delta, balance: *balance };
            let x = e.to_xdr(&m.env, &m.market.address);
            let i = got[from..].iter().position(|g| *g == x).unwrap_or_else(|| panic!("missing: {delta} -> {balance}"));
            from += i + 1;
        }
        let zero = |balance: i128| MakerFunds { maker: m.maker.clone(), token: m.usdc.address.clone(), delta: 0, balance }.to_xdr(&m.env, &m.market.address);
        assert!(!got.contains(&zero(want.last().map_or(0, |w| w.2))), "an event for nothing");
    };
    let id = m.put(1_100_000);
    let ins = Instrument::Put(id);
    let v = 500_000 * S;
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 2 * S)); // locks 110, receives 2
    events(&[(&m.usdc, -110 * S, v - 110 * S), (&m.usdc, 2 * S, v - 108 * S)]);
    m.fill(&m.quote(ins.clone(), Side::TakerBuys, 1000 * S, 0)); // free: one movement only
    events(&[(&m.usdc, -110 * S, v - 218 * S)]);
    m.fill(&m.quote(ins.clone(), Side::TakerSells, 1000 * S, 3 * S)); // the maker buys: pays 3
    events(&[(&m.usdc, -3 * S, v - 221 * S)]);
    m.fill(&m.quote(ins.clone(), Side::TakerSells, 1000 * S, 0)); // the maker is given it: nothing moves in its vault
    let nothing = MakerFunds { maker: m.maker.clone(), token: m.usdc.address.clone(), delta: 0, balance: v - 221 * S };
    assert!(!m.env.events().all().events().contains(&nothing.to_xdr(&m.env, &m.market.address)));
    assert_eq!(m.vault(&m.usdc), v - 221 * S);
    m.market.maker_withdraw(&m.maker, &m.usdc.address, &(21 * S));
    events(&[(&m.usdc, -21 * S, v - 242 * S)]);
    m.market.maker_withdraw(&m.maker, &m.xlm.address, &S);
    events(&[(&m.xlm, -S, v - S)]);
}

#[test]
fn joining_says_the_bond_left_the_vault() {
    let m = setup();
    let (a, _) = m.open_maker(9, 250 * S);
    let e = MakerFunds { maker: a, token: m.usdc.address.clone(), delta: -100 * S, balance: 150 * S };
    assert!(m.env.events().all().events().contains(&e.to_xdr(&m.env, &m.market.address)));
}

#[test]
fn the_keeper_can_keep_everything_alive_after_the_expiry() {
    use soroban_sdk::testutils::storage::Persistent as _;
    const DAY: u32 = 86_400 / 5;
    let m = setup();
    let id = m.put(1_100_000);
    let pos = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, 2 * S));
    m.settle_at(10_000_000_000_000);
    let keys = [
        DataKey::Series(id),
        DataKey::Position(pos),
        DataKey::OpenInterest(id),
        DataKey::ExpiryPositions(Underlying::Xlm, EXP),
        DataKey::Settled(Underlying::Xlm, EXP),
    ];
    let ttl = |k: &DataKey| m.env.as_contract(&m.market.address, || m.env.storage().persistent().get_ttl(k));
    at(&m.env, EXP + 8 * 86_400); // 6 days left of the 14
    let (ids, positions) = (soroban_sdk::vec![&m.env, id], soroban_sdk::vec![&m.env, pos]);
    assert!(keys.iter().all(|k| ttl(k) < 7 * DAY));
    m.market.extend_ttl(&ids, &positions);
    for k in &keys {
        assert_eq!(ttl(k), 14 * DAY);
    }
}

#[test]
fn admin_changes_take_effect() {
    let m = setup();
    assert!(!m.market.is_paused());
    m.market.set_paused(&true);
    assert!(m.market.is_paused());
    let mut c = m.market.config();
    c.fill_cutoff_secs = 90;
    m.market.set_config(&c);
    assert_eq!(m.market.config().fill_cutoff_secs, 90);
    let next = Address::generate(&m.env);
    m.market.set_admin(&next);
    assert_eq!(m.market.admin(), next);
    assert_eq!(m.market.expiry_positions_pages(&Underlying::Xlm, &EXP), 1);
}
