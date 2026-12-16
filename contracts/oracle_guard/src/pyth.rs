//! Minimal parser for a verified Pyth Pro (Lazer) payload.
//!
//! Re-implemented from the documented format (crate `pyth-lazer-stellar-sdk`
//! 0.5.0, Apache-2.0), which we cannot depend on because it pins
//! soroban-sdk 26. Layout (little endian):
//! `magic u32 | timestamp_us u64 | channel u8 | n_feeds u8 | feeds…`,
//! each feed `feed_id u32 | n_props u8 | (prop_id u8, value)…`.

use soroban_sdk::Bytes;

const PAYLOAD_MAGIC: u32 = 2_479_346_549;

/// Price and exponent of one feed, plus the update timestamp.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PythPrice {
    pub timestamp_us: u64,
    pub price: i64,
    pub exponent: i16,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParseError {
    Truncated,
    BadMagic,
    BadChannel,
    BadProperty,
    TrailingBytes,
    FeedMissing,
    FieldMissing,
}

struct Reader<'a> {
    data: &'a Bytes,
    off: u32,
}

impl Reader<'_> {
    fn u8(&mut self) -> Result<u8, ParseError> {
        let b = self.data.get(self.off).ok_or(ParseError::Truncated)?;
        self.off += 1;
        Ok(b)
    }
    fn le(&mut self, n: u32) -> Result<u64, ParseError> {
        let mut v = 0u64;
        for i in 0..n {
            v |= (self.u8()? as u64) << (8 * i);
        }
        Ok(v)
    }
}

/// Extract `feed_id` from a payload already verified by the Pyth verifier.
pub fn parse_feed(payload: &Bytes, feed_id: u32) -> Result<PythPrice, ParseError> {
    let mut r = Reader {
        data: payload,
        off: 0,
    };
    if r.le(4)? as u32 != PAYLOAD_MAGIC {
        return Err(ParseError::BadMagic);
    }
    let timestamp_us = r.le(8)?;
    if !(1..=4).contains(&r.u8()?) {
        return Err(ParseError::BadChannel);
    }
    let n_feeds = r.u8()?;
    let mut found: Option<(Option<i64>, Option<i16>)> = None;
    for _ in 0..n_feeds {
        let id = r.le(4)? as u32;
        let n_props = r.u8()?;
        let (mut price, mut exponent) = (None, None);
        for _ in 0..n_props {
            match r.u8()? {
                // i64 fields where 0 means "absent"
                0 => price = Some(r.le(8)? as i64).filter(|p| *p != 0),
                1 | 2 | 5 | 10 | 11 => {
                    r.le(8)?;
                }
                3 => {
                    r.le(2)?;
                }
                4 => exponent = Some(r.le(2)? as u16 as i16),
                9 => {
                    r.le(2)?;
                }
                // Option<u64/i64> fields: presence flag then value
                6 | 7 | 8 | 12 => {
                    if r.u8()? != 0 {
                        r.le(8)?;
                    }
                }
                13 => {
                    if r.u8()? != 0 {
                        r.le(2)?;
                    }
                }
                _ => return Err(ParseError::BadProperty),
            }
        }
        if id == feed_id {
            found = Some((price, exponent));
        }
    }
    if r.off != payload.len() {
        return Err(ParseError::TrailingBytes);
    }
    let (price, exponent) = found.ok_or(ParseError::FeedMissing)?;
    Ok(PythPrice {
        timestamp_us,
        price: price.ok_or(ParseError::FieldMissing)?,
        exponent: exponent.ok_or(ParseError::FieldMissing)?,
    })
}
