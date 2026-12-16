// Print the raw ed25519 public key (hex) of a G... address.
import { StrKey } from "@stellar/stellar-sdk";
process.stdout.write(Buffer.from(StrKey.decodeEd25519PublicKey(process.argv[2])).toString("hex"));
