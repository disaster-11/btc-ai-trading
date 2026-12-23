'use client';

import { useCallback, useEffect, useState } from 'react';

type FlowData = {
  price: number;
  change24hPct: number | null;
  orderBook: {
    bidNotional: number;
    askNotional: number;
    bidSharePct: number | null;
    imbalancePct: number | null;
    bestBid: number | null;
    bestAsk: number | null;
    ageMs: number | null;
  };
  trades: {
    count: number;
    buyNotional: number;
    sellNotional: number;
    buySharePct: number | null;
    sellSharePct: number | null;
    netTakerNotional: number;
    ageMs: number | null;
  };
  updatedAt: string;
  note: string;
};

const money = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 0 });
const pct = (value: number | null) => value === null ? '데이터 없음' : `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return <section style={{ background: '#111827', border: '1px solid #263244', borderRadius: 14, padding: 20 }}>
    <h2 style={{ margin: '0 0 16px', fontSize: 17 }}>{title}</h2>
    {children}
  </section>;
}

function Metric({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return <div style={{ background: '#1e293b', borderRadius: 10, padding: 14, minWidth: 0 }}>
    <div style={{ color: '#94a3b8', fontSize: 12 }}>{label}</div>
    <div style={{ fontSize: 20, fontWeight: 700, marginTop: 7, overflowWrap: 'anywhere' }}>{value}</div>
    {detail && <div style={{ color: '#94a3b8', fontSize: 12, marginTop: 5 }}>{detail}</div>}
  </div>;
}

export default function MarketFlowPage() {
  const [data, setData] = useState<FlowData | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch('/api/market-flow', { cache: 'no-store' });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || '데이터 요청 실패');
      setData(body);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : '데이터를 불러오지 못했습니다.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 10000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const spread = data?.orderBook.bestBid && data?.orderBook.bestAsk
    ? data.orderBook.bestAsk - data.orderBook.bestBid : null;

  return <main style={{ maxWidth: 1180, margin: '0 auto', padding: '28px 20px 60px', color: '#f8fafc' }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
      <div>
        <div style={{ color: '#38bdf8', fontSize: 12, fontWeight: 700, letterSpacing: 1.5 }}>LIVE MARKET MONITOR</div>
        <h1 style={{ fontSize: 28, margin: '8px 0' }}>BTC 실시간 시장 흐름</h1>
        <p style={{ color: '#94a3b8', margin: 0 }}>OKX 현물 호가창과 최근 체결 흐름을 관찰합니다.</p>
      </div>
      <button onClick={refresh} disabled={loading} style={{ border: 0, borderRadius: 9, padding: '11px 16px', background: '#2563eb', color: 'white', fontWeight: 700, cursor: 'pointer' }}>
        {loading ? '불러오는 중...' : '지금 새로고침'}
      </button>
    </div>

    {error && <div role="alert" style={{ marginTop: 18, padding: 14, borderRadius: 10, background: '#451a1a', color: '#fecaca' }}>데이터 오류: {error}</div>}

    {data && <>
      <section style={{ marginTop: 22, padding: 20, background: '#0f172a', border: '1px solid #263244', borderRadius: 14 }}>
        <div style={{ color: '#94a3b8', fontSize: 13 }}>BTC-USDT 현물 최근 가격</div>
        <div style={{ display: 'flex', gap: 14, alignItems: 'baseline', flexWrap: 'wrap', marginTop: 6 }}>
          <strong style={{ fontSize: 32 }}>${money(data.price)}</strong>
          <span style={{ color: (data.change24hPct ?? 0) >= 0 ? '#4ade80' : '#f87171' }}>{pct(data.change24hPct)} (UTC+8 일간 기준)</span>
        </div>
        <div style={{ color: '#94a3b8', fontSize: 12, marginTop: 10 }}>갱신: {new Date(data.updatedAt).toLocaleTimeString('ko-KR')}</div>
      </section>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14, marginTop: 16 }}>
        <Panel title="호가창 잔량 (상위 20호가)">
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <Metric label="매수 대기 금액" value={`$${money(data.orderBook.bidNotional)}`} detail="Bid notional" />
            <Metric label="매도 대기 금액" value={`$${money(data.orderBook.askNotional)}`} detail="Ask notional" />
          </div>
          <div style={{ marginTop: 14, color: '#cbd5e1', fontSize: 14 }}>매수 잔량 비중: <b>{pct(data.orderBook.bidSharePct)}</b></div>
          <div style={{ height: 9, borderRadius: 8, background: '#7f1d1d', overflow: 'hidden', marginTop: 8 }}>
            <div style={{ width: `${Math.max(0, Math.min(100, data.orderBook.bidSharePct ?? 0))}%`, height: '100%', background: '#16a34a' }} />
          </div>
          <div style={{ color: '#94a3b8', fontSize: 12, marginTop: 10 }}>호가 불균형: {pct(data.orderBook.imbalancePct)} · 스프레드: {spread === null ? '-' : spread.toFixed(2)}</div>
          <div style={{ color: '#94a3b8', fontSize: 12, marginTop: 5 }}>호가 데이터 경과: {data.orderBook.ageMs === null ? '-' : `${(data.orderBook.ageMs / 1000).toFixed(1)}초`}</div>
        </Panel>

        <Panel title="최근 체결 흐름 (최대 100건)">
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <Metric label="공격적 매수 체결" value={`$${money(data.trades.buyNotional)}`} detail="Taker buy" />
            <Metric label="공격적 매도 체결" value={`$${money(data.trades.sellNotional)}`} detail="Taker sell" />
          </div>
          <div style={{ marginTop: 14, color: '#cbd5e1', fontSize: 14 }}>매수 체결 비중: <b>{pct(data.trades.buySharePct)}</b></div>
          <div style={{ height: 9, borderRadius: 8, background: '#7f1d1d', overflow: 'hidden', marginTop: 8 }}>
            <div style={{ width: `${Math.max(0, Math.min(100, data.trades.buySharePct ?? 0))}%`, height: '100%', background: '#16a34a' }} />
          </div>
          <div style={{ color: '#94a3b8', fontSize: 12, marginTop: 10 }}>순 체결 금액: <b style={{ color: data.trades.netTakerNotional >= 0 ? '#4ade80' : '#f87171' }}>{data.trades.netTakerNotional >= 0 ? '+' : '-'}${money(Math.abs(data.trades.netTakerNotional))}</b></div>
          <div style={{ color: '#94a3b8', fontSize: 12, marginTop: 5 }}>최근 체결 데이터 경과: {data.trades.ageMs === null ? '-' : `${(data.trades.ageMs / 1000).toFixed(1)}초`}</div>
        </Panel>
      </div>
      <p style={{ color: '#94a3b8', fontSize: 12, lineHeight: 1.6, marginTop: 16 }}>{data.note} 이 화면은 관찰용이며 매매 신호를 확정하지 않습니다.</p>
    </>}

    {!data && loading && <div style={{ marginTop: 24, color: '#94a3b8' }}>OKX 시장 데이터를 불러오고 있습니다...</div>}
  </main>;
}
