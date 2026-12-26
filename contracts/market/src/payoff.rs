//! Payoff and collateral of every instrument (pure integer math).
//!
//! Units (all 7 decimals, like Stellar assets):
//! * `size`: amount of underlying (1 XLM = 10_000_000).
//! * `strike`, settlement price: USD per 1 unit of underlying.
//! * USDC amounts = `size * price / 1e7`.
//!
//! Collateral is rounded **up** and payoffs **down**, so a writer's collateral
//! always covers the holder's maximum payoff (checked by property tests).

use ombrelle_common::AMOUNT_SCALE;

/// Instrument with strikes resolved from its series.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Payoff {
    /// Long put, USDC-secured: max payoff `K * size`.
    Put { k: i128 },
    /// Call covered by XLM: the writer locks `size` XLM; payoff is paid in XLM
    /// worth `max(S - K, 0)` per unit at the settlement price.
    CoveredCall { k: i128 },
    /// Bull call spread `K1 < K2`: payoff `min(max(S - K1, 0), K2 - K1)`.
    CallSpread { k1: i128, k2: i128 },
    /// Bear put spread `K1 < K2`: payoff `min(max(K2 - S, 0), K2 - K1)`.
    PutSpread { k1: i128, k2: i128 },
}

fn mul_div_floor(a: i128, b: i128, d: i128) -> Option<i128> {
    a.checked_mul(b)?.checked_div(d)
}

fn mul_div_ceil(a: i128, b: i128, d: i128) -> Option<i128> {
    let p = a.checked_mul(b)?;
    Some(p / d + if p % d != 0 { 1 } else { 0 })
}

impl Payoff {
    pub fn is_valid(&self) -> bool {
        match *self {
            Payoff::Put { k } | Payoff::CoveredCall { k } => k > 0,
            Payoff::CallSpread { k1, k2 } | Payoff::PutSpread { k1, k2 } => k1 > 0 && k2 > k1,
        }
    }

    /// Collateral the writer locks: USDC, or XLM for a covered call.
    pub fn collateral(&self, size: i128) -> Option<i128> {
        if size <= 0 || !self.is_valid() {
            return None;
        }
        match *self {
            Payoff::Put { k } => mul_div_ceil(size, k, AMOUNT_SCALE),
            Payoff::CoveredCall { .. } => Some(size),
            Payoff::CallSpread { k1, k2 } | Payoff::PutSpread { k1, k2 } => {
                mul_div_ceil(size, k2 - k1, AMOUNT_SCALE)
            }
        }
    }

    /// Amount paid to the holder at settlement price `s` (same token as collateral).
    pub fn payoff(&self, size: i128, s: i128) -> Option<i128> {
        if size <= 0 || s <= 0 || !self.is_valid() {
            return None;
        }
        match *self {
            Payoff::Put { k } => mul_div_floor(size, (k - s).max(0), AMOUNT_SCALE),
            Payoff::CoveredCall { k } => mul_div_floor(size, (s - k).max(0), s),
            Payoff::CallSpread { k1, k2 } => {
                mul_div_floor(size, (s - k1).clamp(0, k2 - k1), AMOUNT_SCALE)
            }
            Payoff::PutSpread { k1, k2 } => {
                mul_div_floor(size, (k2 - s).clamp(0, k2 - k1), AMOUNT_SCALE)
            }
        }
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use proptest::prelude::*;

    const S: i128 = AMOUNT_SCALE;

    #[test]
    fn known_values() {
        // 1000 XLM put struck at 0.11, settles at 0.10 -> 10 USDC; collateral 110 USDC
        let p = Payoff::Put { k: 1_100_000 };
        assert_eq!(p.collateral(1000 * S), Some(110 * S));
        assert_eq!(p.payoff(1000 * S, 1_000_000), Some(10 * S));
        assert_eq!(p.payoff(1000 * S, 1_200_000), Some(0));
        // call spread 0.11/0.12, 1000 XLM: max 10 USDC
        let cs = Payoff::CallSpread {
            k1: 1_100_000,
            k2: 1_200_000,
        };
        assert_eq!(cs.collateral(1000 * S), Some(10 * S));
        assert_eq!(cs.payoff(1000 * S, 1_150_000), Some(5 * S));
        assert_eq!(cs.payoff(1000 * S, 2_000_000), Some(10 * S));
        assert_eq!(cs.payoff(1000 * S, 1_000_000), Some(0));
        // put spread 0.10/0.11
        let ps = Payoff::PutSpread {
            k1: 1_000_000,
            k2: 1_100_000,
        };
        assert_eq!(ps.payoff(1000 * S, 500_000), Some(10 * S));
        assert_eq!(ps.payoff(1000 * S, 1_050_000), Some(5 * S));
        // covered call: 1000 XLM struck at 0.10, settles 0.125 -> (0.025/0.125)*1000 = 200 XLM
        let cc = Payoff::CoveredCall { k: 1_000_000 };
        assert_eq!(cc.collateral(1000 * S), Some(1000 * S));
        assert_eq!(cc.payoff(1000 * S, 1_250_000), Some(200 * S));
        assert_eq!(cc.payoff(1000 * S, 900_000), Some(0));
        // BTC put: 0.01 BTC struck at 40,000 -> collateral 400 USDC
        let bp = Payoff::Put { k: 40_000 * S };
        assert_eq!(bp.collateral(S / 100), Some(400 * S));
    }

    #[test]
    fn invalid_inputs() {
        assert_eq!(Payoff::Put { k: 0 }.collateral(S), None);
        assert_eq!(Payoff::CallSpread { k1: 5, k2: 5 }.collateral(S), None);
        assert_eq!(Payoff::PutSpread { k1: 0, k2: 5 }.collateral(S), None);
        assert_eq!(Payoff::Put { k: 5 }.collateral(0), None);
        assert_eq!(Payoff::Put { k: 5 }.payoff(S, 0), None);
        assert_eq!(Payoff::Put { k: i128::MAX }.collateral(i128::MAX), None);
    }

    fn any_payoff() -> impl Strategy<Value = Payoff> {
        let k = 1i128..1_000_000 * S;
        prop_oneof![
            k.clone().prop_map(|k| Payoff::Put { k }),
            k.clone().prop_map(|k| Payoff::CoveredCall { k }),
            (k.clone(), 1i128..100_000 * S)
                .prop_map(|(k1, w)| Payoff::CallSpread { k1, k2: k1 + w }),
            (k, 1i128..100_000 * S).prop_map(|(k1, w)| Payoff::PutSpread { k1, k2: k1 + w }),
        ]
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(4096))]

        /// Full collateralisation: collateral >= payoff for every price.
        #[test]
        fn collateral_covers_max_payoff(p in any_payoff(), size in 1i128..1_000_000_000 * S, s in 1i128..10_000_000 * S) {
            let c = p.collateral(size).unwrap();
            let v = p.payoff(size, s).unwrap();
            prop_assert!(v >= 0);
            prop_assert!(v <= c, "payoff {} > collateral {}", v, c);
        }

        /// Spreads lock exactly their max loss (width * size, rounded up).
        #[test]
        fn spreads_lock_max_loss(k1 in 1i128..1_000_000 * S, w in 1i128..100_000 * S, size in 1i128..1_000_000_000 * S) {
            for p in [Payoff::CallSpread { k1, k2: k1 + w }, Payoff::PutSpread { k1, k2: k1 + w }] {
                let c = p.collateral(size).unwrap();
                let max = p.payoff(size, match p { Payoff::CallSpread{..} => k1 + 2 * w, _ => 1 }).unwrap();
                prop_assert!(c - max <= 1, "collateral {} vs max payoff {}", c, max);
            }
        }

        /// Monotonicity: calls/call spreads never decrease with S, puts never increase.
        #[test]
        fn monotone_in_price(p in any_payoff(), size in 1i128..1_000_000 * S, s in 1i128..1_000_000 * S, ds in 1i128..10_000 * S) {
            let a = p.payoff(size, s).unwrap();
            let b = p.payoff(size, s + ds).unwrap();
            match p {
                Payoff::Put { .. } | Payoff::PutSpread { .. } => prop_assert!(b <= a),
                Payoff::CallSpread { .. } => prop_assert!(b >= a),
                // covered call payout in XLM is non-decreasing in S too
                Payoff::CoveredCall { .. } => prop_assert!(b >= a),
            }
        }
    }
}
