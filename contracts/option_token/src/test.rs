extern crate std;

use super::*;
use soroban_sdk::{testutils::Address as _, Address, Env, String};

fn setup() -> (Env, Address, OptionTokenClient<'static>) {
    let e = Env::default();
    let owner = Address::generate(&e);
    let id = e.register(
        OptionToken,
        (
            owner.clone(),
            String::from_str(&e, "oXLM-P-0.106-25DEC26"),
            String::from_str(&e, "oXLMP"),
        ),
    );
    (e.clone(), owner, OptionTokenClient::new(&e, &id))
}

#[test]
fn metadata_and_owner() {
    let (e, owner, t) = setup();
    assert_eq!(t.decimals(), 7);
    assert_eq!(t.name(), String::from_str(&e, "oXLM-P-0.106-25DEC26"));
    assert_eq!(t.symbol(), String::from_str(&e, "oXLMP"));
    assert_eq!(t.owner(), owner);
    assert_eq!(t.total_supply(), 0);
}

#[test]
fn owner_mints_burns_and_moves() {
    let (e, _owner, t) = setup();
    e.mock_all_auths();
    let a = Address::generate(&e);
    let b = Address::generate(&e);
    t.mint(&a, &1_000);
    assert_eq!(t.balance(&a), 1_000);
    assert_eq!(t.total_supply(), 1_000);
    t.move_by_owner(&a, &b, &400);
    assert_eq!((t.balance(&a), t.balance(&b)), (600, 400));
    assert_eq!(t.total_supply(), 1_000);
    t.burn_by_owner(&b, &400);
    assert_eq!(t.balance(&b), 0);
    assert_eq!(t.total_supply(), 600);
}

#[test]
fn holders_transfer_and_burn_like_sep41() {
    let (e, _owner, t) = setup();
    e.mock_all_auths();
    let a = Address::generate(&e);
    let b = Address::generate(&e);
    t.mint(&a, &1_000);
    t.transfer(&a, &b, &250);
    assert_eq!(t.balance(&b), 250);
    t.burn(&b, &50);
    assert_eq!(t.total_supply(), 950);
}

#[test]
#[should_panic]
fn only_owner_mints() {
    let (e, _owner, t) = setup();
    let a = Address::generate(&e);
    // no auth mocked: the owner's signature is missing
    t.mint(&a, &1);
}

#[test]
#[should_panic]
fn only_owner_moves() {
    use soroban_sdk::{testutils::{MockAuth, MockAuthInvoke}, IntoVal};
    let (e, _owner, t) = setup();
    let a = Address::generate(&e);
    let thief = Address::generate(&e);
    e.mock_all_auths();
    t.mint(&a, &10);
    // the thief signs this exact call; the owner does not
    t.mock_auths(&[MockAuth {
        address: &thief,
        invoke: &MockAuthInvoke {
            contract: &t.address,
            fn_name: "move_by_owner",
            args: (&a, &thief, 10_i128).into_val(&e),
            sub_invokes: &[],
        },
    }])
    .move_by_owner(&a, &thief, &10);
}

#[test]
#[should_panic]
fn cannot_burn_more_than_balance() {
    let (e, _owner, t) = setup();
    e.mock_all_auths();
    let a = Address::generate(&e);
    t.mint(&a, &10);
    t.burn_by_owner(&a, &11);
}
