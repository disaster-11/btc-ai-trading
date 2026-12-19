'use client';

import { useEffect, useState } from 'react';

type CandleMetric = {
  close: number;
  rsi: number;
  ema20: number;
  ema50: number;
};

type DivergenceSignal = {
  type: 'regular_bullish' | 'regular_bearish' | 'hidden_bullish' | 'hidden_bearish' | 'none';
  label: string;
  detail: string;
  basis: string;
};

type SrLevel = {
  price: number;
  touches: number;
  distancePct: number;
  basis: string;
};

type VolumeAnalysis = {
  latestVolume: number;
  prevVolume: number;
  changeVsPrevPct: number | null;
  sma20Volume: number;
  rvol20: number | null;
  direction: 'surge_bullish' | 'surge_bearish' | 'contraction' | 'normal';
  label: string;
  basis: string;
};

type Market = {
  price: string;
  change: string;
  candles: Record<string, CandleMetric>;
  derivatives?: {
    fundingRate?: {
      rate: number | null;
      ratePct: string | null;
      nextFundingTime: string | null;
      basis: string;
      status: 'ok' | 'unavailable';
    };
    openInterest?: {
      oiCcy: number | null;
      oi: number | null;
      unit: string;
      basis: string;
      status: 'ok' | 'unavailable';
    };
    longShortRatio?: {
      ratio: number | null;
      longPct: number | null;
      shortPct: number | null;
      timestamp: string | null;
      basis: string;
      status: 'ok' | 'unavailable';
    };
  };
  analytics?: Record<
    string,
    {
      divergence: DivergenceSignal;
      supportResistance: {
        supports: SrLevel[];
        resistances: SrLevel[];
        basis: string;
      };
      volume: VolumeAnalysis;
    }
  >;
  updatedAt?: string;
};

const periods = [
  ['주봉', '1w'],
  ['일봉', '1d'],
  ['4시간봉', '4h'],
  ['1시간봉', '1h'],
] as const;

export default function Home() {
  const [market, setMarket] = useState<Market | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [analysis, setAnalysis] = useState(false);
  const [selectedTf, setSelectedTf] = useState<(typeof periods)[number][1]>('4h');

  async function load() {
    try {
      setLoading(true);
      setError('');
      const r = await fetch('/api/market');
      if (!r.ok) throw new Error('시장 데이터를 가져오지 못했습니다. 잠시 후 다시 시도해 주세요.');
      setMarket(await r.json());
    } catch (e) {
      setError(e instanceof Error ? e.message : '알 수 없는 오류');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  const funding = market?.derivatives?.fundingRate;
  const oi = market?.derivatives?.openInterest;
  const ls = market?.derivatives?.longShortRatio;
  const tfAnalytics = market?.analytics?.[selectedTf];

  return (
    <main className="shell">
      <header>
        <div>
          <div className="eyebrow">MARKET INTELLIGENCE</div>
          <h1>
            BTC <span>AI TRADING</span>
          </h1>
          <p className="muted">비트코인 시장 분석 대시보드</p>
        </div>
        <div className="live">
          <i /> MARKET DATA
        </div>
      </header>

      <section className="hero">
        <div>
          <div className="muted">BITCOIN / USDT</div>
          <div className="price">
            {loading
              ? '불러오는 중…'
              : market
              ? `$${Number(market.price).toLocaleString('en-US', { maximumFractionDigits: 2 })}`
              : '—'}
          </div>
          <div className={market && Number(market.change) >= 0 ? 'positive' : 'negative'}>
            {market ? `${Number(market.change) >= 0 ? '+' : ''}${market.change}% (24시간)` : '가격 데이터 대기 중'}
          </div>
        </div>
        <button onClick={load} disabled={loading}>
          {loading ? '불러오는 중' : '새로고침'}
        </button>
      </section>

      {error && <div className="error">{error}</div>}

      <div className="sectionTitle">
        <h2>멀티 타임프레임 분석</h2>
        <span className="muted">마지막 마감 캔들 기준</span>
      </div>
      <section className="grid">
        {periods.map(([label, key]) => (
          <article className="panel" key={key}>
            <div className="panelHead">
              <h3>{label}</h3>
              <span>BTC/USDT</span>
            </div>
            {market?.candles[key] ? (
              <>
                <div className="metric">
                  ${market.candles[key].close.toLocaleString('en-US', { maximumFractionDigits: 2 })}
                </div>
                <div className="stats">
                  <div>
                    <small>RSI (14)</small>
                    <b>{market.candles[key].rsi.toFixed(1)}</b>
                  </div>
                  <div>
                    <small>EMA 20</small>
                    <b>{market.candles[key].ema20.toLocaleString('en-US', { maximumFractionDigits: 1 })}</b>
                  </div>
                  <div>
                    <small>EMA 50</small>
                    <b>{market.candles[key].ema50.toLocaleString('en-US', { maximumFractionDigits: 1 })}</b>
                  </div>
                </div>
              </>
            ) : (
              <p className="muted">데이터를 불러오는 중입니다.</p>
            )}
          </article>
        ))}
      </section>

      <div className="sectionTitle">
        <h2>파생상품 지표 (BTC-USDT-SWAP)</h2>
        <span className="muted">OKX 공개 API · 키 불필요</span>
      </div>
      <section className="grid">
        <article className="panel">
          <div className="panelHead">
            <h3>펀딩비</h3>
            <span>{funding?.status === 'ok' ? 'LIVE' : '미수신'}</span>
          </div>
          <div className="metric">
            {funding?.ratePct !== null && funding?.ratePct !== undefined
              ? `${Number(funding.ratePct) >= 0 ? '+' : ''}${funding.ratePct}%`
              : '—'}
          </div>
          <p className="muted basisText">{funding?.basis ?? 'OKX 펀딩비 조회 대기 중'}</p>
        </article>

        <article className="panel">
          <div className="panelHead">
            <h3>미결제약정 (OI)</h3>
            <span>{oi?.status === 'ok' ? 'LIVE' : '미수신'}</span>
          </div>
          <div className="metric">
            {oi?.oiCcy !== null && oi?.oiCcy !== undefined
              ? `${oi.oiCcy.toLocaleString('en-US', { maximumFractionDigits: 1 })} BTC`
              : '—'}
          </div>
          <p className="muted basisText">{oi?.basis ?? 'OKX 미결제약정 조회 대기 중'}</p>
        </article>

        <article className="panel fullSpan">
          <div className="panelHead">
            <h3>롱·숏 비율 (계정 기준)</h3>
            <span>{ls?.status === 'ok' ? '1H' : '미수신'}</span>
          </div>
          <div className="metric">
            {ls?.ratio !== null && ls?.ratio !== undefined
              ? `${ls.ratio.toFixed(2)} (롱 ${ls.longPct ?? '—'}% / 숏 ${ls.shortPct ?? '—'}%)`
              : '—'}
          </div>
          <p className="muted basisText">{ls?.basis ?? 'OKX 롱·숏 비율 조회 대기 중'}</p>
        </article>
      </section>

      <div className="sectionTitle">
        <h2>다이버전스 · 지지/저항 · 거래량 분석</h2>
        <div className="tfTabs">
          {periods.map(([label, key]) => (
            <button
              key={key}
              type="button"
              className={selectedTf === key ? 'tab activeTab' : 'tab'}
              onClick={() => setSelectedTf(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <section className="grid">
        <article className="panel">
          <div className="panelHead">
            <h3>RSI 다이버전스</h3>
            <span>{periods.find(([k]) => k)?.[0] && selectedTf.toUpperCase()}</span>
          </div>
          <div className="metric">{tfAnalytics?.divergence.label ?? '—'}</div>
          <p className="detailText">{tfAnalytics?.divergence.detail ?? '데이터 대기 중'}</p>
          <p className="muted basisText">{tfAnalytics?.divergence.basis}</p>
        </article>

        <article className="panel">
          <div className="panelHead">
            <h3>거래량 변화 분석</h3>
            <span>RVOL 20</span>
          </div>
          <div className="metric">
            {tfAnalytics?.volume.label ?? '—'}{' '}
            {tfAnalytics?.volume.rvol20 !== null && tfAnalytics?.volume.rvol20 !== undefined
              ? `(${tfAnalytics.volume.rvol20}x)`
              : ''}
          </div>
          <p className="detailText">
            직전봉 대비{' '}
            {tfAnalytics?.volume.changeVsPrevPct !== null && tfAnalytics?.volume.changeVsPrevPct !== undefined
              ? `${tfAnalytics.volume.changeVsPrevPct >= 0 ? '+' : ''}${tfAnalytics.volume.changeVsPrevPct}%`
              : '—'}{' '}
            · 20봉 평균 {tfAnalytics?.volume.sma20Volume?.toLocaleString('en-US', { maximumFractionDigits: 0 }) ?? '—'}
          </p>
          <p className="muted basisText">{tfAnalytics?.volume.basis}</p>
        </article>

        <article className="panel fullSpan">
          <div className="panelHead">
            <h3>지지선 및 저항선</h3>
            <span>피벗 클러스터</span>
          </div>
          <div className="srGrid">
            <div>
              <small className="positive">주요 지지선</small>
              {tfAnalytics?.supportResistance.supports.length ? (
                <ul className="srList">
                  {tfAnalytics.supportResistance.supports.map((s, idx) => (
                    <li key={idx}>
                      <b>${s.price.toLocaleString('en-US', { maximumFractionDigits: 1 })}</b>
                      <span>
                        {s.distancePct}% · 터치 {s.touches}회
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">근접 지지선 없음</p>
              )}
            </div>
            <div>
              <small className="negative">주요 저항선</small>
              {tfAnalytics?.supportResistance.resistances.length ? (
                <ul className="srList">
                  {tfAnalytics.supportResistance.resistances.map((r, idx) => (
                    <li key={idx}>
                      <b>${r.price.toLocaleString('en-US', { maximumFractionDigits: 1 })}</b>
                      <span>
                        +{Math.abs(r.distancePct)}% · 터치 {r.touches}회
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">근접 저항선 없음</p>
              )}
            </div>
          </div>
          <p className="muted basisText">{tfAnalytics?.supportResistance.basis}</p>
        </article>
      </section>

      <section className="decision">
        <div>
          <div className="eyebrow">AI MARKET OUTLOOK</div>
          <h2>오늘의 시장 분석</h2>
          <p className="muted">
            현재 버전은 OKX 공개 시장 데이터와 기술지표를 표시합니다. AI 매매 판단은 아직 연결되지 않았습니다.
          </p>
        </div>
        <button className="primary" onClick={() => setAnalysis(true)}>
          분석 안내 보기
        </button>
      </section>

      {analysis && (
        <div className="notice">
          <b>분석 기능 준비 중</b>
          <p>다음 단계에서 AI 분석 API를 연결할 예정입니다. 현재 화면의 지표만으로 매매를 결정하지 마세요.</p>
          <button className="textButton" onClick={() => setAnalysis(false)}>
            닫기
          </button>
        </div>
      )}

      <footer>
        BTC AI TRADING · 데이터는 OKX 공개 API 기반 · 투자 판단의 최종 책임은 사용자에게 있습니다.
      </footer>
    </main>
  );
}
