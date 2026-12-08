// Prints the consensus price for mints given on the command line (no chain access).
import { jupiterPrices, priceOf } from "../src/keeper/sources";
import { scaledToUsd } from "../src/math";
const mints = process.argv.slice(2);
const jup = await jupiterPrices(mints);
for (const m of mints) {
  const c = await priceOf(m, jup);
  console.log(m.slice(0, 6), "price", scaledToUsd(c.price), "sources", c.sources, "conf%", c.price ? Number((c.conf * 10000n) / c.price) / 100 : null, "topLiq", Math.round(c.topLiquidityUsd));
  for (const v of c.agreeing) console.log("   ok ", v.venue, scaledToUsd(v.price), v.reporters.join("+"), Math.round(v.liquidityUsd));
  for (const v of c.rejected) console.log("   out", v.venue, scaledToUsd(v.price), v.reporters.join("+"), Math.round(v.liquidityUsd));
}
