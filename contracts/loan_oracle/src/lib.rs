//! Prices for the Blend test pool (docs/loan-guard.md).
//!
//! A Blend pool asks its oracle for a token by contract address; Reflector's
//! external feed on testnet knows assets by symbol. This contract translates
//! and nothing else: the prices, their decimals and their timestamps are
//! Reflector's. No admin, no storage that changes, no way to set a price.
#![no_std]
use soroban_sdk::{
    contract, contractclient, contractimpl, contracttype, Address, Env, Map, Symbol,
};

/// SEP-40 `Asset`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 `PriceData`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[allow(dead_code)]
#[contractclient(name = "FeedClient")]
pub trait Feed {
    fn lastprice(e: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(e: Env) -> u32;
}

#[contracttype]
enum Key {
    Feed,
    Symbols,
}

#[contract]
pub struct LoanOracle;

#[contractimpl]
impl LoanOracle {
    pub fn __constructor(e: Env, feed: Address, symbols: Map<Address, Symbol>) {
        let s = e.storage().instance();
        s.set(&Key::Feed, &feed);
        s.set(&Key::Symbols, &symbols);
    }

    /// The feed the prices come from.
    pub fn feed(e: Env) -> Address {
        e.storage().instance().extend_ttl(30 * 17_280, 90 * 17_280);
        e.storage().instance().get(&Key::Feed).unwrap()
    }

    pub fn decimals(e: Env) -> u32 {
        FeedClient::new(&e, &Self::feed(e.clone())).decimals()
    }

    pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
        let Asset::Stellar(token) = asset else {
            return None;
        };
        let symbols: Map<Address, Symbol> = e.storage().instance().get(&Key::Symbols).unwrap();
        let symbol = symbols.get(token)?;
        FeedClient::new(&e, &Self::feed(e.clone())).lastprice(&Asset::Other(symbol))
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{map, symbol_short, testutils::Address as _};

    #[contract]
    struct Reflector;
    #[contractimpl]
    impl Reflector {
        pub fn decimals(_e: Env) -> u32 {
            14
        }
        pub fn lastprice(_e: Env, asset: Asset) -> Option<PriceData> {
            (asset == Asset::Other(symbol_short!("XLM"))).then_some(PriceData {
                price: 11,
                timestamp: 22,
            })
        }
    }

    #[test]
    fn answers_for_the_token_with_the_feeds_own_price_and_time() {
        let e = Env::default();
        let feed = e.register(Reflector, ());
        let (xlm, usdc, other) = (
            Address::generate(&e),
            Address::generate(&e),
            Address::generate(&e),
        );
        let symbols = map![
            &e,
            (xlm.clone(), symbol_short!("XLM")),
            (usdc.clone(), symbol_short!("USDC"))
        ];
        let c = LoanOracleClient::new(&e, &e.register(LoanOracle, (feed.clone(), symbols)));
        assert_eq!(c.decimals(), 14);
        assert_eq!(c.feed(), feed);
        assert_eq!(
            c.lastprice(&Asset::Stellar(xlm)),
            Some(PriceData {
                price: 11,
                timestamp: 22
            })
        );
        // unknown to the feed, unknown here, or asked by symbol: no price rather than a guess
        assert_eq!(c.lastprice(&Asset::Stellar(usdc)), None);
        assert_eq!(c.lastprice(&Asset::Stellar(other)), None);
        assert_eq!(c.lastprice(&Asset::Other(symbol_short!("XLM"))), None);
    }
}
