//! LOCAL NETWORK FIXTURE — used only by `scripts/drill-local.sh` on a private
//! `stellar container` network, where Reflector, Chainlink and RedStone do not
//! exist. `scripts/deploy.sh` deploys it only when `STELLAR_NETWORK=local`; on
//! testnet the oracle guard reads the real providers. Anyone can push prices:
//! there is nothing to protect on a throwaway local chain.
//!
//! One contract answers the three interfaces the oracle guard calls, with the
//! same function names and XDR shapes as the testnet contracts
//! (`contracts/oracle_guard/src/external.rs`).
#![no_std]
use soroban_sdk::{contract, contractimpl, contracttype, BytesN, Env, String, Symbol, I256, U256};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ReflectorAsset {
    Stellar(soroban_sdk::Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReflectorPriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChainlinkRound {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedStonePriceData {
    pub package_timestamp: u64,
    pub price: U256,
    pub write_timestamp: u64,
}

#[contracttype]
enum Key {
    Bucket(Symbol, u64),
    Last(Symbol),
    /// id of the latest round
    Chainlink(BytesN<32>),
    /// (answer, timestamp); every round is kept, like the real feed
    Round(BytesN<32>, u64),
    RedStone(String),
}

const RESOLUTION: u64 = 300;

#[contract]
pub struct LocalOracles;

#[contractimpl]
impl LocalOracles {
    /// Push one price (14 decimals) for an asset to all three interfaces:
    /// the Reflector bucket containing `ts` (≤ now), Chainlink feed `cl_feed`
    /// and RedStone feed `rs_feed`, both stamped `ts`.
    pub fn push(env: Env, sym: Symbol, cl_feed: BytesN<32>, rs_feed: String, price_14: i128, ts: u64) {
        assert!(price_14 > 0 && ts <= env.ledger().timestamp(), "bad price or future ts");
        let s = env.storage().instance();
        let bucket = ts / RESOLUTION * RESOLUTION;
        s.set(&Key::Bucket(sym.clone(), bucket), &price_14);
        let last: u64 = s.get(&Key::Last(sym.clone())).unwrap_or(0);
        if bucket >= last {
            s.set(&Key::Last(sym), &bucket);
        }
        let round = s.get(&Key::Chainlink(cl_feed.clone())).unwrap_or(0u64) + 1;
        s.set(&Key::Chainlink(cl_feed.clone()), &round);
        env.storage().persistent().set(&Key::Round(cl_feed, round), &(price_14 * 10_000, ts)); // 18 dp
        s.set(&Key::RedStone(rs_feed), &((price_14 / 1_000_000) as u128, ts * 1000)); // 8 dp, ms
        s.extend_ttl(100_000, 500_000);
    }

    // ---- Reflector (SEP-40, 14 decimals, 5-min buckets)
    pub fn lastprice(env: Env, asset: ReflectorAsset) -> Option<ReflectorPriceData> {
        let ReflectorAsset::Other(sym) = asset else { return None };
        let ts: u64 = env.storage().instance().get(&Key::Last(sym.clone()))?;
        Self::price(env, ReflectorAsset::Other(sym), ts)
    }
    pub fn price(env: Env, asset: ReflectorAsset, timestamp: u64) -> Option<ReflectorPriceData> {
        let ReflectorAsset::Other(sym) = asset else { return None };
        let price: i128 = env.storage().instance().get(&Key::Bucket(sym, timestamp))?;
        Some(ReflectorPriceData { price, timestamp })
    }
    pub fn decimals(_env: Env) -> u32 {
        14
    }
    pub fn resolution(_env: Env) -> u32 {
        RESOLUTION as u32
    }

    // ---- Chainlink Data Feeds
    pub fn latest_round(env: Env, data_id: BytesN<32>, decimals: u32) -> ChainlinkRound {
        let round: u64 = env.storage().instance().get(&Key::Chainlink(data_id.clone())).expect("no data");
        Self::get_round(env, data_id, round, decimals)
    }
    pub fn get_round(env: Env, data_id: BytesN<32>, round_id: u64, decimals: u32) -> ChainlinkRound {
        assert!(decimals == 18, "18 decimals only");
        let (a, ts): (i128, u64) = env.storage().persistent().get(&Key::Round(data_id, round_id)).expect("no round");
        ChainlinkRound { answer: I256::from_i128(&env, a), round_id, timestamp: ts }
    }

    // ---- RedStone
    pub fn read_price_data_for_feed(env: Env, feed_id: String) -> RedStonePriceData {
        let (p, ts): (u128, u64) = env.storage().instance().get(&Key::RedStone(feed_id)).expect("no data");
        RedStonePriceData { package_timestamp: ts, price: U256::from_u128(&env, p), write_timestamp: ts }
    }
}

#[cfg(test)]
mod test {
    extern crate std;
    use super::*;
    use soroban_sdk::testutils::Ledger as _;

    #[test]
    fn push_feeds_all_three_interfaces() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let id = env.register(LocalOracles, ());
        let c = LocalOraclesClient::new(&env, &id);
        let sym = Symbol::new(&env, "XLM");
        let feed = BytesN::from_array(&env, &[7; 32]);
        let rs = String::from_str(&env, "XLM");
        c.push(&sym, &feed, &rs, &12_000_000_000_000, &999_950);
        let b = 999_950 / 300 * 300;
        assert_eq!(c.price(&ReflectorAsset::Other(sym.clone()), &b), Some(ReflectorPriceData { price: 12_000_000_000_000, timestamp: b }));
        assert_eq!(c.lastprice(&ReflectorAsset::Other(sym)).unwrap().timestamp, b);
        let r = c.latest_round(&feed, &18);
        assert_eq!(r.answer, I256::from_i128(&env, 120_000_000_000_000_000));
        assert_eq!(r.timestamp, 999_950);
        assert_eq!(c.get_round(&feed, &1, &18), r);
        let d = c.read_price_data_for_feed(&rs);
        assert_eq!(d.price, U256::from_u128(&env, 12_000_000));
        assert_eq!(d.package_timestamp, 999_950_000);
    }
}
