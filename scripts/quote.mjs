// Minimal RFQ round trip with a FIXED price (no pricing model).
//
//   node scripts/quote.mjs '<instrument json>' <TakerBuys|TakerSells> <size> <premium> [taker-identity]
//   e.g. node scripts/quote.mjs '{"Put":1}' TakerBuys 1000 2
//        node scripts/quote.mjs '{"CallSpread":[2,3]}' TakerBuys 1000 3
//
// size and premium are in whole units (underlying / USDC).
import { quoteAndFill } from "./lib/quote.mjs";

const [instrument, side, size, premium, takerId] = process.argv.slice(2);
if (!premium) {
  console.error("usage: node scripts/quote.mjs '<instrument json>' <side> <size> <premium> [taker]");
  process.exit(1);
}
const r = quoteAndFill({ instrument: JSON.parse(instrument), side, size, premium, takerId });
console.log(`filled position ${r.positionId}: ${r.url}`);
