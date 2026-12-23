'use client';

import { useState } from 'react';
import Journal from './Journal';
import SizeCalculator, { type SizePrefill } from './SizeCalculator';

export default function TradeDesk() {
  const [prefill, setPrefill] = useState<SizePrefill | null>(null);
  return (
    <div className="space-y-6">
      <SizeCalculator onUse={(p) => setPrefill({ ...p })} />
      <Journal prefill={prefill} />
    </div>
  );
}
