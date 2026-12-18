//! Ombrelle option token: one leg (LONG or SHORT) of one instrument.
//!
//! A SEP-41 token built on OpenZeppelin `stellar-tokens` 0.8.0 (audited),
//! 7 decimals, with the `TotalSupply` extension. The market deploys two per
//! instrument on its first tokenised fill and is the token's immutable owner:
//!
//! * only the owner mints (`mint`), burns on redemption (`burn_by_owner`) and
//!   moves tokens for an atomic secondary trade (`move_by_owner`);
//! * the market calls these only on paths where the holder signed the market
//!   call (fill, redeem) or where the payout goes to the holder itself;
//! * holders transfer, approve and burn like any SEP-41 token. Burning
//!   forfeits the claim: the market's redemption pool is not paid out to the
//!   burner.
//!
//! The token is not upgradeable and has no way to change its owner.

#![no_std]

use soroban_sdk::{contract, contractimpl, Address, Env, MuxedAddress, String};
use stellar_access::ownable::{self, OwnableStorageKey};
use stellar_macros::only_owner;
use stellar_tokens::fungible::{
    burnable::{emit_burn, FungibleBurnable},
    emit_transfer,
    total_supply::{decrease_total_supply, FungibleTotalSupply, TotalSupply},
    Base, FungibleToken,
};

/// Option tokens use the same 7 decimals as Stellar assets and the market's sizes.
pub const DECIMALS: u32 = 7;

#[contract]
pub struct OptionToken;

#[contractimpl]
impl OptionToken {
    pub fn __constructor(e: &Env, owner: Address, name: String, symbol: String) {
        Base::set_metadata(e, DECIMALS, name, symbol);
        ownable::set_owner(e, &owner);
    }

    /// The market that mints, burns and redeems this token.
    pub fn owner(e: &Env) -> Address {
        e.storage()
            .instance()
            .get(&OwnableStorageKey::Owner)
            .expect("owner is set at construction")
    }

    #[only_owner]
    pub fn mint(e: &Env, to: Address, amount: i128) {
        TotalSupply::mint(e, &to, amount);
    }

    /// Burn on redemption. The market authorises the redemption itself
    /// (the holder signs the market call, or the payout goes to the holder).
    #[only_owner]
    pub fn burn_by_owner(e: &Env, from: Address, amount: i128) {
        Base::update(e, Some(&from), None, amount);
        decrease_total_supply(e, amount);
        emit_burn(e, &from, amount);
    }

    /// Move tokens for an atomic secondary trade the holder signed on the market.
    #[only_owner]
    pub fn move_by_owner(e: &Env, from: Address, to: Address, amount: i128) {
        Base::update(e, Some(&from), Some(&to), amount);
        emit_transfer(e, &from, &to, None, amount);
    }
}

#[contractimpl(contracttrait)]
impl FungibleToken for OptionToken {
    type ContractType = TotalSupply;
}

#[contractimpl(contracttrait)]
impl FungibleBurnable for OptionToken {}

#[contractimpl(contracttrait)]
impl FungibleTotalSupply for OptionToken {}

#[cfg(test)]
mod test;
