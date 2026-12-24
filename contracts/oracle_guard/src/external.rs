//! Interfaces of the third-party oracle contracts, transcribed from their
//! on-chain specs (`stellar contract info interface`, testnet, 2026-12-16).
//! Only the functions we call are declared. Type names are local; the XDR
//! shape (field names, variant names) matches the deployed contracts.

use soroban_sdk::{
    contractclient, contracttype, Address, Bytes, BytesN, Env, String, Symbol, I256, U256,
};

/// Reflector SEP-40 asset identifier.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ReflectorAsset {
    Stellar(Address),
    Other(Symbol),
}

/// Reflector `PriceData` (price scaled by `decimals()` = 14, timestamp in seconds).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReflectorPriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[allow(dead_code)]
#[contractclient(name = "ReflectorClient")]
pub trait Reflector {
    fn lastprice(env: Env, asset: ReflectorAsset) -> Option<ReflectorPriceData>;
    fn price(env: Env, asset: ReflectorAsset, timestamp: u64) -> Option<ReflectorPriceData>;
}

/// Chainlink Data Feeds `Round` (answer scaled by the `decimals` argument, timestamp in seconds).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChainlinkRound {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

#[allow(dead_code)]
#[contractclient(name = "ChainlinkClient")]
pub trait Chainlink {
    fn latest_round(env: Env, data_id: BytesN<32>, decimals: u32) -> ChainlinkRound;
    /// Every round since the feed started is kept (checked on testnet 2026-12-24: 4,751 rounds, 98 days).
    fn get_round(env: Env, data_id: BytesN<32>, round_id: u64, decimals: u32) -> ChainlinkRound;
}

/// RedStone `PriceData` (price 8 decimals, timestamps in **milliseconds**).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedStonePriceData {
    pub package_timestamp: u64,
    pub price: U256,
    pub write_timestamp: u64,
}

#[allow(dead_code)]
#[contractclient(name = "RedStoneClient")]
pub trait RedStone {
    fn read_price_data_for_feed(env: Env, feed_id: String) -> RedStonePriceData;
}

/// Pyth Pro (Lazer) verifier: checks the secp256k1 signature of an `leEcdsa`
/// update and returns the signed payload bytes.
#[allow(dead_code)]
#[contractclient(name = "PythVerifierClient")]
pub trait PythVerifier {
    fn verify_update(env: Env, data: Bytes) -> Bytes;
}

/// Decimals of each push source as deployed on testnet (verified 2026-12-16).
pub const REFLECTOR_DECIMALS: u32 = 14;
/// We ask Chainlink for 18 decimals (its storage precision).
pub const CHAINLINK_DECIMALS: u32 = 18;
pub const REDSTONE_DECIMALS: u32 = 8;
/// Reflector bucket size (`resolution()` = 300 s on testnet).
pub const REFLECTOR_RESOLUTION: u64 = 300;
