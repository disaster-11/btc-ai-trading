
'use client';

import { useState } from 'react';

export default function StrategyBacktestTestPage() {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<unknown>(null);
  const [error, setError] = useState('');

  async function runTest() {
    setLoading(true);
    setResult(null);
    setError('');

    const strategy = {
      specVersion: 1,
      name: 'EMA20 Trend Test',
      description: '첫 번째 AI 전략 엔진 테스트',
      instrument: 'BTC-USDT',
      timeframe: '1D',
      direction: 'LONG_ONLY',
      strategyType: 'TREND_FOLLOWING',
      hypothesis: '종가가 EMA20 위에 있을 때 상승 추세가 이어질 수 있다.',
      entry: {
        long: {
          logic: 'ALL',
          conditions: [
            {
              left: { type: 'FIELD', value: 'close' },
              operator: 'GT',
              right: { type: 'FIELD', value: 'ema_20' }
            }
          ]
        }
      },
      exit: {
        stopLossPct: 0.02,
        takeProfitPct: 0.04,
        exitOnOppositeSignal: true,
        maxHoldingBars: 72
      },
      risk: {
        positionSizePct: 10
      }
    };

    const config = {
      initialCapital: 10000,
      feeRatePct: 0.05,
      slippagePct: 0.02
    };

    try {
      const response = await fetch('/api/strategy-engine/backtest', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ strategy, config })
      });

      const data = await response.json();
      setResult(data);

      if (!response.ok) {
        setError(
          data.error ||
          data.message ||
          `서버 오류: ${response.status}`
        );
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : '요청 중 알 수 없는 오류가 발생했습니다.'
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <main style={{
      maxWidth: 900,
      margin: '40px auto',
      padding: 24,
      fontFamily: 'Arial, sans-serif'
    }}>
      <h1>AI Strategy Engine Test</h1>

      <p>
        BTC-USDT 일봉 데이터를 사용하여 새로운 전략 엔진의
        백테스트 API를 검증합니다.
      </p>

      <div style={{
        background: '#f3f4f6',
        color: '#111827',
        padding: 20,
        borderRadius: 10,
        marginTop: 24
      }}>
        <h3>테스트 전략</h3>
        <p>전략: EMA20 Trend Test</p>
        <p>종목: BTC-USDT</p>
        <p>시간봉: 1D</p>
        <p>방향: LONG ONLY</p>
        <p>진입: 종가가 EMA20 위에 있을 때</p>
        <p>손절: 2%</p>
        <p>익절: 4%</p>
        <p>포지션 크기: 자산의 10%</p>
        <p>초기 자본: 10,000 USDT</p>
      </div>

      <button
        onClick={runTest}
        disabled={loading}
        style={{
          marginTop: 24,
          padding: '14px 24px',
          background: loading ? '#888' : '#2563eb',
          color: '#fff',
          border: 'none',
          borderRadius: 8,
          fontSize: 16,
          cursor: loading ? 'wait' : 'pointer'
        }}
      >
        {loading ? '백테스트 실행 중...' : '백테스트 실행'}
      </button>

      {error && (
        <div style={{
          marginTop: 24,
          padding: 16,
          background: '#fee2e2',
          color: '#991b1b',
          borderRadius: 8
        }}>
          <strong>오류 발생</strong>
          <p>{error}</p>
        </div>
      )}

      {result !== null && (
        <section style={{ marginTop: 32 }}>
          <h2>백테스트 응답 결과</h2>
          <pre style={{
            background: '#111827',
            color: '#d1fae5',
            padding: 20,
            borderRadius: 10,
            overflowX: 'auto',
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            fontSize: 13
          }}>
            {JSON.stringify(result, null, 2)}
          </pre>
        </section>
      )}
    </main>
  );
}
