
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
  integrity?: {
    algorithm: 'HMAC-SHA256';
    issuedAt: string;
    expiresAt: string;
    signature: string;
  } | null;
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

type AnalysisResult = {
  verdict: 'LONG' | 'SHORT' | 'WAIT';
  confidence: number;
  risk: 'LOW' | 'MEDIUM' | 'HIGH';
  summary: string;
  bullishReasons: string[];
  bearishReasons: string[];
  timeframeAnalysis: {
    weekly: string;
    daily: string;
    fourHour: string;
    oneHour: string;
  };
  entryConditions: string[];
  stopLoss: string;
  takeProfit: string;
  invalidation: string;
  alternativeScenario: string;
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
  const [analyzing, setAnalyzing] = useState(false);
  const [analysisError, setAnalysisError] = useState('');
  const [analysisResult, setAnalysisResult] =
    useState<AnalysisResult | null>(null);
  const [selectedTf, setSelectedTf] =
    useState<(typeof periods)[number][1]>('4h');

  async function load() {
    try {
      setLoading(true);
      setError('');
      setAnalysisResult(null);
      setAnalysisError('');

      const r = await fetch('/api/market');

      if (!r.ok) {
        throw new Error('시장 데이터를 가져오지 못했습니다. 잠시 후 다시 시도해 주세요.');
      }

      const data = await r.json();
      setMarket(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : '알 수 없는 오류');
    } finally {
      setLoading(false);
    }
  }

  async function runAnalysis() {
    if (!market) {
      setAnalysisError('먼저 시장 데이터를 불러와 주세요.');
      return;
    }

    if (!market.integrity) {
      setAnalysisError('시장 데이터의 서명이 없습니다. 새로고침 후 다시 시도해 주세요.');
      return;
    }

    try {
      setAnalyzing(true);
      setAnalysisError('');
      setAnalysisResult(null);

      const response = await fetch('/api/analysis', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          market,
          integrity: market.integrity,
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(
          data.summary || 'AI 분석 요청에 실패했습니다.',
        );
      }

      setAnalysisResult(data as AnalysisResult);
    } catch (e) {
      setAnalysisError(
        e instanceof Error
          ? e.message
          : 'AI 분석 중 오류가 발생했습니다.',
      );
    } finally {
      setAnalyzing(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  const funding = market?.derivatives?.fundingRate;
  const oi = market?.derivatives?.openInterest;
  const ls = market?.derivatives?.longShortRatio;
  const tfAnalytics = market?.analytics?.[selectedTf];

  const verdictColor =
    analysisResult?.verdict === 'LONG'
      ? 'positive'
      : analysisResult?.verdict === 'SHORT'
      ? 'negative'
      : '';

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
            {market
              ? `${Number(market.change) >= 0 ? '+' : ''}${market.change}% (24시간)`
              : '가격 데이터 대기 중'}
          </div>
        </div>
        <button onClick={load} disabled={loading || analyzing}>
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
                  ${market.candles[key].close.toLocaleString('en-US', {
                    maximumFractionDigits: 2,
                  })}
                </div>
                <div className="stats">
                  <div>
                    <small>RSI (14)</small>
                    <b>{market.candles[key].rsi.toFixed(1)}</b>
                  </div>
                  <div>
                    <small>EMA 20</small>
                    <b>{market.candles[key].ema20.toLocaleString('en-US', {
                      maximumFractionDigits: 1,
                    })}</b>
                  </div>
                  <div>
                    <small>EMA 50</small>
                    <b>{market.candles[key].ema50.toLocaleString('en-US', {
                      maximumFractionDigits: 1,
                    })}</b>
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
          <p className="muted basisText">
            {funding?.basis ?? 'OKX 펀딩비 조회 대기 중'}
          </p>
        </article>

        <article className="panel">
          <div className="panelHead">
            <h3>미결제약정 (OI)</h3>
            <span>{oi?.status === 'ok' ? 'LIVE' : '미수신'}</span>
          </div>
          <div className="metric">
            {oi?.oiCcy !== null && oi?.oiCcy !== undefined
              ? `${oi.oiCcy.toLocaleString('en-US', {
                  maximumFractionDigits: 1,
                })} BTC`
              : '—'}
          </div>
          <p className="muted basisText">
            {oi?.basis ?? 'OKX 미결제약정 조회 대기 중'}
          </p>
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
          <p className="muted basisText">
            {ls?.basis ?? 'OKX 롱·숏 비율 조회 대기 중'}
          </p>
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
            <span>{selectedTf.toUpperCase()}</span>
          </div>
          <div className="metric">
            {tfAnalytics?.divergence.label ?? '—'}
          </div>
          <p className="detailText">
            {tfAnalytics?.divergence.detail ?? '데이터 대기 중'}
          </p>
          <p className="muted basisText">
            {tfAnalytics?.divergence.basis}
          </p>
        </article>

        <article className="panel">
          <div className="panelHead">
            <h3>거래량 변화 분석</h3>
            <span>RVOL 20</span>
          </div>
          <div className="metric">
            {tfAnalytics?.volume.label ?? '—'}{' '}
            {tfAnalytics?.volume.rvol20 !== null &&
            tfAnalytics?.volume.rvol20 !== undefined
              ? `(${tfAnalytics.volume.rvol20}x)`
              : ''}
          </div>
          <p className="detailText">
            직전봉 대비{' '}
            {tfAnalytics?.volume.changeVsPrevPct !== null &&
            tfAnalytics?.volume.changeVsPrevPct !== undefined
              ? `${tfAnalytics.volume.changeVsPrevPct >= 0 ? '+' : ''}${tfAnalytics.volume.changeVsPrevPct}%`
              : '—'}{' '}
            · 20봉 평균{' '}
            {tfAnalytics?.volume.sma20Volume?.toLocaleString('en-US', {
              maximumFractionDigits: 0,
            }) ?? '—'}
          </p>
          <p className="muted basisText">
            {tfAnalytics?.volume.basis}
          </p>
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
                      <b>${s.price.toLocaleString('en-US', {
                        maximumFractionDigits: 1,
                      })}</b>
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
                      <b>${r.price.toLocaleString('en-US', {
                        maximumFractionDigits: 1,
                      })}</b>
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
          <p className="muted basisText">
            {tfAnalytics?.supportResistance.basis}
          </p>
        </article>
      </section>

      <section className="decision">
        <div>
          <div className="eyebrow">AI MARKET OUTLOOK</div>
          <h2>오늘의 시장 분석</h2>
          <p className="muted">
            OKX 시장 데이터와 기술지표를 Gemini AI가 종합 분석합니다.
          </p>
        </div>
        <button
          className="primary"
          onClick={runAnalysis}
          disabled={loading || analyzing || !market}
        >
          {analyzing ? 'AI 분석 중...' : 'AI 분석 시작'}
        </button>
      </section>

      {analysisError && (
        <div className="notice">
          <b>분석 오류</b>
          <p>{analysisError}</p>
        </div>
      )}

      {analyzing && (
        <div className="notice">
          <b>AI가 시장을 분석하고 있습니다.</b>
          <p>
            주봉·일봉·4시간봉·1시간봉과 파생상품 데이터를 검토하고 있습니다.
            잠시 기다려 주세요.
          </p>
        </div>
      )}

      {analysisResult && (
        <section className="grid">
          <article className="panel fullSpan">
            <div className="panelHead">
              <h3>AI 종합 판단</h3>
              <span>GEMINI AI</span>
            </div>

            <div className={`metric ${verdictColor}`}>
              {analysisResult.verdict}
            </div>

            <p className="detailText">{analysisResult.summary}</p>

            <div className="stats">
              <div>
                <small>신뢰도</small>
                <b>{analysisResult.confidence}%</b>
              </div>
              <div>
                <small>위험도</small>
                <b>{analysisResult.risk}</b>
              </div>
              <div>
                <small>판단</small>
                <b>{analysisResult.verdict}</b>
              </div>
            </div>
          </article>

          <article className="panel">
            <div className="panelHead">
              <h3>상승 근거</h3>
            </div>
            {analysisResult.bullishReasons.length > 0 ? (
              <ul className="srList">
                {analysisResult.bullishReasons.map((item, idx) => (
                  <li key={idx}>
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">확인된 상승 근거 없음</p>
            )}
          </article>

          <article className="panel">
            <div className="panelHead">
              <h3>하락 근거</h3>
            </div>
            {analysisResult.bearishReasons.length > 0 ? (
              <ul className="srList">
                {analysisResult.bearishReasons.map((item, idx) => (
                  <li key={idx}>
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">확인된 하락 근거 없음</p>
            )}
          </article>

          <article className="panel fullSpan">
            <div className="panelHead">
              <h3>시간봉별 분석</h3>
            </div>
            <div className="srList">
              <li><b>주봉</b><span>{analysisResult.timeframeAnalysis.weekly}</span></li>
              <li><b>일봉</b><span>{analysisResult.timeframeAnalysis.daily}</span></li>
              <li><b>4시간봉</b><span>{analysisResult.timeframeAnalysis.fourHour}</span></li>
              <li><b>1시간봉</b><span>{analysisResult.timeframeAnalysis.oneHour}</span></li>
            </div>
          </article>

          <article className="panel fullSpan">
            <div className="panelHead">
              <h3>진입 전 확인 조건</h3>
            </div>
            {analysisResult.entryConditions.length > 0 ? (
              <ul className="srList">
                {analysisResult.entryConditions.map((item, idx) => (
                  <li key={idx}><span>{item}</span></li>
                ))}
              </ul>
            ) : (
              <p className="muted">제시된 진입 조건 없음</p>
            )}
          </article>

          <article className="panel">
            <div className="panelHead"><h3>손절 후보</h3></div>
            <div className="metric">{analysisResult.stopLoss}</div>
          </article>

          <article className="panel">
            <div className="panelHead"><h3>익절 후보</h3></div>
            <div className="metric">{analysisResult.takeProfit}</div>
          </article>

          <article className="panel">
            <div className="panelHead"><h3>분석 무효화 조건</h3></div>
            <p className="detailText">{analysisResult.invalidation}</p>
          </article>

          <article className="panel">
            <div className="panelHead"><h3>반대 시나리오</h3></div>
            <p className="detailText">{analysisResult.alternativeScenario}</p>
          </article>

          <article className="panel fullSpan">
            <p className="muted">
              이 분석은 공개 시장 데이터를 바탕으로 한 참고 정보입니다.
              AI의 판단은 틀릴 수 있으며 실제 주문을 실행하지 않습니다.
              투자 결정과 위험 관리는 사용자가 직접 해야 합니다.
            </p>
          </article>
        </section>
      )}

      <footer>
        BTC AI TRADING · 데이터는 OKX 공개 API 기반 · 투자 판단의 최종 책임은 사용자에게 있습니다.
      </footer>
    </main>
  );
}
