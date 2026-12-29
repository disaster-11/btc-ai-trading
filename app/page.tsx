
'use client';

import { useState } from 'react';

type AnyObject = Record<string, any>;

function formatNumber(value: any, digits = 2) {
  const number = Number(value);
  return Number.isFinite(number)
    ? number.toLocaleString('en-US', {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits
      })
    : '-';
}

function Metric({
  label,
  value,
  suffix = '',
  negative = false
}: {
  label: string;
  value: string;
  suffix?: string;
  negative?: boolean;
}) {
  return (
    <div style={{
      background: '#1e293b',
      padding: 18,
      borderRadius: 12
    }}>
      <div style={{ color: '#94a3b8', fontSize: 13 }}>
        {label}
      </div>
      <div style={{
        color: negative ? '#f87171' : '#f8fafc',
        fontSize: 25,
        fontWeight: 700,
        marginTop: 8
      }}>
        {value}{suffix}
      </div>
    </div>
  );
}

export default function StrategyBacktestTestPage() {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<AnyObject | null>(null);
  const [error, setError] = useState('');
  const [saveMessage, setSaveMessage] = useState('');

  async function runTest() {
    setLoading(true);
    setSaving(false);
    setResult(null);
    setError('');
    setSaveMessage('');

    const strategy = {
      specVersion: 1,
      name: 'EMA20 Trend Test',
      description: '첫 번째 AI 전략 엔진 테스트',
      instrument: 'BTC-USDT',
      timeframe: '1D',
      direction: 'LONG_ONLY',
      strategyType: 'TREND_FOLLOWING',
      hypothesis: '종가가 EMA20 위에 있을 때 상승 추세가 이어질 수 있다.',
      targetRegime: {
        trend: 'UPTREND',
        volatility: 'NORMAL'
      },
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

      if (!response.ok || data.success !== true) {
        setError(
          data.error ||
          data.message ||
          '백테스트 실행에 실패했습니다.'
        );
        return;
      }

      setSaving(true);
      setSaveMessage('백테스트 결과를 데이터베이스에 저장하고 있습니다.');

      const saveResponse = await fetch('/api/strategy-engine/history', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          strategy,
          result: data.result
        })
      });

      const saveData = await saveResponse.json();

      if (!saveResponse.ok || saveData.success !== true) {
        setSaveMessage(
          '백테스트는 완료됐지만 기록 저장에 실패했습니다: ' +
          (saveData.message || saveData.error || '알 수 없는 오류')
        );
      } else {
        setSaveMessage(
          `저장 완료! 기록 번호: ${saveData.saved?.id ?? '-'}`
        );
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : '요청 중 오류가 발생했습니다.'
      );
    } finally {
      setLoading(false);
      setSaving(false);
    }
  }

  const stats = result?.result ?? {};
  const isSuccessful = result?.success === true;

  return (
    <main style={{
      maxWidth: 1000,
      margin: '40px auto',
      padding: 24,
      background: '#0f172a',
      color: '#f8fafc',
      minHeight: '100vh',
      fontFamily: 'Arial, sans-serif'
    }}>
      <h1 style={{ fontSize: 28 }}>
        AI Strategy Engine
      </h1>

      <p style={{ color: '#94a3b8' }}>
        BTC-USDT 실제 시장 데이터 백테스트
      </p>

      <section style={{
        background: '#1e293b',
        padding: 20,
        borderRadius: 12,
        marginTop: 24
      }}>
        <h3>테스트 전략</h3>
        <p>전략명: EMA20 Trend Test</p>
        <p>종목: BTC-USDT</p>
        <p>시간봉: 1D</p>
        <p>방향: LONG ONLY</p>
        <p>진입: 종가가 EMA20 위에 있을 때</p>
        <p>손절 2% / 익절 4%</p>
        <p>포지션 크기: 10%</p>
      </section>

      <button
        onClick={runTest}
        disabled={loading || saving}
        style={{
          marginTop: 24,
          padding: '15px 26px',
          background: loading ? '#64748b' : '#2563eb',
          color: 'white',
          border: 'none',
          borderRadius: 8,
          fontSize: 16,
          fontWeight: 700,
          cursor: loading ? 'wait' : 'pointer'
        }}
      >
        {loading
          ? '백테스트 실행 중...'
          : saving
            ? '결과 저장 중...'
            : '백테스트 실행'}
      </button>

      {error && (
        <div style={{
          marginTop: 20,
          padding: 16,
          background: '#7f1d1d',
          borderRadius: 8
        }}>
          {error}
        </div>
      )}

      {saveMessage && (
        <div style={{
          marginTop: 20,
          padding: 16,
          background: saveMessage.startsWith('저장 완료')
            ? '#14532d'
            : '#78350f',
          borderRadius: 8
        }}>
          {saveMessage}
        </div>
      )}

      {result && (
        <section style={{ marginTop: 36 }}>
          <h2>백테스트 결과 요약</h2>

          {isSuccessful ? (
            <>
              <div style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                gap: 14,
                marginTop: 20
              }}>
                <Metric
                  label="총수익률"
                  value={formatNumber(stats.totalReturnPct)}
                  suffix="%"
                  negative={Number(stats.totalReturnPct) < 0}
                />
                <Metric
                  label="최대 낙폭 (MDD)"
                  value={formatNumber(stats.maxDrawdownPct)}
                  suffix="%"
                  negative={Number(stats.maxDrawdownPct) > 0}
                />
                <Metric
                  label="승률"
                  value={formatNumber(stats.winRate)}
                  suffix="%"
                />
                <Metric
                  label="손익비 (PF)"
                  value={formatNumber(stats.profitFactor)}
                  negative={Number(stats.profitFactor) < 1}
                />
                <Metric
                  label="총 거래 횟수"
                  value={formatNumber(stats.totalTrades, 0)}
                />
                <Metric
                  label="최종 자산"
                  value={formatNumber(stats.finalCapital)}
                  suffix=" USDT"
                />
              </div>

              <div style={{
                background: '#1e293b',
                borderRadius: 12,
                padding: 20,
                marginTop: 20
              }}>
                <h3>거래 및 비용 정보</h3>
                <p>수익 거래: {formatNumber(stats.winningTrades, 0)}회</p>
                <p>손실 거래: {formatNumber(stats.losingTrades, 0)}회</p>
                <p>총 수수료: {formatNumber(stats.totalFees)} USDT</p>
                <p>총 슬리피지 비용: {formatNumber(stats.totalSlippageCost)} USDT</p>
                <p>초기 자산: {formatNumber(stats.initialCapital)} USDT</p>
              </div>
            </>
          ) : (
            <p style={{ color: '#f87171' }}>
              백테스트 결과를 정상적으로 확인하지 못했습니다.
            </p>
          )}

          <details style={{
            marginTop: 24,
            background: '#1e293b',
            borderRadius: 10,
            padding: 18
          }}>
            <summary style={{ cursor: 'pointer', fontWeight: 700 }}>
              상세 원본 데이터 보기
            </summary>
            <pre style={{
              marginTop: 16,
              overflowX: 'auto',
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              fontSize: 12,
              color: '#a7f3d0'
            }}>
              {JSON.stringify(result, null, 2)}
            </pre>
          </details>
        </section>
      )}
    </main>
  );
}
// Vercel deployment trigger
