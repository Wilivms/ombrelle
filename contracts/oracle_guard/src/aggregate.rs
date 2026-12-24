//! Pure settlement math: normalisation, median, deviation check, outlier drop
//! and the full fallback procedure. No storage, no cross-contract calls, so it
//! is exhaustively unit- and property-tested.

use ombrelle_common::{
    Settlement, SettlementRule, Source, SourceValue, Underlying, PRICE_DECIMALS,
};
use soroban_sdk::{Env, Vec};

/// Rescale `value` from `from_decimals` to the guard's 14 decimals.
/// Returns `None` on overflow.
pub fn normalize(value: i128, from_decimals: u32) -> Option<i128> {
    if from_decimals >= PRICE_DECIMALS {
        Some(value / 10i128.checked_pow(from_decimals - PRICE_DECIMALS)?)
    } else {
        value.checked_mul(10i128.checked_pow(PRICE_DECIMALS - from_decimals)?)
    }
}

/// Rescale a Pyth `price * 10^exponent` to 14 decimals.
pub fn normalize_pyth(price: i64, exponent: i16) -> Option<i128> {
    let target = -(PRICE_DECIMALS as i32);
    let e = exponent as i32;
    let p = price as i128;
    if e >= target {
        p.checked_mul(10i128.checked_pow((e - target) as u32)?)
    } else {
        Some(p / 10i128.checked_pow((target - e) as u32)?)
    }
}

/// Median of a non-empty list (mean of the two middle values when even).
pub fn median(values: &Vec<SourceValue>) -> i128 {
    let n = values.len() as usize;
    let mut buf = [0i128; 8];
    for (i, v) in values.iter().take(8).enumerate() {
        buf[i] = v.price;
    }
    let s = &mut buf[..n.min(8)];
    s.sort_unstable();
    if n % 2 == 1 {
        s[n / 2]
    } else {
        // average without overflow
        let (a, b) = (s[n / 2 - 1], s[n / 2]);
        a / 2 + b / 2 + (a % 2 + b % 2) / 2
    }
}

/// `|x - reference| <= reference * max_dev_bps / 10_000`.
pub fn within(x: i128, reference: i128, max_dev_bps: u32) -> bool {
    let diff = (x - reference).abs();
    diff.saturating_mul(10_000) <= reference.saturating_mul(max_dev_bps as i128)
}

/// Result of aggregating a set of source values.
pub struct Aggregate {
    pub price: i128,
    pub outlier_dropped: bool,
    pub used: Vec<SourceValue>,
    pub rejected: Vec<SourceValue>,
}

/// Median of >= 2 values that all agree; else, with >= 3 values, drop the one
/// farthest from the median and retry once. `None` if no agreement.
pub fn aggregate(env: &Env, values: &Vec<SourceValue>, max_dev_bps: u32) -> Option<Aggregate> {
    if values.len() < 2 {
        return None;
    }
    let m = median(values);
    if values.iter().all(|v| within(v.price, m, max_dev_bps)) {
        return Some(Aggregate {
            price: m,
            outlier_dropped: false,
            used: values.clone(),
            rejected: Vec::new(env),
        });
    }
    if values.len() < 3 {
        return None;
    }
    let mut far = 0u32;
    for (i, v) in values.iter().enumerate() {
        if (v.price - m).abs() > (values.get_unchecked(far).price - m).abs() {
            far = i as u32;
        }
    }
    let mut rest = values.clone();
    let outlier = rest.get_unchecked(far);
    rest.remove(far);
    let m2 = median(&rest);
    if rest.iter().all(|v| within(v.price, m2, max_dev_bps)) {
        let mut rejected = Vec::new(env);
        rejected.push_back(outlier);
        return Some(Aggregate {
            price: m2,
            outlier_dropped: true,
            used: rest,
            rejected,
        });
    }
    None
}

/// Everything the procedure needs, already read from storage.
pub struct Inputs {
    pub underlying: Underlying,
    pub expiry: u64,
    pub now: u64,
    pub max_age_secs: u64,
    pub extend_secs: u64,
    pub degraded_after_secs: u64,
    pub pyth_tolerance_secs: u64,
    pub max_dev_bps: u32,
    pub reflector_twap: Option<SourceValue>,
    pub chainlink: Vec<SourceValue>,
    pub redstone: Vec<SourceValue>,
    pub pyth: Option<SourceValue>,
}

/// Latest observation at or before `t` that is not older than `max_age`.
fn at_or_before(obs: &Vec<SourceValue>, t: u64, max_age: u64) -> Option<SourceValue> {
    let mut best: Option<SourceValue> = None;
    for o in obs.iter() {
        if o.ts <= t
            && o.ts.saturating_add(max_age) >= t
            && best.as_ref().is_none_or(|b| o.ts > b.ts)
        {
            best = Some(o);
        }
    }
    best
}

/// Earliest observation in `(t, t + extend]`.
fn first_after(obs: &Vec<SourceValue>, t: u64, extend: u64) -> Option<SourceValue> {
    let mut best: Option<SourceValue> = None;
    for o in obs.iter() {
        if o.ts > t && o.ts <= t.saturating_add(extend) && best.as_ref().is_none_or(|b| o.ts < b.ts)
        {
            best = Some(o);
        }
    }
    best
}

/// Late rule, once the procedure below can never succeed any more (DECISIONS E23). `i` already holds the Chainlink
/// rounds around T read back from the feed's history. All of it is frozen, so the result doesn't depend on who asks
/// or when: the median of one value per source, each the one its feed had for T (else its first one after).
/// When only two values disagree, Chainlink's round after T is the third. Values after T count for as long as recording
/// was open: a round published late, after the rule opened, can't change the price.
/// `None`: no evidence about T at all.
pub fn late(env: &Env, i: &Inputs) -> Option<Settlement> {
    let t = i.expiry;
    let mut v: Vec<SourceValue> = Vec::new(env);
    if let Some(p) = i.pyth.clone() {
        v.push_back(p);
    }
    let cl_at = at_or_before(&i.chainlink, t, i.max_age_secs);
    let cl_after = first_after(&i.chainlink, t, i.degraded_after_secs);
    if let Some(c) = cl_at.clone().or(cl_after.clone()) {
        v.push_back(c);
    }
    if let Some(r) = at_or_before(&i.redstone, t, i.max_age_secs)
        .or_else(|| first_after(&i.redstone, t, i.degraded_after_secs))
    {
        v.push_back(r);
    }
    if let (2, Some(_), Some(c)) = (v.len(), cl_at, cl_after) {
        v.push_back(c);
    }
    if v.is_empty() {
        return None;
    }
    Some(Settlement {
        underlying: i.underlying,
        expiry: t,
        price: median(&v),
        // the market decodes the five rules it was built with: a sixth would make it refuse the settlement.
        // `LateSettled` and `late()` are what flags it.
        rule: SettlementRule::Degraded,
        used: v,
        rejected: Vec::new(env),
        settled_at: i.now,
    })
}

/// Settlement procedure (docs/architecture.md, decision D2):
/// 1. Pyth signed update at T, if corroborated by another source within max_dev.
/// 2. Median of in-window values (Reflector TWAP, Chainlink, RedStone), outlier drop.
/// 3. Extended window: push-feed values up to `extend_secs` after T.
/// 4. After `degraded_after_secs`: Reflector CEX TWAP alone, flagged `Degraded`.
/// 5. Otherwise `None`: settlement is delayed (retry later; [`late`] once nothing can be added).
pub fn settle(env: &Env, i: &Inputs) -> Option<Settlement> {
    let t = i.expiry;
    let mut primary: Vec<SourceValue> = Vec::new(env);
    if let Some(r) = i.reflector_twap.clone() {
        primary.push_back(r);
    }
    let cl = at_or_before(&i.chainlink, t, i.max_age_secs);
    let rs = at_or_before(&i.redstone, t, i.max_age_secs);
    if let Some(v) = cl.clone() {
        primary.push_back(v);
    }
    if let Some(v) = rs.clone() {
        primary.push_back(v);
    }

    let out = |price, rule, used, rejected| Settlement {
        underlying: i.underlying,
        expiry: t,
        price,
        rule,
        used,
        rejected,
        settled_at: i.now,
    };

    // 1. Pyth preferred, if corroborated.
    let mut pyth_rejected: Vec<SourceValue> = Vec::new(env);
    if let Some(p) = i.pyth.clone() {
        if p.ts <= t && p.ts.saturating_add(i.pyth_tolerance_secs) >= t {
            let mut used = Vec::new(env);
            let mut rejected = Vec::new(env);
            for v in primary.iter() {
                if within(v.price, p.price, i.max_dev_bps) {
                    used.push_back(v);
                } else {
                    rejected.push_back(v);
                }
            }
            if !used.is_empty() {
                used.push_front(p.clone());
                return Some(out(p.price, SettlementRule::PythPreferred, used, rejected));
            }
            pyth_rejected.push_back(p);
        }
    }

    let with_pyth_rejected = |mut a: Vec<SourceValue>| {
        a.append(&pyth_rejected);
        a
    };

    // Until T + extend, a settlement without a corroborated Pyth value must
    // include the Reflector CEX TWAP around T. Without this, whoever calls
    // `finalize` first (permissionless, from T + finalize_delay) could settle
    // on push-feed values recorded before T — possibly hours old — before the
    // TWAP is captured (security review 2026-12-18, SECURITY.md S1).
    if i.reflector_twap.is_none() && i.now < t.saturating_add(i.extend_secs) {
        return None;
    }

    // 2. In-window median.
    if let Some(a) = aggregate(env, &primary, i.max_dev_bps) {
        let rule = if a.outlier_dropped {
            SettlementRule::OutlierDropped
        } else {
            SettlementRule::Median
        };
        return Some(out(a.price, rule, a.used, with_pyth_rejected(a.rejected)));
    }

    // 3. Extended window: push feeds may publish after T.
    let mut extended: Vec<SourceValue> = Vec::new(env);
    let mut used_late = false;
    if let Some(r) = i.reflector_twap.clone() {
        extended.push_back(r);
    }
    for (pre, obs) in [(cl, &i.chainlink), (rs, &i.redstone)] {
        match pre {
            Some(v) => extended.push_back(v),
            None => {
                if let Some(v) = first_after(obs, t, i.extend_secs) {
                    used_late = true;
                    extended.push_back(v);
                }
            }
        }
    }
    if used_late {
        if let Some(a) = aggregate(env, &extended, i.max_dev_bps) {
            return Some(out(
                a.price,
                SettlementRule::ExtendedWindow,
                a.used,
                with_pyth_rejected(a.rejected),
            ));
        }
    }

    // 4. Degraded: Reflector external CEX feed only, after the grace period.
    if i.now >= t.saturating_add(i.degraded_after_secs) {
        if let Some(r) = i.reflector_twap.clone() {
            let mut used = Vec::new(env);
            used.push_back(r.clone());
            let mut rejected = Vec::new(env);
            for v in extended.iter() {
                if v.source != Source::ReflectorCex {
                    rejected.push_back(v);
                }
            }
            return Some(out(
                r.price,
                SettlementRule::Degraded,
                used,
                with_pyth_rejected(rejected),
            ));
        }
    }
    None
}
