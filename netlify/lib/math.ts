/**
 * Floating-point safeguards. In JavaScript 1.10005 - 1.1 is 0.00004999999999998899, so a naive
 * "price difference / pip size" can come out as 0.4999999 pips and flip a comparison or a rounding step.
 * Always run price differences through these helpers before turning them into pips or sizes.
 */

/** Decimal places of a price for a given pip size (EURUSD pip 0.0001 -> 5 digits, USDJPY pip 0.01 -> 3). */
export function priceDigitsFor(pipSize: number): number {
  return Math.max(0, Math.round(-Math.log10(pipSize)) + 1);
}

/** Rounds to `decimals` places, nudging away from zero so values like 1.0049999999999 round the way a human expects. */
export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const nudge = value >= 0 ? 1e-9 : -1e-9;
  return Math.round(value * factor + nudge) / factor;
}

/** Price difference -> pips, cleaned of binary floating-point noise and rounded to 0.1 pip. */
export function priceDiffToPips(diff: number, pipSize: number): number {
  const cleaned = roundTo(diff, priceDigitsFor(pipSize));
  return roundTo(cleaned / pipSize, 1);
}

/** Pips -> price distance, rounded to the symbol's price precision. */
export function pipsToPriceDiff(pips: number, pipSize: number): number {
  return roundTo(pips * pipSize, priceDigitsFor(pipSize));
}
