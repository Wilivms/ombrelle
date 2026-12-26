//! What mutation testing (`cargo mutants`) could break without a test noticing: exact limits, which value is kept,
//! what the late rule writes (docs/DECISIONS.md E32).

use super::*;

fn at(source: Source, price: i128, ts: u64) -> SourceValue {
    SourceValue { source, price, ts }
}
fn times(list: &Vec<SourceValue>) -> std::vec::Vec<u64> {
    list.iter().map(|o| o.ts).collect()
}

// ------------------------------------------------------------------- math

#[test]
fn pyth_prices_at_every_scale() {
    assert_eq!(normalize_pyth(123_456, -14), Some(123_456));
    assert_eq!(normalize_pyth(123_456, -16), Some(1_234));
    assert_eq!(normalize_pyth(123_456, -5), Some(123_456_000_000_000));
    assert_eq!(normalize_pyth(3, 0), Some(300_000_000_000_000));
    assert_eq!(normalize_pyth(3, 30), None);
}

#[test]
fn the_median_of_an_even_count_keeps_the_halves() {
    let env = Env::default();
    assert_eq!(median(&sv(&env, &[3, 5])), 4);
    assert_eq!(median(&sv(&env, &[7, 9])), 8);
    assert_eq!(median(&sv(&env, &[4, 6])), 5);
    assert_eq!(median(&sv(&env, &[4, 7])), 5);
}

#[test]
fn the_outlier_is_found_wherever_it_is_high_or_low() {
    let env = Env::default();
    for bad in [5_000, 9_000, 11_000, 25_000] {
        for i in 0..3 {
            let mut p = std::vec![10_000, 10_050];
            p.insert(i, bad);
            let a = aggregate(&env, &sv(&env, &p), 150).unwrap();
            assert_eq!(a.rejected.get(0).unwrap().price, bad, "{p:?}");
            assert_eq!(a.price, 10_025);
        }
    }
}

// ------------------------------------------------ which observations are kept

#[test]
fn an_observation_is_kept_sorted_unique_and_in_range() {
    let env = Env::default();
    let (min, t) = (1_000, 2_000);
    let mut l = Vec::new(&env);
    let mut add = |price: i128, ts: u64| insert_obs(&mut l, at(Source::Chainlink, price, ts), min, t);
    assert!(!add(0, 1_500), "a price of zero is no price");
    assert!(!add(-5, 1_500));
    assert!(!add(1, 999), "too old");
    assert!(add(1, 1_000), "the oldest moment allowed");
    assert!(add(2, 1_800));
    assert!(add(3, 1_400), "arrives late, goes to its place");
    assert!(!add(9, 1_400), "one value per moment");
    assert!(add(4, 2_000), "exactly at the expiry");
    assert!(add(5, 2_100), "the first one after it");
    assert!(!add(6, 2_200), "not the next");
    assert!(add(7, 2_050), "unless it is closer");
    assert_eq!(times(&l), [1_000, 1_400, 1_800, 2_000, 2_050, 2_100]);
}

#[test]
fn the_24_latest_observations_are_kept() {
    let env = Env::default();
    let mut l = Vec::new(&env);
    for i in 0..30u64 {
        assert!(insert_obs(&mut l, at(Source::RedStone, 1, 100 + i), 0, 1_000));
        assert_eq!(l.len() as u64, (i + 1).min(24));
    }
    assert_eq!(times(&l), (106..130).collect::<std::vec::Vec<u64>>());
}

#[test]
fn the_last_value_before_the_expiry_is_the_one_used() {
    let f = setup();
    let (old, new) = (XLM_14, pct(XLM_14, 90));
    f.reflector(T - 3600, T, XLM_14);
    f.redstone(XLM_14, T - 600);
    f.chainlink(old, T - 7_000);
    f.record(T - 1_800); // the first second recording is open
    f.chainlink(new, T - 100);
    f.record(T - 50);
    f.record(T + 30);
    f.at(T + 120); // and the first second it can be settled
    let s = f.guard.finalize(&Underlying::Xlm, &T);
    let cl = s.used.iter().find(|v| v.source == Source::Chainlink).unwrap();
    assert_eq!((cl.price, cl.ts), (new, T - 100));
}

// ------------------------------------------------------- Reflector average

#[test]
fn an_empty_bucket_is_not_a_price() {
    let f = setup();
    f.reflector(T - 3600, T, XLM_14);
    f.refl.set(&Symbol::new(&f.env, "XLM"), &(T - 900), &0);
    let twap = || {
        f.env.as_contract(&f.guard.address, || {
            reflector_twap(&f.env, &config(&f.env), &asset_config(&f.env, Underlying::Xlm).unwrap(), T)
        })
    };
    let (v, n, expected) = twap();
    assert_eq!((v.unwrap().price, n, expected), (XLM_14, 6, 7));
}

#[test]
fn the_average_is_captured_from_the_expiry_until_reflector_forgets() {
    let captured = |now: u64| {
        let f = setup();
        f.reflector(T - 3600, T, XLM_14);
        f.at(now);
        f.guard.record_fixing(&Underlying::Xlm, &T);
        f.guard.fixing(&Underlying::Xlm, &T).reflector_buckets
    };
    assert_eq!(captured(T - 1), 0);
    assert_eq!(captured(T), 7);
    assert_eq!(captured(T + 86_100), 7);
    assert_eq!(captured(T + 86_101), 0);
    // the same average twice is not news
    let f = setup();
    f.reflector(T - 3600, T, XLM_14);
    assert_eq!(f.record(T), 1);
    assert_eq!(f.record(T + 86_100), 0);
    // and the last second recording is open
    f.redstone(XLM_14, T - 60);
    assert_eq!(f.record(T + 86_400), 1);
}

// ----------------------------------------------------------- Pyth and spot

#[test]
fn the_pyth_update_closest_to_the_expiry_wins() {
    let f = setup();
    f.at(T + 10);
    let submit = |price: i64, ts: u64| f.guard.submit_pyth(&Underlying::Xlm, &T, &pyth_update(&f.env, price, ts, 23));
    let kept = || f.guard.fixing(&Underlying::Xlm, &T).pyth.get(0).map(|v| (v.price / 1_000_000, v.ts));
    submit(11_300_000, T - 60); // the oldest accepted
    assert_eq!(kept(), Some((11_300_000, T - 60)));
    submit(11_310_000, T - 10);
    assert_eq!(kept(), Some((11_310_000, T - 10)));
    submit(11_320_000, T - 30);
    assert_eq!(kept(), Some((11_310_000, T - 10)), "an older one changes nothing");
}

#[test]
fn a_spot_price_is_fresh_for_15_minutes_included() {
    let f = setup();
    f.refl.set(&Symbol::new(&f.env, "XLM"), &(T - 300), &XLM_14);
    f.at(T - 300 + 900);
    assert_eq!(f.guard.spot(&Underlying::Xlm), XLM_14);
}

#[test]
fn at_the_expiry_second_it_is_too_early_not_unexpired() {
    let f = setup();
    f.all_agree(XLM_14, T - 600);
    f.at(T);
    assert_eq!(f.guard.try_finalize(&Underlying::Xlm, &T), Err(Ok(Error::TooEarly)));
}

// --------------------------------------------------------------- late rule

#[test]
fn chainlinks_first_round_ever_can_be_after_the_expiry() {
    let f = setup();
    f.chainlink(XLM_14, T + 60);
    f.chainlink(pct(XLM_14, 10), T + 120);
    f.at(LATE);
    let (before, after) = f
        .env
        .as_contract(&f.guard.address, || {
            chainlink_around(&f.env, &config(&f.env), &asset_config(&f.env, Underlying::Xlm).unwrap(), T)
        })
        .unwrap();
    assert!(before.is_none());
    assert_eq!(after.unwrap().ts, T + 60);
}

/// The price comes from another day; the record is still about this expiry, made now, and says it is degraded.
#[test]
fn a_late_settlement_is_recorded_for_its_own_expiry() {
    for finalized_first in [true, false] {
        let f = setup();
        f.chainlink(XLM_14, T - 3 * DAY); // nothing about T
        let t1 = T + DAY;
        f.reflector(t1 - 3600, t1, XLM_14);
        f.redstone(XLM_14, t1 - 60);
        f.at(t1 + 30);
        f.guard.record_fixing(&Underlying::Xlm, &t1);
        if finalized_first {
            f.at(t1 + 120);
            assert_eq!(f.guard.finalize(&Underlying::Xlm, &t1).rule, SettlementRule::Median);
        }
        let now = t1 + 2 * DAY + 77;
        f.at(now);
        let s = f.guard.finalize(&Underlying::Xlm, &T);
        assert_eq!((s.expiry, s.settled_at, s.price), (T, now, XLM_14));
        assert_eq!(s.rule, SettlementRule::Degraded);
        assert_eq!(f.guard.late(&Underlying::Xlm, &T), Some(t1));
    }
}

// ------------------------------------------------------ configuration, life

#[test]
fn guard_config_limits() {
    let f = setup();
    let good = f.guard.config();
    let set = |g: &dyn Fn(&mut Config)| {
        let mut c = good.clone();
        g(&mut c);
        f.guard.try_set_config(&c).map(|r| r.unwrap()).map_err(|e| e.unwrap())
    };
    let bad = Err(Error::InvalidConfig);
    assert_eq!(set(&|c| c.window_secs = 299), bad);
    assert_eq!(set(&|c| c.window_secs = 300), Ok(()));
    assert_eq!(set(&|c| c.window_secs = 21_600), Ok(()));
    assert_eq!(set(&|c| c.window_secs = 21_601), bad);
    assert_eq!(set(&|c| c.max_dev_bps = 0), bad);
    assert_eq!(set(&|c| c.max_dev_bps = 1), Ok(()));
    assert_eq!(set(&|c| c.max_dev_bps = 1_000), Ok(()));
    assert_eq!(set(&|c| c.max_dev_bps = 1_001), bad);
    assert_eq!(set(&|c| c.extend_secs = c.degraded_after_secs), Ok(()));
    assert_eq!(set(&|c| c.extend_secs = c.degraded_after_secs + 1), bad);
    assert_eq!(set(&|c| c.degraded_after_secs = 86_400), Ok(()));
    assert_eq!(set(&|c| c.degraded_after_secs = 86_401), bad);
    assert_eq!(set(&|c| c.min_twap_buckets = 0), bad);
    assert_eq!(set(&|c| c.min_twap_buckets = 1), Ok(()));
}

#[test]
fn settlements_live_120_days_and_can_be_extended() {
    const DAY_OF_LEDGERS: u32 = 86_400 / 5;
    let f = setup();
    f.all_agree(XLM_14, T - 600);
    f.record(T - 500);
    f.at(T + 200);
    f.guard.finalize(&Underlying::Xlm, &T);
    let ttl = |k: DataKey| f.env.as_contract(&f.guard.address, || f.env.storage().persistent().get_ttl(&k));
    for k in [DataKey::Final(Underlying::Xlm, T), DataKey::Fixing(Underlying::Xlm, T)] {
        assert_eq!(ttl(k), 120 * DAY_OF_LEDGERS);
    }
    f.env.ledger().with_mut(|l| l.sequence_number += 61 * DAY_OF_LEDGERS);
    f.guard.extend_ttl(&Underlying::Xlm, &vec![&f.env, T]);
    for k in [DataKey::Final(Underlying::Xlm, T), DataKey::Fixing(Underlying::Xlm, T)] {
        assert_eq!(ttl(k), 120 * DAY_OF_LEDGERS);
    }
}

#[test]
fn the_admin_can_hand_over() {
    let f = setup();
    let next = Address::generate(&f.env);
    f.guard.set_admin(&next);
    let cfg = f.guard.config();
    f.guard.set_config(&cfg);
    assert_eq!(f.env.auths()[0].0, next, "from now on the new admin signs");
}

// --------------------------------------------------- the procedure, directly

fn inputs(chainlink: Vec<SourceValue>, redstone: Vec<SourceValue>, pyth: Option<SourceValue>) -> crate::aggregate::Inputs {
    crate::aggregate::Inputs {
        underlying: Underlying::Xlm,
        expiry: T,
        now: T + 7_201,
        max_age_secs: 8 * 3600,
        extend_secs: 7_200,
        degraded_after_secs: 86_400,
        pyth_tolerance_secs: 60,
        max_dev_bps: 150,
        reflector_twap: pyth.is_some().then(|| at(Source::ReflectorCex, XLM_14, T)),
        chainlink,
        redstone,
        pyth,
    }
}

#[test]
fn the_extended_window_takes_each_feeds_first_value_after_the_expiry() {
    let env = Env::default();
    let (cl, rs) = (Source::Chainlink, Source::RedStone);
    let chainlink = vec![
        &env,
        at(cl, pct(XLM_14, 20), T + 300),
        at(cl, pct(XLM_14, 10), T + 100),
        at(cl, pct(XLM_14, 30), T + 500),
    ];
    let redstone = vec![&env, at(rs, XLM_14, T + 400), at(rs, pct(XLM_14, 40), T + 900)];
    let s = crate::aggregate::settle(&env, &inputs(chainlink, redstone, None)).unwrap();
    assert_eq!(s.rule, SettlementRule::ExtendedWindow);
    assert_eq!(times(&s.used).iter().sum::<u64>(), 2 * T + 100 + 400, "{:?}", times(&s.used));
}

#[test]
fn a_pyth_price_from_another_moment_is_never_preferred() {
    let env = Env::default();
    for ts in [T - 61, T + 1, T + 3_600] {
        let push = vec![&env, at(Source::Chainlink, XLM_14, T - 60)];
        let p = at(Source::PythPro, pct(XLM_14, 50), ts);
        let s = crate::aggregate::settle(&env, &inputs(push, vec![&env], Some(p))).unwrap();
        assert_eq!((s.rule, s.price), (SettlementRule::Median, XLM_14), "Pyth at {ts}");
    }
}

/// Pyth may add fields to its updates: every documented one is read over at its own length.
#[test]
fn a_pyth_payload_with_every_field_is_read() {
    let env = Env::default();
    let mut b = Bytes::new(&env);
    let mut put = |x: &[u8]| b.extend_from_slice(x);
    put(&2_479_346_549u32.to_le_bytes());
    put(&(T * 1_000_000).to_le_bytes());
    put(&[1, 2]); // channel, two feeds
    let every_field = |put: &mut dyn FnMut(&[u8]), id: u32, price: i64| {
        put(&id.to_le_bytes());
        put(&[14]);
        for (prop, len) in [(1u8, 8), (2, 8), (3, 2), (5, 8), (9, 2), (10, 8), (11, 8)] {
            put(&[prop]);
            put(&[0xEE; 8][..len]);
        }
        put(&[6, 1]); // present, with its value
        put(&[0xEE; 8]);
        put(&[7, 0]); // absent: no value follows
        put(&[8, 0]);
        put(&[12, 1]);
        put(&[0xEE; 8]);
        put(&[13, 1]);
        put(&[0xEE; 2]);
        put(&[0]);
        put(&price.to_le_bytes());
        put(&[4]);
        put(&(-8i16).to_le_bytes());
    };
    every_field(&mut put, 1, 4_400_000_000_000);
    every_field(&mut put, 23, 11_300_000);
    for (id, price) in [(1, 4_400_000_000_000), (23, 11_300_000)] {
        let p = pyth::parse_feed(&b, id).unwrap();
        assert_eq!((p.price, p.exponent, p.timestamp_us), (price, -8, T * 1_000_000));
    }
    b.push_back(0);
    assert_eq!(pyth::parse_feed(&b, 23), Err(pyth::ParseError::TrailingBytes));
}
