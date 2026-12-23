//! Open maker registration (`join_as_maker` / `leave_as_maker`). A maker can
//! only ever affect itself: not another maker's vault or key, not settlement,
//! not anyone's claims.

use super::*;

const URL: &str = "https://maker.example/rfq";

fn pk(m: &M, k: &SigningKey) -> BytesN<32> {
    BytesN::from_array(&m.env, &k.verifying_key().to_bytes())
}
fn url(m: &M, u: &str) -> String {
    String::from_str(&m.env, u)
}
fn fund(m: &M, a: &Address, usdc: i128) {
    StellarAssetClient::new(&m.env, &m.usdc.address).mint(a, &usdc);
    m.market.maker_deposit(a, &m.usdc.address, &usdc);
}
fn emitted<E: soroban_sdk::Event>(m: &M, ev: &E) -> bool {
    m.env
        .events()
        .all()
        .events()
        .iter()
        .any(|e| *e == ev.to_xdr(&m.env, &m.market.address))
}

#[test]
fn join_needs_the_makers_signature_and_100_usdc_free() {
    let m = setup();
    let a = Address::generate(&m.env);
    let k = SigningKey::from_bytes(&[9u8; 32]);
    assert_eq!(
        m.market.try_join_as_maker(&a, &pk(&m, &k), &url(&m, URL)),
        Err(Ok(Error::MakerBondTooLow))
    );
    fund(&m, &a, MAKER_MIN_USDC - 1);
    assert_eq!(
        m.market.try_join_as_maker(&a, &pk(&m, &k), &url(&m, URL)),
        Err(Ok(Error::MakerBondTooLow))
    );
    // XLM does not count
    StellarAssetClient::new(&m.env, &m.xlm.address).mint(&a, &(10_000 * S));
    m.market.maker_deposit(&a, &m.xlm.address, &(10_000 * S));
    assert_eq!(
        m.market.try_join_as_maker(&a, &pk(&m, &k), &url(&m, URL)),
        Err(Ok(Error::MakerBondTooLow))
    );
    fund(&m, &a, 1);
    m.market.join_as_maker(&a, &pk(&m, &k), &url(&m, URL));
    let auths = m.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, a, "signed by the maker, nobody else");
    assert!(emitted(
        &m,
        &MakerJoined {
            maker: a.clone(),
            pubkey: pk(&m, &k),
            rfq_url: url(&m, URL),
        }
    ));
    assert!(emitted(
        &m,
        &MakerRegistered {
            maker: a.clone(),
            pubkey: pk(&m, &k),
            active: true,
        }
    ));
    assert_eq!(m.market.maker_key(&a), Some(pk(&m, &k)));
    assert_eq!(m.market.maker_url(&a), Some(url(&m, URL)));
    // admin-registered makers have no URL on-chain
    assert_eq!(m.market.maker_url(&m.maker), None);
}

#[test]
fn join_without_the_makers_signature_fails() {
    let m = setup();
    let a = Address::generate(&m.env);
    fund(&m, &a, MAKER_MIN_USDC);
    let k = SigningKey::from_bytes(&[9u8; 32]);
    m.env.set_auths(&[]);
    assert!(m
        .market
        .try_join_as_maker(&a, &pk(&m, &k), &url(&m, URL))
        .is_err());
    assert_eq!(m.market.maker_key(&a), None);
}

#[test]
fn rfq_url_is_https_and_bounded() {
    let m = setup();
    let a = Address::generate(&m.env);
    fund(&m, &a, MAKER_MIN_USDC);
    let k = pk(&m, &SigningKey::from_bytes(&[9u8; 32]));
    let long = std::format!("https://{}", "a".repeat(MAX_RFQ_URL_LEN as usize - 7));
    for bad in [
        "",
        "https://",
        "http://maker.example/rfq",
        "ftp://maker.example",
        "https://maker.example/a b",
        "https://maker.example/\u{e9}",
        "javascript:alert(1)",
        long.as_str(),
    ] {
        assert_eq!(
            m.market.try_join_as_maker(&a, &k, &url(&m, bad)),
            Err(Ok(Error::InvalidUrl)),
            "{bad}"
        );
    }
    let max = std::format!("https://{}", "a".repeat(MAX_RFQ_URL_LEN as usize - 8));
    m.market.join_as_maker(&a, &k, &url(&m, &max));
    assert_eq!(m.market.maker_url(&a), Some(url(&m, &max)));
}

#[test]
fn a_maker_cannot_replace_another_makers_key() {
    let m = setup();
    let (a, ka) = m.open_maker(11, MAKER_MIN_USDC);
    let b = Address::generate(&m.env);
    fund(&m, &b, MAKER_MIN_USDC);
    let kb = SigningKey::from_bytes(&[12u8; 32]);
    // B signs, but names A: the market asks for A's signature
    m.env.mock_auths(&[MockAuth {
        address: &b,
        invoke: &MockAuthInvoke {
            contract: &m.market.address,
            fn_name: "join_as_maker",
            args: (a.clone(), pk(&m, &kb), url(&m, URL)).into_val(&m.env),
            sub_invokes: &[],
        },
    }]);
    assert!(m
        .market
        .try_join_as_maker(&a, &pk(&m, &kb), &url(&m, URL))
        .is_err());
    m.env.mock_all_auths();
    assert_eq!(m.market.maker_key(&a), Some(pk(&m, &ka)));
    // nor touch an admin-registered maker, even when signed as it
    assert_eq!(
        m.market
            .try_join_as_maker(&m.maker, &pk(&m, &kb), &url(&m, URL)),
        Err(Ok(Error::AlreadyMaker))
    );
    assert_eq!(m.market.maker_key(&m.maker), Some(pk(&m, &m.key)));
    // A rotates its own key and URL
    let ka2 = SigningKey::from_bytes(&[13u8; 32]);
    m.market
        .join_as_maker(&a, &pk(&m, &ka2), &url(&m, "https://a.example/v2"));
    assert_eq!(m.market.maker_key(&a), Some(pk(&m, &ka2)));
    // B leaving cannot unregister A
    assert_eq!(m.market.try_leave_as_maker(&b), Err(Ok(Error::UnknownMaker)));
    m.env.set_auths(&[]);
    assert!(m.market.try_leave_as_maker(&a).is_err(), "needs A's signature");
    m.env.mock_all_auths();
    assert_eq!(m.market.maker_key(&a), Some(pk(&m, &ka2)));
    // leave_as_maker is for self-registered makers only
    assert_eq!(
        m.market.try_leave_as_maker(&m.maker),
        Err(Ok(Error::UnknownMaker))
    );
}

#[test]
fn a_maker_cannot_use_another_makers_vault() {
    let m = setup();
    let (b, kb) = m.open_maker(21, 1_000 * S);
    let id = m.put(1_000_000);
    let v0 = m.vault(&m.usdc);
    // B signs a quote naming the admin-registered maker: signature check fails
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S);
    assert!(m
        .market
        .try_fill_rfq(&m.taker, &q, &m.sign_with(&kb, &q))
        .is_err());
    // B's own quote is paid from B's vault only
    assert!(m
        .try_fill_as(&b, &kb, m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S))
        .is_ok());
    assert_eq!(m.vault(&m.usdc), v0);
    // 1000 deposited - 100 bond - 100 collateral + 1 premium
    assert_eq!(
        m.market.maker_balance(&b, &m.usdc.address),
        1_000 * S - 100 * S - 100 * S + S
    );
    // B cannot withdraw from the other vault: it needs that maker's signature
    m.env.mock_auths(&[MockAuth {
        address: &b,
        invoke: &MockAuthInvoke {
            contract: &m.market.address,
            fn_name: "maker_withdraw",
            args: (m.maker.clone(), m.usdc.address.clone(), S).into_val(&m.env),
            sub_invokes: &[],
        },
    }]);
    assert!(m
        .market
        .try_maker_withdraw(&m.maker, &m.usdc.address, &S)
        .is_err());
    m.env.mock_all_auths();
    assert_eq!(m.vault(&m.usdc), v0);
    // nor fill a quote signed by the other maker's key under its own name
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S);
    assert!(m.try_fill_as(&b, &m.key, q).is_err());
}

#[test]
fn joining_moves_100_usdc_into_a_bond_outside_the_vault() {
    let m = setup();
    let (b, kb) = m.open_maker(30, 150 * S);
    assert_eq!(m.market.maker_bond(&b), MAKER_MIN_USDC);
    assert_eq!(m.market.maker_balance(&b, &m.usdc.address), 50 * S);
    // a rotation (new key or URL) keeps the one bond
    let k2 = SigningKey::from_bytes(&[130u8; 32]);
    m.market
        .join_as_maker(&b, &pk(&m, &k2), &url(&m, "https://maker2.example/rfq"));
    assert_eq!(m.market.maker_bond(&b), MAKER_MIN_USDC);
    assert_eq!(m.market.maker_balance(&b, &m.usdc.address), 50 * S);
    let _ = kb;
    // admin-registered makers have no bond
    assert_eq!(m.market.maker_bond(&m.maker), 0);
}

#[test]
fn joined_with_100_usdc_plus_working_capital_trades_and_stays_a_maker() {
    let m = setup();
    let (b, kb) = m.open_maker(31, 200 * S);
    let id = m.put(1_000_000);
    // writing 1000 XLM of 0.10 puts locks all 100 USDC of working capital
    let pos = m
        .try_fill_as(&b, &kb, m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S))
        .unwrap()
        .unwrap();
    assert_eq!(m.market.position(&pos).collateral, 100 * S);
    assert_eq!(m.market.maker_balance(&b, &m.usdc.address), S);
    assert_eq!(m.market.maker_bond(&b), MAKER_MIN_USDC, "the bond is untouched");
    assert_eq!(m.market.maker_key(&b), Some(pk(&m, &kb)), "still a maker");
    assert_eq!(m.market.maker_url(&b), Some(url(&m, URL)));
    // a quote the vault cannot back fails for that fill only, the maker stays
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S);
    assert!(m.try_fill_as(&b, &kb, q).is_err());
    assert_eq!(m.market.maker_key(&b), Some(pk(&m, &kb)));
    // a deposit tops it up: no re-join needed
    fund(&m, &b, 200 * S);
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S);
    assert!(m.try_fill_as(&b, &kb, q).is_ok());
}

#[test]
fn a_rival_trading_against_a_maker_cannot_remove_it() {
    let m = setup();
    let (b, kb) = m.open_maker(32, 250 * S);
    let (rival, _) = m.open_maker(33, 1_000 * S);
    StellarAssetClient::new(&m.env, &m.usdc.address).mint(&rival, &(1_000 * S));
    let id = m.put(1_000_000);
    let fill_by_rival = |q: Quote| {
        let mut q = q;
        q.maker = b.clone();
        m.market.try_fill_rfq(&rival, &q, &m.sign_with(&kb, &q))
    };
    // small trades, both directions, until B's free USDC is nearly gone
    for _ in 0..14 {
        assert!(fill_by_rival(m.quote(Instrument::Put(id), Side::TakerBuys, 100 * S, S / 10)).is_ok());
    }
    assert!(fill_by_rival(m.quote(Instrument::Put(id), Side::TakerSells, 10 * S, S / 10)).is_ok());
    assert!(m.market.maker_balance(&b, &m.usdc.address) < 15 * S);
    // B is still registered, its bond intact, and its next quote that fits still fills
    assert_eq!(m.market.maker_key(&b), Some(pk(&m, &kb)));
    assert_eq!(m.market.maker_url(&b), Some(url(&m, URL)));
    assert_eq!(m.market.maker_bond(&b), MAKER_MIN_USDC);
    assert!(m
        .try_fill_as(&b, &kb, m.quote(Instrument::Put(id), Side::TakerBuys, 10 * S, S / 100))
        .is_ok());
    assert!(m.market.maker_key(&rival).is_some());
}

#[test]
fn the_bond_cannot_be_recycled_through_trades() {
    // A joins with exactly 100 USDC, then signs a trade that would pay that
    // money to its own account B so that B can join with it, and so on.
    let m = setup();
    let (a, ka) = m.open_maker(40, MAKER_MIN_USDC);
    assert_eq!(m.market.maker_balance(&a, &m.usdc.address), 0);
    let b = Address::generate(&m.env);
    StellarAssetClient::new(&m.env, &m.usdc.address).mint(&b, &(100 * S)); // B posts the put's collateral
    let id = m.put(1_000_000);
    let mut q = m.quote(Instrument::Put(id), Side::TakerSells, 1000 * S, 100 * S);
    q.maker = a.clone();
    assert!(
        m.market.try_fill_rfq(&b, &q, &m.sign_with(&ka, &q)).is_err(),
        "the bond is not in A's vault: no fill can pay it out"
    );
    assert_eq!(m.market.maker_bond(&a), MAKER_MIN_USDC);
    // B has nothing to join with: one bond, one maker
    let kb = SigningKey::from_bytes(&[41u8; 32]);
    assert_eq!(
        m.market.try_join_as_maker(&b, &pk(&m, &kb), &url(&m, URL)),
        Err(Ok(Error::MakerBondTooLow))
    );
}

#[test]
fn the_free_vault_is_fully_withdrawable_the_bond_only_after_leaving() {
    let m = setup();
    let (b, _) = m.open_maker(34, 150 * S);
    // no withdrawal rule while listed: the bond is not in the vault
    assert_eq!(m.market.maker_withdraw(&b, &m.usdc.address, &(50 * S)), 0);
    assert_eq!(m.market.maker_bond(&b), MAKER_MIN_USDC);
    assert!(m.market.try_maker_withdraw(&b, &m.usdc.address, &1).is_err());
    m.market.leave_as_maker(&b);
    assert_eq!(m.market.maker_bond(&b), 0);
    assert_eq!(m.market.maker_balance(&b, &m.usdc.address), MAKER_MIN_USDC);
    assert_eq!(m.market.maker_withdraw(&b, &m.usdc.address, &MAKER_MIN_USDC), 0);
    assert_eq!(m.usdc.balance(&b), 150 * S);
}

#[test]
fn remove_maker_returns_the_bond_to_the_vault() {
    let m = setup();
    let (b, _) = m.open_maker(35, 150 * S);
    m.market.remove_maker(&b);
    assert!(emitted(&m, &MakerLeft { maker: b.clone(), banned: true }));
    assert_eq!(m.market.maker_bond(&b), 0);
    assert_eq!(m.market.maker_balance(&b, &m.usdc.address), 150 * S);
    // banned: no new deposit, but everything comes out
    assert_eq!(m.market.maker_withdraw(&b, &m.usdc.address, &(150 * S)), 0);
}

#[test]
fn register_maker_on_a_self_registered_maker_leaves_a_clean_state() {
    let m = setup();
    let (b, _) = m.open_maker(36, 150 * S);
    let k = SigningKey::from_bytes(&[136u8; 32]);
    m.market.register_maker(&b, &pk(&m, &k));
    assert!(emitted(&m, &MakerLeft { maker: b.clone(), banned: false }));
    assert_eq!(m.market.maker_bond(&b), 0);
    assert_eq!(m.market.maker_balance(&b, &m.usdc.address), 150 * S);
    assert_eq!(m.market.maker_url(&b), None);
    assert_eq!(m.market.maker_key(&b), Some(pk(&m, &k)));
    // it is admin-registered now: it can neither leave nor re-join by itself
    assert_eq!(m.market.try_leave_as_maker(&b), Err(Ok(Error::UnknownMaker)));
    assert_eq!(
        m.market.try_join_as_maker(&b, &pk(&m, &k), &url(&m, URL)),
        Err(Ok(Error::AlreadyMaker))
    );
    // and its fills are not counted against the self-registered share
    let id = m.put(1_000_000);
    fund(&m, &b, 5_000 * S);
    let mut q = m.quote(Instrument::Put(id), Side::TakerBuys, 30_000 * S, S);
    q.maker = b.clone();
    m.market.fill_rfq(&m.taker, &q, &m.sign_with(&k, &q));
    assert_eq!(m.market.open_maker_oi(&id, &None), 0);
}

#[test]
fn self_registered_makers_get_at_most_half_of_a_series_cap() {
    // XLM cap 250 000: 25 000 per self-registered maker, 125 000 for all of them
    let m = setup();
    let id = m.put(1_000_000);
    let makers: std::vec::Vec<_> = (0..6u8).map(|i| m.open_maker(50 + i, 3_000 * S)).collect();
    let (b0, k0) = &makers[0];
    assert!(m
        .try_fill_as(b0, k0, m.quote(Instrument::Put(id), Side::TakerBuys, 25_000 * S, S))
        .is_ok());
    assert_eq!(
        m.try_fill_as(b0, k0, m.quote(Instrument::Put(id), Side::TakerBuys, 10 * S, S)),
        Err(Ok(Error::OpenMakerCapExceeded)),
        "one maker: 10 % of the cap"
    );
    for (b, k) in &makers[1..5] {
        assert!(m
            .try_fill_as(b, k, m.quote(Instrument::Put(id), Side::TakerBuys, 25_000 * S, S))
            .is_ok());
    }
    assert_eq!(m.market.open_maker_oi(&id, &None), 125_000 * S);
    let (b5, k5) = &makers[5];
    assert_eq!(
        m.try_fill_as(b5, k5, m.quote(Instrument::Put(id), Side::TakerBuys, 10 * S, S)),
        Err(Ok(Error::OpenMakerCapExceeded)),
        "all of them: 50 % of the cap"
    );
    // the other half stays for the admin-registered makers
    m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 100_000 * S, S));
    m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 25_000 * S, S));
    assert_eq!(m.market.open_interest(&id), 250_000 * S);
}

#[test]
fn leaving_does_not_block_settlement_or_claims() {
    let m = setup();
    let (b, kb) = m.open_maker(41, 1_000 * S);
    let id = m.put(1_000_000);
    let pos = m
        .try_fill_as(&b, &kb, m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S))
        .unwrap()
        .unwrap();
    let other = m.fill(&m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S));
    m.market.leave_as_maker(&b);
    assert!(emitted(
        &m,
        &MakerLeft {
            maker: b.clone(),
            banned: false,
        }
    ));
    assert_eq!((m.market.maker_key(&b), m.market.maker_url(&b)), (None, None));
    // its quotes no longer fill
    assert_eq!(
        m.try_fill_as(&b, &kb, m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S)),
        Err(Ok(Error::UnknownMaker))
    );
    m.settle_at(9_000_000_000_000); // 0.09: puts 0.10 pay 10 USDC per 1000
    let t0 = m.usdc.balance(&m.taker);
    m.env.set_auths(&[]);
    assert_eq!(m.market.claim(&pos), (10 * S, 90 * S));
    assert_eq!(m.market.claim(&other), (10 * S, 90 * S));
    m.env.mock_all_auths();
    assert_eq!(m.usdc.balance(&m.taker), t0 + 20 * S);
    // the writer's share went to B's vault, withdrawable now it has left
    let vb = m.market.maker_balance(&b, &m.usdc.address);
    assert_eq!(vb, 1_000 * S - 100 * S + S + 90 * S);
    m.market.maker_withdraw(&b, &m.usdc.address, &vb);
    // and it may join again (it was not removed by the admin)
    fund(&m, &b, MAKER_MIN_USDC);
    m.market.join_as_maker(&b, &pk(&m, &kb), &url(&m, URL));
}

#[test]
fn a_removed_maker_cannot_rejoin_but_still_settles_and_withdraws() {
    let m = setup();
    let (b, kb) = m.open_maker(51, 1_000 * S);
    let id = m.put(1_000_000);
    let pos = m
        .try_fill_as(&b, &kb, m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S))
        .unwrap()
        .unwrap();
    m.market.remove_maker(&b);
    assert_eq!(m.env.auths()[0].0, m.admin);
    assert!(emitted(
        &m,
        &MakerLeft {
            maker: b.clone(),
            banned: true,
        }
    ));
    assert_eq!(
        m.market.try_join_as_maker(&b, &pk(&m, &kb), &url(&m, URL)),
        Err(Ok(Error::MakerBanned))
    );
    StellarAssetClient::new(&m.env, &m.usdc.address).mint(&b, &S);
    assert_eq!(
        m.market.try_maker_deposit(&b, &m.usdc.address, &S),
        Err(Ok(Error::MakerBanned))
    );
    m.settle_at(9_000_000_000_000);
    assert_eq!(m.market.claim(&pos), (10 * S, 90 * S));
    let vb = m.market.maker_balance(&b, &m.usdc.address);
    m.market.maker_withdraw(&b, &m.usdc.address, &vb);
    // removing an admin-registered maker bans it from self-registering too
    m.market.remove_maker(&m.maker);
    fund(&m, &Address::generate(&m.env), 0 + MAKER_MIN_USDC);
    assert_eq!(
        m.market
            .try_join_as_maker(&m.maker, &pk(&m, &m.key), &url(&m, URL)),
        Err(Ok(Error::MakerBanned))
    );
    // only the admin can bring it back
    m.market.register_maker(&b, &pk(&m, &kb));
    assert_eq!(m.market.maker_key(&b), Some(pk(&m, &kb)));
}

#[test]
fn join_is_paused_with_fills_leave_is_not() {
    let m = setup();
    let (b, _) = m.open_maker(61, MAKER_MIN_USDC);
    let c = Address::generate(&m.env);
    fund(&m, &c, MAKER_MIN_USDC);
    m.market.set_paused(&true);
    assert_eq!(
        m.market.try_join_as_maker(
            &c,
            &pk(&m, &SigningKey::from_bytes(&[62u8; 32])),
            &url(&m, URL)
        ),
        Err(Ok(Error::Paused))
    );
    m.market.leave_as_maker(&b);
    assert_eq!(m.market.maker_withdraw(&b, &m.usdc.address, &MAKER_MIN_USDC), 0);
}

#[test]
fn existing_makers_and_the_quote_digest_are_unchanged() {
    let m = setup();
    // an admin-registered maker has no bond: it may trade its vault to zero
    let v = m.vault(&m.usdc);
    m.market.maker_withdraw(&m.maker, &m.usdc.address, &v);
    assert_eq!(m.vault(&m.usdc), 0);
    // the digest still covers exactly the same Quote fields
    let id = m.put(1_000_000);
    let q = m.quote(Instrument::Put(id), Side::TakerBuys, 1000 * S, S);
    let mut b = Bytes::from_slice(&m.env, b"ombrelle.quote.v1");
    b.append(&Bytes::from_array(&m.env, &m.env.ledger().network_id().to_array()));
    b.append(&m.market.address.clone().to_xdr(&m.env));
    b.append(&q.clone().to_xdr(&m.env));
    let want: BytesN<32> = m.env.crypto().sha256(&b).into();
    assert_eq!(m.market.quote_digest(&q), want);
}
