/** One candle. `time` is the bar OPEN time in epoch ms. Prices are bid prices. */
export interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}
