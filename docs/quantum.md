# A quantum-safe key for your account

**The problem.** Accounts are protected by signatures. A quantum computer large enough could forge the ones used today, passkeys included. None exists yet, and nobody knows when one will. Changing signatures takes years, so [Stellar has started](https://developers.stellar.org/docs/build/quantum-readiness): since Protocol 30 (November 2026), a contract can check ML-DSA, the signature [NIST standardised](https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.204.pdf) to resist them.

**What we do.** A passkey account can add a second key, ML-DSA-65. From then on the account refuses anything its owner signs without **both** signatures. It is one button, in the account panel, and one touch still signs everything.

**Seen for real.** The same transfer from the same account, on testnet: [accepted with both keys](https://stellar.expert/explorer/testnet/tx/b5e3a68f939783a56b58e2d1caa93b4272f07d05c8a91f28cb115cc4d537852f), [refused with the passkey alone](https://stellar.expert/explorer/testnet/tx/157c4698b2e01873f7f10a72f3b3607b99006b1972c1188b2f87b12ad6ab58e8) (FAILED on purpose). The second one was signed with the passkey's real key: a forged signature would look the same to the account. Play it again: `node scripts/quantum-demo.ts <identity>`.

## How it works
1. The passkey makes a secret each time it signs (WebAuthn's PRF extension). The browser derives the ML-DSA key from it, signs, and forgets it. Nothing is stored, and a passkey synced to another device gives the same key there. ([`quantum.ts`](../app/src/wallet/quantum.ts))
2. The account is an OpenZeppelin smart account. It keeps a list of signers in one rule, and all of them must sign. We add one; its code doesn't change.
3. [`mldsa_verifier`](../contracts/mldsa_verifier/src/lib.rs) checks the signature with Stellar's host function. It has no state, no admin and no upgrade. The account stores the key's SHA-256, since the key itself (1,952 bytes) is over its limit; each signature carries the key (5,261 bytes in all).
4. Before the account changes, the site makes the key twice and has the live contract check a signature from it. If the two differ, or the check fails, nothing is sent.

## What it covers, and what it doesn't
| | Needs the second key? |
|---|---|
| Buying, selling, claiming, sending money, changing the account's rules, removing the second key | **Yes** |
| What the agent does inside the rules you signed | No. The agent has its own Ed25519 key. Whoever forged it could trade inside your limits, and no further |
| What your hosted maker quotes | No. Makers' quotes are signed with Ed25519, which the market contract checks. The loss stays within the maker's vault |
| The transaction's fee payer, and the network itself | No. They still use Ed25519; Stellar plans them [for later](https://stellar.org/quantum-readiness) |

- **It is an option, off by default.** Our options last two months at most, so today's gain is small. It is a step towards accounts that hold money for years.
- **Both keys come from one passkey.** The second key protects against forged signatures, not against somebody who has your passkey and can unlock it. If the passkey is lost, or stops giving the secret, nobody can recover the account.
- **Tried on two real devices so far,** by the builder on the live site on 27 December: [Touch ID on a Mac](https://stellar.expert/explorer/testnet/tx/78de144e87f8fe7977d895009bc76e3a5e6e68da0a3781f6e2943b4848a94c3c) and [Face ID on an iPhone](https://stellar.expert/explorer/testnet/tx/9f6d9e3eccfabdb6e0ddadf8c582a0e470dcf39bd27138bcc9be693ce627e421). The other tries used Chromium's simulated passkey.
- **You need the same passkey.** In a browser that can't give the secret, the account can't sign. Remove the second key first if you are moving to one.
- **Which passkeys.** Those that support PRF: iCloud Keychain and Google Password Manager do, in recent browsers. An account made on Ombrelle before 27 December 2026 may not. The site says so and changes nothing.
- **Not audited,** and we are not the first on Stellar: Nido, Manatee Wallet and Crossmint have [accounts with ML-DSA](https://developers.stellar.org/docs/build/quantum-readiness/ecosystem). Here it protects an account that trades options.
