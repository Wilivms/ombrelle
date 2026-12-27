#![no_std]
//! A post-quantum signer for OpenZeppelin smart accounts (stellar-accounts 0.8.0).
//!
//! The account keeps a list of signers, each with a verifier contract. This one checks ML-DSA-65 (FIPS 204) with the host
//! function Protocol 30 added (CAP-87). Put in the same rule as a passkey, both must sign: forging the passkey's P-256
//! signature, which a large quantum computer could do, is no longer enough.
//!
//! An account stores at most 256 bytes per key and an ML-DSA-65 key is 1,952 bytes, so it stores the key's SHA-256 and each
//! signature carries the key. The contract has no state, no admin and no upgrade.
use soroban_sdk::{contract, contracterror, contractimpl, panic_with_error, Bytes, BytesN, Env, Vec};

pub const PUBLIC_KEY_LEN: u32 = 1952;
pub const SIGNATURE_LEN: u32 = 3309;
/// Both sides must use the same context: a signature made for anything else doesn't verify here.
pub const CONTEXT: &[u8] = b"ombrelle/mldsa65/v1";

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// The signature data isn't a public key followed by a signature.
    WrongLength = 1,
    /// The public key isn't the one the account registered.
    WrongKey = 2,
}

#[contract]
pub struct MlDsaVerifier;

/// The `Verifier` interface of stellar-accounts 0.8.0. That crate pins soroban-sdk 28, which can't call CAP-87.
#[contractimpl]
impl MlDsaVerifier {
    /// `key_data`: SHA-256 of the public key. `sig_data`: the public key, then the signature. Panics unless it is valid.
    pub fn verify(e: Env, hash: Bytes, key_data: BytesN<32>, sig_data: Bytes) -> bool {
        if sig_data.len() != PUBLIC_KEY_LEN + SIGNATURE_LEN {
            panic_with_error!(&e, Error::WrongLength);
        }
        let public_key = sig_data.slice(..PUBLIC_KEY_LEN);
        if e.crypto().sha256(&public_key).to_bytes() != key_data {
            panic_with_error!(&e, Error::WrongKey);
        }
        // the lengths were checked above
        let public_key: BytesN<{ PUBLIC_KEY_LEN as usize }> = public_key.try_into().unwrap();
        let signature: BytesN<{ SIGNATURE_LEN as usize }> = sig_data.slice(PUBLIC_KEY_LEN..).try_into().unwrap();
        e.crypto().ml_dsa_65_verify(&public_key, &hash, &signature, &Bytes::from_slice(&e, CONTEXT));
        true
    }

    /// One key has one hash, so the hash is already canonical.
    pub fn canonicalize_key(e: Env, key_data: BytesN<32>) -> Bytes {
        Bytes::from_array(&e, &key_data.to_array())
    }

    pub fn batch_canonicalize_key(e: Env, key_data: Vec<BytesN<32>>) -> Vec<Bytes> {
        Vec::from_iter(&e, key_data.iter().map(|k| Bytes::from_array(&e, &k.to_array())))
    }
}

#[cfg(test)]
mod test;
