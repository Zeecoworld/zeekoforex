export interface MarketStatus {
  open: boolean;
  reason?: string;
  reopensAt?: Date;
}

export interface MarketHoursConfig {
  /** Friday hour (New York local time, 0-23) at which the FX week closes. Default 17. */
  fridayCloseHourNy?: number;
  /** Sunday hour (New York local time, 0-23) at which the FX week opens. Default 17. */
  sundayOpenHourNy?: number;
}

const NY_TIME_ZONE = 'America/New_York';
const HOUR_MS = 3_600_000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const nyFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: NY_TIME_ZONE,
  weekday: 'short',
  hour: 'numeric',
  hourCycle: 'h23',
});

function nyParts(d: Date): { day: number; hour: number } {
  const parts = nyFormat.formatToParts(d);
  const weekday = parts.find((p) => p.type === 'weekday')?.value ?? '';
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  return { day: WEEKDAYS.indexOf(weekday), hour };
}

function isClosed(d: Date, closeHour: number, openHour: number): boolean {
  const { day, hour } = nyParts(d);
  return day === 6 || (day === 5 && hour >= closeHour) || (day === 0 && hour < openHour);
}

/**
 * Weekend guard. The FX week runs from Sunday 17:00 to Friday 17:00 New York time, which is
 * 21:00 UTC during US daylight saving and 22:00 UTC otherwise. Using New York local time means the
 * guard follows the clock change automatically, with nothing to edit twice a year.
 */
export function getMarketStatus(now: Date = new Date(), cfg: MarketHoursConfig = {}): MarketStatus {
  const closeHour = cfg.fridayCloseHourNy ?? 17;
  const openHour = cfg.sundayOpenHourNy ?? 17;

  if (!isClosed(now, closeHour, openHour)) return { open: true };

  // Walk forward hour by hour (from the next top of the hour) to find the reopening time.
  let t = Math.ceil(now.getTime() / HOUR_MS) * HOUR_MS;
  for (let i = 0; i < 120 && isClosed(new Date(t), closeHour, openHour); i++) t += HOUR_MS;

  return {
    open: false,
    reason: `Weekend closure (Fri ${closeHour}:00 to Sun ${openHour}:00 New York time)`,
    reopensAt: new Date(t),
  };
}
