'use client';

import { useCallback, useEffect, useState } from 'react';

type AnyRecord = Record<string, any>;
type Signal = {
  verdict: 'LONG' | 'SHORT' | 'WAIT';
  score: number;
  confidence: number;
  reasons: string[];
  warnings: string[];
  components: { label: string; score: number; detail: string }[];
  updatedAt: string;
  price: number;
};

const n = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};
const money = (v: number) => '$' + v.toLocaleString('en-US', { maximumFractionDigits: 0 });

function buildSignal(market: AnyRecord, flow: AnyRecord): Signal {
  const components: Signal['components'] = [];
  const reasons: string[] = [];
  const warnings: string[] = [];
  let total = 0;
  let weight = 0;

  const candles = market.candles ?? {};
  const timeframeRows: Array<[string, string, number]> = [
    ['주봉', '1w', 2], ['일봉', '1d', 2], ['4시간봉', '4h', 1.5], ['1시간봉', '1h', 1],
  ];
  let bullishFrames = 0;
  let bearishFrames = 0;
  for (const [label, key, w] of timeframeRows) {
    const c = candles[key];
    if (!c) { warnings.push(label + ' 지표 데이터 없음'); continue; }
    const close = n(c.close), e20 = n(c.ema20), e50 = n(c.ema50), rsi = n(c.rsi);
    if (close === null || e20 === null || e50 === null || rsi === null) continue;
    let s = 0;
    if (close > e20) s += 1;
    else if (close < e20) s -= 1;
    if (e20 > e50) s += 1;
    else if (e20 < e50) s -= 1;
    if (rsi >= 55) s += 0.5;
    else if (rsi <= 45) s -= 0.5;
    if (s > 0) bullishFrames++;
    if (s < 0) bearishFrames++;
    const normalized = Math.max(-1, Math.min(1, s / 2.5));
    total += normalized * w;
    weight += w;
    components.push({ label, score: Math.round(normalized * 100), detail: `종가 ${money(close)} · EMA20 ${money(e20)} · EMA50 ${money(e50)} · RSI ${rsi.toFixed(1)}` });
  }

  const analytics = market.analytics ?? {};
  for (const [key, label] of [['1d', '일봉 거래량/다이버전스'], ['4h', '4시간봉 거래량/다이버전스']]) {
    const a = analytics[key];
    if (!a) continue;
    const volume = a.volume;
    let s = 0;
    if (volume?.direction === 'surge_bullish') s += 0.5;
    if (volume?.direction === 'surge_bearish') s -= 0.5;
    const div = a.divergence?.type;
    if (div === 'regular_bullish' || div === 'hidden_bullish') s += 0.5;
    if (div === 'regular_bearish' || div === 'hidden_bearish') s -= 0.5;
    if (s !== 0) {
      total += s * 0.7;
      weight += 0.7;
      components.push({ label, score: Math.round(s * 100), detail: [volume?.label, a.divergence?.label].filter(Boolean).join(' · ') });
    }
  }

  const book = flow.orderBook ?? {};
  const imbalance = n(book.imbalancePct);
  if (imbalance !== null) {
    const s = Math.max(-1, Math.min(1, imbalance / 25));
    total += s * 1;
    weight += 1;
    components.push({ label: '호가 잔량', score: Math.round(s * 100), detail: `매수/매도 불균형 ${imbalance.toFixed(2)}%` });
    if (Math.abs(imbalance) >= 25) reasons.push(imbalance > 0 ? '상위 20호가 매수 대기 금액 우세' : '상위 20호가 매도 대기 금액 우세');
  } else warnings.push('호가 잔량 데이터 없음');

  const trades = flow.trades ?? {};
  const buyShare = n(trades.buySharePct);
  if (buyShare !== null) {
    const s = Math.max(-1, Math.min(1, (buyShare - 50) / 20));
    total += s * 1.5;
    weight += 1.5;
    components.push({ label: '실제 체결 흐름', score: Math.round(s * 100), detail: `공격적 매수 체결 비중 ${buyShare.toFixed(2)}% · 순 체결 ${money(n(trades.netTakerNotional) ?? 0)}` });
    if (buyShare >= 60) reasons.push('실제 체결에서 공격적 매수 우세');
    if (buyShare <= 40) reasons.push('실제 체결에서 공격적 매도 우세');
  } else warnings.push('체결 데이터 없음');

  const derivatives = market.derivatives ?? {};
  const funding = n(derivatives.fundingRate?.rate);
  if (funding !== null) {
    let s = 0;
    if (funding > 0.0005) s = -0.35;
    else if (funding < -0.0005) s = 0.35;
    total += s * 0.5;
    weight += 0.5;
    components.push({ label: '펀딩비(역방향 참고)', score: Math.round(s * 100), detail: (funding * 100).toFixed(4) + '%' });
  } else warnings.push('펀딩비 데이터 없음');

  const ls = n(derivatives.longShortRatio?.ratio);
  if (ls !== null) {
    let s = 0;
    if (ls > 1.5) s = -0.25;
    else if (ls < 0.67) s = 0.25;
    total += s * 0.4;
    weight += 0.4;
    components.push({ label: '롱숏 계정 비율(역방향 참고)', score: Math.round(s * 100), detail: '롱/숏 비율 ' + ls.toFixed(3) });
  } else warnings.push('롱숏 비율 데이터 없음');

  const score = weight ? Math.round((total / weight) * 100) : 0;
  let verdict: Signal['verdict'] = 'WAIT';
  if (score >= 25 && bullishFrames >= bearishFrames) verdict = 'LONG';
  if (score <= -25 && bearishFrames >= bullishFrames) verdict = 'SHORT';
  if (verdict === 'WAIT') reasons.push('방향성 점수가 기준에 미달하거나 시간봉 방향이 충돌');
  else reasons.push(`여러 지표를 가중 합산한 방향성 점수 ${score}`);

  if (buyShare !== null && imbalance !== null && Math.sign(buyShare - 50) !== Math.sign(imbalance) && Math.abs(buyShare - 50) > 8 && Math.abs(imbalance) > 15) {
    warnings.push('호가 대기 물량과 실제 체결 방향이 서로 다릅니다. 신호 신뢰도를 낮춰 해석하세요.');
  }
  const price = n(market.price) ?? n(flow.price) ?? 0;
  return {
    verdict, score, confidence: Math.min(85, Math.round(Math.abs(score) * 0.75 + (components.length >= 6 ? 15 : 0))),
    reasons, warnings, components, updatedAt: new Date().toISOString(), price,
  };
}

export default function SignalPage() {
  const [signal, setSignal] = useState<Signal | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [m, f] = await Promise.all([
        fetch('/api/market', { cache: 'no-store' }),
        fetch('/api/market-flow', { cache: 'no-store' }),
      ]);
      const [market, flow] = await Promise.all([m.json(), f.json()]);
      if (!m.ok) throw new Error(market.error || '기술 지표 수집 실패');
      if (!f.ok) throw new Error(flow.error || '호가/체결 수집 실패');
      setSignal(buildSignal(market, flow));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : '분석 데이터 수집 실패');
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  const verdictLabel = signal?.verdict === 'LONG' ? '상승 우세' : signal?.verdict === 'SHORT' ? '하락 우세' : '관망';
  const verdictColor = signal?.verdict === 'LONG' ? '#22c55e' : signal?.verdict === 'SHORT' ? '#ef4444' : '#fbbf24';

  return <main style={{ maxWidth: 1120, margin: '0 auto', padding: '28px 20px 60px', color: '#f8fafc' }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
      <div><div style={{ color: '#38bdf8', fontSize: 12, letterSpacing: 1.5 }}>RULE-BASED MARKET ENGINE</div><h1 style={{ margin: '8px 0' }}>BTC 종합 시장 판단</h1><p style={{ color: '#94a3b8', margin: 0 }}>OKX 실시간 데이터와 기술 지표를 규칙 기반으로 합산합니다.</p></div>
      <button onClick={refresh} disabled={loading} style={{ background: '#2563eb', color: 'white', border: 0, borderRadius: 9, padding: '11px 16px', fontWeight: 700 }}>{loading ? '분석 중...' : '시장 다시 분석'}</button>
    </div>
    {error && <p role="alert" style={{ padding: 14, background: '#451a1a', borderRadius: 10 }}>{error}</p>}
    {signal && <>
      <section style={{ marginTop: 22, padding: 24, border: '1px solid #334155', borderRadius: 16, background: '#0f172a' }}>
        <div style={{ color: '#94a3b8', fontSize: 13 }}>현재 판단 · BTC-USDT 현물 참고 가격 {money(signal.price)}</div>
        <div style={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: 16, marginTop: 8 }}>
          <strong style={{ fontSize: 38, color: verdictColor }}>{verdictLabel}</strong>
          <span style={{ color: '#cbd5e1' }}>방향성 점수 {signal.score > 0 ? '+' : ''}{signal.score}/100</span>
          <span style={{ color: '#94a3b8' }}>참고 신뢰도 {signal.confidence}/100</span>
        </div>
        <p style={{ color: '#cbd5e1', lineHeight: 1.7 }}>이 점수는 승률이나 수익 확률이 아닌, 현재 지표의 방향성 일치도를 수치화한 참고값입니다. LONG/SHORT는 자동 주문 신호가 아닙니다.</p>
      </section>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(240px,1fr))', gap: 14, marginTop: 16 }}>
        <section style={{ padding: 18, borderRadius: 14, background: '#111827', border: '1px solid #263244' }}><h2 style={{ fontSize: 17 }}>판단 근거</h2>{signal.reasons.map((x,i)=><p key={i} style={{ color: '#cbd5e1', lineHeight: 1.6 }}>• {x}</p>)}</section>
        <section style={{ padding: 18, borderRadius: 14, background: '#111827', border: '1px solid #263244' }}><h2 style={{ fontSize: 17 }}>주의 사항</h2>{signal.warnings.length ? signal.warnings.map((x,i)=><p key={i} style={{ color: '#fbbf24', lineHeight: 1.6 }}>• {x}</p>) : <p style={{ color: '#94a3b8' }}>현재 특별한 데이터 충돌 경고 없음</p>}</section>
      </div>
      <section style={{ marginTop: 16, padding: 18, borderRadius: 14, background: '#111827', border: '1px solid #263244' }}><h2 style={{ fontSize: 17 }}>세부 지표 기여도</h2><div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(250px,1fr))', gap: 12 }}>{signal.components.map((c,i)=><div key={i} style={{ padding: 13, background: '#1e293b', borderRadius: 10 }}><div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}><b>{c.label}</b><b style={{ color: c.score >= 0 ? '#4ade80' : '#f87171' }}>{c.score > 0 ? '+' : ''}{c.score}</b></div><p style={{ margin: '8px 0 0', color: '#94a3b8', fontSize: 13 }}>{c.detail}</p></div>)}</div></section>
      <p style={{ color: '#64748b', fontSize: 12, marginTop: 14 }}>데이터: OKX 공개 API · 분석 갱신: {new Date(signal.updatedAt).toLocaleTimeString('ko-KR')} · 데이터가 없거나 시간봉이 충돌하면 관망을 우선합니다.</p>
    </>}
    {!signal && !error && <p style={{ color: '#94a3b8', marginTop: 24 }}>시장 데이터를 수집하고 있습니다...</p>}
  </main>;
}
