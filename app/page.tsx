import AuthGate from '@/components/AuthGate';
import TradingDashboard from '@/components/TradingDashboard';

export default function Home() {
  return (
    <AuthGate>
      <TradingDashboard />
    </AuthGate>
  );
}
