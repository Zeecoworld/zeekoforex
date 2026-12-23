/** Position sizing. Pure functions, shared by the browser and the Netlify function. */

export const MAX_RISK_PCT = 0.5; // outer bound; the mandate USD 2/trade cap binds first on a USD 10k baseline

export interface SizingInput {
  balance: number;
  /** Percent of balance to risk on this trade, e.g. 0.5. */
  riskPct: number;
  stopPips: number;
  /** Value of one pip for ONE unit, in the account currency. */
  pipValuePerUnit: number;
  minUnits: number;
  maxUnits: number;
  stepUnits: number;
}

export type SizingResult =
  | { ok: true; units: number; lots: number; riskAmount: number; riskPctActual: number; targetRisk: number }
  | { ok: false; reason: string };

export function positionSize(i: SizingInput): SizingResult {
  const positive = [i.balance, i.riskPct, i.stopPips, i.pipValuePerUnit, i.stepUnits].every((v) => Number.isFinite(v) && v > 0);
  if (!positive) return { ok: false, reason: 'Enter a positive risk % and stop distance.' };
  if (i.riskPct > MAX_RISK_PCT) {
    return { ok: false, reason: `Risk per trade is capped at ${MAX_RISK_PCT}% here. Larger risks are how accounts get wiped out.` };
  }

  const targetRisk = (i.balance * i.riskPct) / 100;
  const rawUnits = targetRisk / (i.stopPips * i.pipValuePerUnit);
  const stepped = Math.floor(rawUnits / i.stepUnits + 1e-9) * i.stepUnits;

  if (stepped < i.minUnits) {
    const minRisk = i.minUnits * i.stopPips * i.pipValuePerUnit;
    return {
      ok: false,
      reason: `The smallest trade your broker allows (${i.minUnits} units) would risk ${minRisk.toFixed(2)} (${((minRisk / i.balance) * 100).toFixed(2)}% of your balance) at this stop. Tighten the stop or raise the risk %.`,
    };
  }

  const units = Math.min(stepped, i.maxUnits);
  const riskAmount = units * i.stopPips * i.pipValuePerUnit;
  return {
    ok: true,
    units,
    lots: units / 100_000,
    riskAmount,
    riskPctActual: (riskAmount / i.balance) * 100,
    targetRisk,
  };
}

/**
 * Converts the quote currency of a pair into the account currency using a pair the broker lists
 * (e.g. EUR account trading EURUSD: USD -> EUR via 1 / EURUSD).
 */
export async function quoteToAccountRate(
  quote: string,
  accountCurrency: string,
  symbols: Map<string, number>,
  lastPrice: (symbolId: number) => Promise<number | null>,
): Promise<{ rate: number; via: string } | null> {
  if (quote === accountCurrency) return { rate: 1, via: `${quote} is your account currency` };

  const direct = symbols.get(`${quote}${accountCurrency}`);
  if (direct !== undefined) {
    const p = await lastPrice(direct);
    return p !== null && p > 0 ? { rate: p, via: `${quote}${accountCurrency} at ${p}` } : null;
  }
  const inverse = symbols.get(`${accountCurrency}${quote}`);
  if (inverse !== undefined) {
    const p = await lastPrice(inverse);
    return p !== null && p > 0 ? { rate: 1 / p, via: `1 / ${accountCurrency}${quote} at ${p}` } : null;
  }
  return null;
}

