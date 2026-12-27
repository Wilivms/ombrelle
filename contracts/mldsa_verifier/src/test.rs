extern crate std;
use super::*;
use ml_dsa::{ExpandedSigningKey, MlDsa65};
use soroban_sdk::vec;
use std::vec::Vec as StdVec;

const DIGEST: [u8; 32] = [7; 32];

fn key(seed: u8) -> ExpandedSigningKey<MlDsa65> {
    ExpandedSigningKey::from_seed(&[seed; 32].into())
}
fn public(k: &ExpandedSigningKey<MlDsa65>) -> StdVec<u8> {
    k.verifying_key().encode().to_vec()
}
fn signed(k: &ExpandedSigningKey<MlDsa65>, message: &[u8], context: &[u8]) -> StdVec<u8> {
    let mut data = public(k);
    data.extend_from_slice(&k.sign_deterministic(message, context).unwrap().encode());
    data
}
fn setup(e: &Env, k: &ExpandedSigningKey<MlDsa65>) -> (MlDsaVerifierClient<'static>, BytesN<32>) {
    let client = MlDsaVerifierClient::new(e, &e.register(MlDsaVerifier, ()));
    (client, e.crypto().sha256(&Bytes::from_slice(e, &public(k))).to_bytes())
}
fn b(e: &Env, x: &[u8]) -> Bytes {
    Bytes::from_slice(e, x)
}

#[test]
fn a_valid_signature_passes() {
    let e = Env::default();
    let k = key(1);
    let (v, id) = setup(&e, &k);
    assert!(v.verify(&b(&e, &DIGEST), &id, &b(&e, &signed(&k, &DIGEST, CONTEXT))));
}

#[test]
fn another_key_is_refused_even_with_its_own_valid_signature() {
    let e = Env::default();
    let (v, id) = setup(&e, &key(1));
    let r = v.try_verify(&b(&e, &DIGEST), &id, &b(&e, &signed(&key(2), &DIGEST, CONTEXT)));
    assert_eq!(r, Err(Ok(Error::WrongKey.into())));
}

#[test]
fn another_message_another_context_or_one_changed_byte_is_refused() {
    let e = Env::default();
    let k = key(1);
    let (v, id) = setup(&e, &k);
    let good = signed(&k, &DIGEST, CONTEXT);
    assert!(v.try_verify(&b(&e, &[8; 32]), &id, &b(&e, &good)).is_err());
    assert!(v.try_verify(&b(&e, &DIGEST), &id, &b(&e, &signed(&k, &DIGEST, b""))).is_err());
    for at in [PUBLIC_KEY_LEN as usize, good.len() - 1] {
        let mut bad = good.clone();
        bad[at] ^= 1;
        assert!(v.try_verify(&b(&e, &DIGEST), &id, &b(&e, &bad)).is_err());
    }
}

#[test]
fn a_wrong_length_is_refused() {
    let e = Env::default();
    let k = key(1);
    let (v, id) = setup(&e, &k);
    let mut data = signed(&k, &DIGEST, CONTEXT);
    data.push(0);
    for d in [&data[..], &data[..data.len() - 2], &[]] {
        assert_eq!(v.try_verify(&b(&e, &DIGEST), &id, &b(&e, d)), Err(Ok(Error::WrongLength.into())));
    }
}

#[test]
fn keys_keep_their_order_and_their_bytes() {
    let e = Env::default();
    let (v, a) = setup(&e, &key(1));
    let c = BytesN::from_array(&e, &[9; 32]);
    let bytes = |x: &BytesN<32>| Bytes::from_array(&e, &x.to_array());
    assert_eq!(v.canonicalize_key(&a), bytes(&a));
    assert_eq!(v.batch_canonicalize_key(&vec![&e, a.clone(), c.clone()]), vec![&e, bytes(&a), bytes(&c)]);
}
