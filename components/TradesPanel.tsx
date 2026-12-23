'use client';

import type { Trade } from '@/types/trading';
import { Card, Empty, SidePill, StatusPill, Th, fmtDateTime, fmtMoney, fmtPrice, fmtSigned, pnlTone } from './ui';

export default function TradesPanel({ trades }: { trades: Trade[] }) {
  return (
    <Card title="Bot trades" subtitle="Orders placed by the bot. Updates live as they happen.">
      {trades.length === 0 ? (
        <Empty
          title="The bot hasn't traded yet"
          hint="Switch a strategy on. The bot checks every 5 minutes and idles on weekends."
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-slate-800">
              <tr>
                <Th>Time</Th><Th>Symbol</Th><Th>Side</Th><Th right>Units</Th>
                <Th right>Entry</Th><Th right>Exit</Th><Th right>P&amp;L</Th><Th>Status</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {trades.map((t) => (
                <tr key={t.id} title={t.error_message ?? undefined} className="hover:bg-slate-800/30">
                  <td className="px-5 py-3 whitespace-nowrap text-slate-400">{fmtDateTime(t.opened_at ?? t.created_at)}</td>
                  <td className="px-5 py-3 font-medium">{t.symbol}</td>
                  <td className="px-5 py-3"><SidePill side={t.side} /></td>
                  <td className="px-5 py-3 text-right tabular-nums">{fmtMoney(t.volume_units, 0)}</td>
                  <td className="px-5 py-3 text-right tabular-nums text-slate-400">{fmtPrice(t.entry_price)}</td>
                  <td className="px-5 py-3 text-right tabular-nums text-slate-400">{fmtPrice(t.exit_price)}</td>
                  <td className={`px-5 py-3 text-right font-medium tabular-nums ${pnlTone(t.pnl)}`}>{fmtSigned(t.pnl)}</td>
                  <td className="px-5 py-3"><StatusPill status={t.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
