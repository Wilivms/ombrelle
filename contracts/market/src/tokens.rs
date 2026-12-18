//! Option tokens: every instrument can be held as two SEP-41 tokens.
//!
//! * **LONG** pays the holder's payoff per unit at settlement.
//! * **SHORT** pays the collateral per unit minus that payoff.
//!
//! The market deploys both tokens (`option_token` WASM, OZ `stellar-tokens`)
//! on the instrument's first tokenised fill and is their only minter. Each
//! instrument has a [`TokenPool`]: the collateral backing the outstanding
//! tokens and the supply the market accounts for. Every payout is a pro-rata
//! share of what is left (`left * amount / supply`), and the last unit takes
//! the remainder, so rounding can never pay out more than the pool holds.
//!
//! * Before settlement, a LONG + SHORT pair is worth its collateral:
//!   `redeem_pair` returns it at any time, and a maker's matching legs are
//!   netted back into its vault after each trade.
//! * The first redemption after settlement fixes the split:
//!   `long_pool = min(payoff(supply), collateral)` and `short_pool = the rest`.
//! * Secondary RFQ: `TakerSellsLong` (the maker buys LONG back) and
//!   `TakerBuysBack` (the writer hands SHORT to the maker, gets its collateral
//!   back and pays the premium). The market moves the tokens as their owner,
//!   on a market call the taker signed.

use crate::*;
use soroban_sdk::{contractclient, String};

/// The option token's owner-only interface (see `contracts/option_token`).
#[allow(dead_code)]
#[contractclient(name = "OptionTokenClient")]
pub trait OptionTokenInterface {
    fn mint(e: Env, to: Address, amount: i128);
    fn burn_by_owner(e: Env, from: Address, amount: i128);
    fn move_by_owner(e: Env, from: Address, to: Address, amount: i128);
    fn balance(e: Env, id: Address) -> i128;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TokenPool {
    pub long: Address,
    pub short: Address,
    pub underlying: Underlying,
    pub expiry: u64,
    pub collateral_token: Address,
    /// Collateral backing every outstanding LONG + SHORT unit.
    pub collateral: i128,
    /// Outstanding units as the market accounts for them. Tokens a holder
    /// burns directly on the token contract stay counted: their share is
    /// forfeited, never paid to anyone else.
    pub long_supply: i128,
    pub short_supply: i128,
    /// Set by the first redemption after settlement.
    pub fixed: bool,
    pub long_pool: i128,
    pub short_pool: i128,
}

/// Which token a redemption burns.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Leg {
    Long = 0,
    Short = 1,
    Pair = 2,
}

#[contractevent(topics = ["tokens"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TokensCreated {
    pub instrument: Instrument,
    pub long: Address,
    pub short: Address,
    pub underlying: Underlying,
    pub expiry: u64,
}

/// A position became tokens: new fills, and migrations (`tokenize_position`).
#[contractevent(topics = ["tokenized"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PositionTokenized {
    #[topic]
    pub position_id: u64,
    pub instrument: Instrument,
    pub holder: Address,
    pub writer: Address,
    pub size: i128,
    pub collateral: i128,
    /// false: minted by the fill itself; true: an existing position migrated.
    pub migrated: bool,
}

/// A secondary RFQ trade: the taker exits a LONG or a SHORT before expiry.
#[contractevent(topics = ["exit"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EarlyExit {
    #[topic]
    pub maker: Address,
    #[topic]
    pub taker: Address,
    pub instrument: Instrument,
    pub side: Side,
    pub size: i128,
    pub premium: i128,
    /// TakerBuysBack: collateral returned to the taker by the maker.
    pub collateral: i128,
    pub nonce: u64,
}

#[contractevent(topics = ["redeem"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Redeemed {
    #[topic]
    pub holder: Address,
    pub instrument: Instrument,
    pub leg: Leg,
    pub amount: i128,
    pub payout: i128,
    pub token: Address,
    /// CAP-84 client id when paid to a muxed address of the holder.
    pub muxed_id: Option<u64>,
    /// true when credited to the holder's maker vault.
    pub to_vault: bool,
}

pub(crate) fn enabled(env: &Env) -> bool {
    env.storage().instance().has(&DataKey::TokenWasm)
}

pub(crate) fn load_pool(env: &Env, ins: &Instrument) -> Result<TokenPool, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Tokens(ins.clone()))
        .ok_or(Error::NotTokenized)
}

fn save_pool(env: &Env, ins: &Instrument, pool: &TokenPool) {
    let key = DataKey::Tokens(ins.clone());
    env.storage().persistent().set(&key, pool);
    bump_until(env, &key, pool.expiry);
}

/// Keep the two token contracts (instance + code) alive like the pool.
pub(crate) fn bump_tokens(env: &Env, pool: &TokenPool) {
    let now = env.ledger().timestamp();
    let to_expiry = (pool.expiry.saturating_sub(now) / LEDGER_SECS).min(u32::MAX as u64) as u32;
    let ttl = to_expiry
        .saturating_add(RETENTION_AFTER_EXPIRY_LEDGERS)
        .min(env.storage().max_ttl());
    let d = env.deployer();
    for t in [&pool.long, &pool.short] {
        d.extend_ttl_for_contract_instance(t.clone(), ttl / 2, ttl);
        d.extend_ttl_for_code(t.clone(), ttl / 2, ttl);
    }
}

/// The instrument's pool, deploying its two tokens on first use.
fn ensure_pool(env: &Env, cfg: &MarketConfig, ins: &Instrument) -> Result<TokenPool, Error> {
    if let Some(p) = env.storage().persistent().get(&DataKey::Tokens(ins.clone())) {
        return Ok(p);
    }
    let wasm: BytesN<32> = env
        .storage()
        .instance()
        .get(&DataKey::TokenWasm)
        .ok_or(Error::TokensDisabled)?;
    let (_, token, s, _) = resolve(env, cfg, ins)?;
    let hi = match ins {
        Instrument::CallSpread(_, hi) | Instrument::PutSpread(_, hi) => Some(load_series(env, *hi)?),
        _ => None,
    };
    let base = names::base(env, ins, &s, hi.as_ref());
    let me = env.current_contract_address();
    let deploy = |leg: u8| -> Address {
        let mut seed = ins.clone().to_xdr(env);
        seed.push_back(leg);
        let salt: BytesN<32> = env.crypto().sha256(&seed).into();
        let (name, symbol) = names::render(env, &base, leg == 0);
        env.deployer()
            .with_current_contract(salt)
            .deploy_contract(ContractExecutable::Wasm(wasm.clone()), (me.clone(), name, symbol))
    };
    let long = deploy(0);
    let short = deploy(1);
    let pool = TokenPool {
        long: long.clone(),
        short: short.clone(),
        underlying: s.underlying,
        expiry: s.expiry,
        collateral_token: token,
        collateral: 0,
        long_supply: 0,
        short_supply: 0,
        fixed: false,
        long_pool: 0,
        short_pool: 0,
    };
    save_pool(env, ins, &pool);
    bump_tokens(env, &pool);
    TokensCreated {
        instrument: ins.clone(),
        long,
        short,
        underlying: s.underlying,
        expiry: s.expiry,
    }
    .publish(env);
    Ok(pool)
}

/// Mint a position's size as LONG to its holder and SHORT to its writer, and
/// move its collateral into the instrument's pool.
pub(crate) fn mint_position(
    env: &Env,
    cfg: &MarketConfig,
    pos: &Position,
    migrated: bool,
) -> Result<(), Error> {
    let mut pool = ensure_pool(env, cfg, &pos.instrument)?;
    if pool.fixed {
        return Err(Error::SeriesClosed);
    }
    pool.collateral = pool.collateral.checked_add(pos.collateral).ok_or(Error::Overflow)?;
    pool.long_supply = pool.long_supply.checked_add(pos.size).ok_or(Error::Overflow)?;
    pool.short_supply = pool.short_supply.checked_add(pos.size).ok_or(Error::Overflow)?;
    OptionTokenClient::new(env, &pool.long).mint(&pos.holder, &pos.size);
    OptionTokenClient::new(env, &pool.short).mint(&pos.writer, &pos.size);
    save_pool(env, &pos.instrument, &pool);
    PositionTokenized {
        position_id: pos.id,
        instrument: pos.instrument.clone(),
        holder: pos.holder.clone(),
        writer: pos.writer.clone(),
        size: pos.size,
        collateral: pos.collateral,
        migrated,
    }
    .publish(env);
    net_maker(env, &pos.maker, &pos.instrument)
}

/// `left * amount / supply`, the whole of `left` for the last unit.
fn share(left: i128, amount: i128, supply: i128) -> Result<i128, Error> {
    if amount <= 0 || amount > supply {
        return Err(Error::InvalidAmount);
    }
    if amount == supply {
        return Ok(left);
    }
    left.checked_mul(amount)
        .map(|x| x / supply)
        .ok_or(Error::Overflow)
}

/// Pre-settlement value of `amount` pairs: their share of the collateral.
fn take_pairs(pool: &mut TokenPool, amount: i128) -> Result<i128, Error> {
    debug_assert!(!pool.fixed && pool.long_supply == pool.short_supply);
    let out = share(pool.collateral, amount, pool.long_supply)?;
    pool.collateral -= out;
    pool.long_supply -= amount;
    pool.short_supply -= amount;
    Ok(out)
}

fn take_leg(pool: &mut TokenPool, leg: Leg, amount: i128) -> Result<i128, Error> {
    let (left, supply) = match leg {
        Leg::Long => (&mut pool.long_pool, &mut pool.long_supply),
        Leg::Short => (&mut pool.short_pool, &mut pool.short_supply),
        Leg::Pair => return Err(Error::InvalidAmount),
    };
    let out = share(*left, amount, *supply)?;
    *left -= out;
    *supply -= amount;
    pool.collateral -= out;
    Ok(out)
}

/// Split the pool between LONG and SHORT at the settlement price (once).
fn fix(env: &Env, cfg: &MarketConfig, ins: &Instrument, pool: &mut TokenPool, price: i128) -> Result<(), Error> {
    if pool.fixed {
        return Ok(());
    }
    let (payoff, _, _, _) = resolve(env, cfg, ins)?;
    let long = if pool.long_supply > 0 {
        payoff
            .payoff(pool.long_supply, price)
            .ok_or(Error::Overflow)?
            .min(pool.collateral)
    } else {
        0
    };
    pool.long_pool = long;
    pool.short_pool = pool.collateral - long;
    pool.fixed = true;
    Ok(())
}

fn reduce_oi(env: &Env, cfg: &MarketConfig, ins: &Instrument, amount: i128) -> Result<(), Error> {
    let (_, _, _, legs) = resolve(env, cfg, ins)?;
    for id in legs.iter() {
        let k = DataKey::OpenInterest(id);
        let oi: i128 = env.storage().persistent().get(&k).unwrap_or(0);
        env.storage().persistent().set(&k, &(oi - amount).max(0));
    }
    Ok(())
}

fn is_maker(env: &Env, a: &Address) -> bool {
    env.storage().persistent().has(&DataKey::Maker(a.clone()))
}

fn credit_vault(env: &Env, maker: &Address, token: &Address, amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        return Ok(());
    }
    let bal = add_balance(env, maker, token, amount)?;
    MakerFunds {
        maker: maker.clone(),
        token: token.clone(),
        delta: amount,
        balance: bal,
    }
    .publish(env);
    Ok(())
}

/// A maker holding both legs before settlement: burn the matching pairs and
/// credit their collateral to its vault.
pub(crate) fn net_maker(env: &Env, maker: &Address, ins: &Instrument) -> Result<(), Error> {
    let mut pool = load_pool(env, ins)?;
    if pool.fixed {
        return Ok(());
    }
    let n = OptionTokenClient::new(env, &pool.long)
        .balance(maker)
        .min(OptionTokenClient::new(env, &pool.short).balance(maker));
    if n <= 0 {
        return Ok(());
    }
    let out = take_pairs(&mut pool, n)?;
    OptionTokenClient::new(env, &pool.long).burn_by_owner(maker, &n);
    OptionTokenClient::new(env, &pool.short).burn_by_owner(maker, &n);
    save_pool(env, ins, &pool);
    reduce_oi(env, &config(env), ins, n)?;
    credit_vault(env, maker, &pool.collateral_token, out)?;
    Redeemed {
        holder: maker.clone(),
        instrument: ins.clone(),
        leg: Leg::Pair,
        amount: n,
        payout: out,
        token: pool.collateral_token,
        muxed_id: None,
        to_vault: true,
    }
    .publish(env);
    Ok(())
}

/// `TakerSellsLong` / `TakerBuysBack`, after `fill_rfq`'s quote checks.
pub(crate) fn secondary_fill(
    env: &Env,
    cfg: &MarketConfig,
    taker: &Address,
    quote: &Quote,
) -> Result<(), Error> {
    let (_, _, s, _) = resolve(env, cfg, &quote.instrument)?;
    if s.underlying != quote.underlying || s.expiry != quote.expiry {
        return Err(Error::InvalidInstrument);
    }
    if env.ledger().timestamp() + cfg.fill_cutoff_secs >= s.expiry {
        return Err(Error::SeriesClosed);
    }
    let p = params(env, s.underlying)?;
    if quote.size < p.min_size || quote.size > p.max_size_per_fill {
        return Err(Error::SizeOutOfRange);
    }
    let pool = load_pool(env, &quote.instrument)?;
    let this = env.current_contract_address();
    let mut collateral = 0;
    match quote.side {
        Side::TakerSellsLong => {
            // maker pays the premium from its vault, takes the LONG
            let bal = add_balance(env, &quote.maker, &cfg.usdc, -quote.premium)?;
            if quote.premium > 0 {
                MakerFunds {
                    maker: quote.maker.clone(),
                    token: cfg.usdc.clone(),
                    delta: -quote.premium,
                    balance: bal,
                }
                .publish(env);
            }
            OptionTokenClient::new(env, &pool.long).move_by_owner(taker, &quote.maker, &quote.size);
            transfer(env, &cfg.usdc, &this, taker, quote.premium);
        }
        Side::TakerBuysBack => {
            // the writer hands its SHORT to the maker: the maker returns the
            // collateral share from its vault, the writer pays the premium
            collateral = share(pool.collateral, quote.size, pool.short_supply)?;
            let bal = add_balance(env, &quote.maker, &pool.collateral_token, -collateral)?;
            MakerFunds {
                maker: quote.maker.clone(),
                token: pool.collateral_token.clone(),
                delta: -collateral,
                balance: bal,
            }
            .publish(env);
            OptionTokenClient::new(env, &pool.short).move_by_owner(taker, &quote.maker, &quote.size);
            transfer(env, &cfg.usdc, taker, &this, quote.premium);
            let bal = add_balance(env, &quote.maker, &cfg.usdc, quote.premium)?;
            if quote.premium > 0 {
                MakerFunds {
                    maker: quote.maker.clone(),
                    token: cfg.usdc.clone(),
                    delta: quote.premium,
                    balance: bal,
                }
                .publish(env);
            }
            transfer(env, &pool.collateral_token, &this, taker, collateral);
        }
        _ => return Err(Error::InvalidInstrument),
    }
    EarlyExit {
        maker: quote.maker.clone(),
        taker: taker.clone(),
        instrument: quote.instrument.clone(),
        side: quote.side,
        size: quote.size,
        premium: quote.premium,
        collateral,
        nonce: quote.nonce,
    }
    .publish(env);
    net_maker(env, &quote.maker, &quote.instrument)
}

/// Settlement price of the pool's expiry: settles it if needed (`trigger`),
/// or only reads an existing record.
fn price(env: &Env, pool: &TokenPool, trigger: bool) -> Result<Option<i128>, Error> {
    if trigger {
        return Ok(Some(
            Market::settle_expiry(env.clone(), pool.underlying, pool.expiry)?.price,
        ));
    }
    Ok(env
        .storage()
        .persistent()
        .get::<_, ExpirySettlement>(&DataKey::Settled(pool.underlying, pool.expiry))
        .map(|s| s.price))
}

/// Holder-signed redemption of `amount` of one leg (or pairs) to `to`, an
/// address of the holder's own (muxed allowed, CAP-84).
pub(crate) fn redeem(
    env: &Env,
    holder: &Address,
    ins: &Instrument,
    leg: Leg,
    amount: i128,
    to: &MuxedAddress,
) -> Result<i128, Error> {
    holder.require_auth();
    if to.address() != *holder {
        return Err(Error::InvalidPayoutAddress);
    }
    if amount <= 0 {
        return Err(Error::InvalidAmount);
    }
    let cfg = config(env);
    let mut pool = load_pool(env, ins)?;
    let out = match leg {
        Leg::Pair => match price(env, &pool, false)? {
            None if !pool.fixed => {
                let out = take_pairs(&mut pool, amount)?;
                reduce_oi(env, &cfg, ins, amount)?;
                out
            }
            p => {
                let p = p.ok_or(Error::NotExpired)?;
                fix(env, &cfg, ins, &mut pool, p)?;
                take_leg(&mut pool, Leg::Long, amount)? + take_leg(&mut pool, Leg::Short, amount)?
            }
        },
        _ => {
            let p = price(env, &pool, true)?.ok_or(Error::NotExpired)?;
            fix(env, &cfg, ins, &mut pool, p)?;
            take_leg(&mut pool, leg, amount)?
        }
    };
    if leg != Leg::Short {
        OptionTokenClient::new(env, &pool.long).burn_by_owner(holder, &amount);
    }
    if leg != Leg::Long {
        OptionTokenClient::new(env, &pool.short).burn_by_owner(holder, &amount);
    }
    save_pool(env, ins, &pool);
    if out > 0 {
        TokenClient::new(env, &pool.collateral_token).transfer(
            &env.current_contract_address(),
            to,
            &out,
        );
    }
    Redeemed {
        holder: holder.clone(),
        instrument: ins.clone(),
        leg,
        amount,
        payout: out,
        token: pool.collateral_token,
        muxed_id: to.id(),
        to_vault: false,
    }
    .publish(env);
    Ok(out)
}

/// After settlement, redeem all of `holder`'s LONG and SHORT of `ins`.
/// Permissionless (the keeper calls it): the payout goes to the holder, or
/// to its vault if the holder is a maker.
pub(crate) fn redeem_for(env: &Env, holder: &Address, ins: &Instrument) -> Result<(i128, i128), Error> {
    let cfg = config(env);
    let mut pool = load_pool(env, ins)?;
    let p = price(env, &pool, true)?.ok_or(Error::NotExpired)?;
    fix(env, &cfg, ins, &mut pool, p)?;
    let vault = is_maker(env, holder);
    let mut outs = (0i128, 0i128);
    for leg in [Leg::Long, Leg::Short] {
        let token = if leg == Leg::Long { pool.long.clone() } else { pool.short.clone() };
        let amount = OptionTokenClient::new(env, &token).balance(holder);
        if amount <= 0 {
            continue;
        }
        let out = take_leg(&mut pool, leg, amount)?;
        OptionTokenClient::new(env, &token).burn_by_owner(holder, &amount);
        if vault {
            credit_vault(env, holder, &pool.collateral_token, out)?;
        } else {
            transfer(env, &pool.collateral_token, &env.current_contract_address(), holder, out);
        }
        Redeemed {
            holder: holder.clone(),
            instrument: ins.clone(),
            leg,
            amount,
            payout: out,
            token: pool.collateral_token.clone(),
            muxed_id: None,
            to_vault: vault,
        }
        .publish(env);
        if leg == Leg::Long {
            outs.0 = out;
        } else {
            outs.1 = out;
        }
    }
    save_pool(env, ins, &pool);
    Ok(outs)
}

/// Token names, e.g. `oXLM-P-0.106-25DEC26-L` / `oXLMP-L`.
pub(crate) mod names {
    use super::*;

    const MONTHS: [&[u8; 3]; 12] = [
        b"JAN", b"FEB", b"MAR", b"APR", b"MAY", b"JUN", b"JUL", b"AUG", b"SEP", b"OCT", b"NOV",
        b"DEC",
    ];

    /// Fixed-capacity ASCII buffer (no allocator in contracts).
    pub struct Buf {
        pub b: [u8; 64],
        pub n: usize,
    }

    impl Buf {
        pub fn new() -> Self {
            Buf { b: [0; 64], n: 0 }
        }
        pub fn push(&mut self, s: &[u8]) {
            for c in s {
                if self.n < self.b.len() {
                    self.b[self.n] = *c;
                    self.n += 1;
                }
            }
        }
        fn num(&mut self, mut v: u128, min_digits: usize) {
            let mut d = [0u8; 40];
            let mut i = 0;
            while v > 0 || i < min_digits.max(1) {
                d[i] = b'0' + (v % 10) as u8;
                v /= 10;
                i += 1;
            }
            while i > 0 {
                i -= 1;
                self.push(&[d[i]]);
            }
        }
        /// 7-decimal fixed point, trailing zeros trimmed: 1_060_000 -> "0.106".
        pub fn amount(&mut self, v: i128) {
            let v = v.max(0) as u128;
            let (int, mut frac) = (v / 10_000_000, v % 10_000_000);
            self.num(int, 1);
            if frac > 0 {
                let mut digits = 7;
                while frac % 10 == 0 {
                    frac /= 10;
                    digits -= 1;
                }
                self.push(b".");
                self.num(frac, digits);
            }
        }
        /// Unix seconds -> `25DEC26`.
        pub fn date(&mut self, ts: u64) {
            let (y, m, d) = civil(ts / 86_400);
            self.num(d as u128, 2);
            self.push(MONTHS[(m - 1) as usize]);
            self.num((y % 100) as u128, 2);
        }
        pub fn bytes(&self) -> &[u8] {
            &self.b[..self.n]
        }
    }

    /// Days since 1970-01-01 -> (year, month, day). H. Hinnant's algorithm.
    pub fn civil(days: u64) -> (i64, u32, u32) {
        let z = days as i64 + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
        let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
        let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
        (y, m, d)
    }

    /// (`XLM-P-0.106-25DEC26`, `XLMP`): the part shared by both legs.
    pub fn base(_env: &Env, ins: &Instrument, s: &Series, hi: Option<&Series>) -> (Buf, Buf) {
        let (asset, kind): (&[u8], &[u8]) = (
            if s.underlying == Underlying::Xlm { b"XLM" } else { b"BTC" },
            match ins {
                Instrument::Put(_) => b"P",
                Instrument::CoveredCall(_) => b"C",
                Instrument::CallSpread(..) => b"CS",
                Instrument::PutSpread(..) => b"PS",
            },
        );
        let mut name = Buf::new();
        name.push(asset);
        name.push(b"-");
        name.push(kind);
        name.push(b"-");
        name.amount(s.strike);
        if let Some(h) = hi {
            name.push(b"/");
            name.amount(h.strike);
        }
        name.push(b"-");
        name.date(s.expiry);
        let mut sym = Buf::new();
        sym.push(asset);
        sym.push(kind);
        (name, sym)
    }

    /// LONG: `oXLM-P-0.106-25DEC26-L` / `oXLMP-L`; SHORT ends in `-S`.
    pub fn render(env: &Env, base: &(Buf, Buf), long: bool) -> (String, String) {
        let suffix: &[u8] = if long { b"-L" } else { b"-S" };
        let mut name = Buf::new();
        name.push(b"o");
        name.push(base.0.bytes());
        name.push(suffix);
        let mut sym = Buf::new();
        sym.push(b"o");
        sym.push(base.1.bytes());
        sym.push(suffix);
        (
            String::from_bytes(env, name.bytes()),
            String::from_bytes(env, sym.bytes()),
        )
    }
}
