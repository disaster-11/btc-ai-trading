
'use client';

import { useState } from 'react';

type Timeframe = '1H' | '4H' | '1D';

interface CalculationResult {
  success: boolean;
  message: string;
  instrument?: string;
  timeframe?: string;
  sourceCandles?: number;
  processedCandles?: number;
  savedRecords?: number;
  databaseTotal?: number;
  validRsiRecords?: number;
  validEma200Records?: number;
  validMacdSignalRecords?: number;
  error?: string;
}

export default function IndicatorsPage() {
  const [secret, setSecret] = useState('');
  const [loading, setLoading] = useState(false);
  const [activeTimeframe, setActiveTimeframe] =
    useState<Timeframe | null>(null);
  const [results, setResults] = useState<
    Partial<Record<Timeframe, CalculationResult>>
  >({});

  async function calculate(timeframe: Timeframe) {
    if (!secret.trim()) {
      alert('관리자 비밀키를 입력해 주세요.');
      return;
    }

    setLoading(true);
    setActiveTimeframe(timeframe);

    setResults((previous) => ({
      ...previous,
      [timeframe]: undefined,
    }));

    try {
      let startIndex = 0;
      let finalData: CalculationResult | null = null;
      let batchNumber = 0;

      while (true) {
        batchNumber += 1;
        const response = await fetch('/api/indicators/calculate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ secret, timeframe, startIndex, batchSize: 5000 }),
        });
        const data = (await response.json()) as CalculationResult & { nextIndex?: number; hasMore?: boolean };
        if (!response.ok || !data.success) {
          throw new Error(data.message || '지표 계산에 실패했습니다.');
        }
        finalData = data;
        setResults((previous) => ({ ...previous, [timeframe]: data }));
        if (!data.hasMore) break;
        if (typeof data.nextIndex !== 'number' || data.nextIndex <= startIndex || batchNumber >= 100) {
          throw new Error('지표 계산 배치가 정상적으로 진행되지 않아 중지했습니다. 다시 시도해 주세요.');
        }
        startIndex = data.nextIndex;
      }

      if (finalData) setResults((previous) => ({ ...previous, [timeframe]: finalData! }));
    } catch (error) {
      setResults((previous) => ({
        ...previous,
        [timeframe]: {
          success: false,
          message:
            error instanceof Error
              ? error.message
              : '알 수 없는 오류가 발생했습니다.',
        },
      }));
    } finally {
      setLoading(false);
      setActiveTimeframe(null);
    }
  }

  const timeframes: {
    value: Timeframe;
    title: string;
    description: string;
  }[] = [
    {
      value: '1H',
      title: '1시간봉',
      description: '단기 추세 및 진입 분석',
    },
    {
      value: '4H',
      title: '4시간봉',
      description: '중기 추세 및 시장 구조 분석',
    },
    {
      value: '1D',
      title: '1일봉',
      description: '장기 추세 및 시장 환경 분석',
    },
  ];

  return (
    <main
      style={{
        maxWidth: '850px',
        margin: '40px auto',
        padding: '24px',
        color: '#e5e7eb',
        fontFamily: 'Arial, sans-serif',
      }}
    >
      <h1 style={{ fontSize: '30px', fontWeight: 'bold' }}>
        BTC AI Indicator Engine
      </h1>

      <p style={{ color: '#9ca3af', marginTop: '10px' }}>
        BTC 과거 캔들 데이터를 기반으로 기술적 지표를 계산하고
        Neon 데이터베이스에 저장합니다.
      </p>

      <section
        style={{
          marginTop: '30px',
          padding: '24px',
          border: '1px solid #374151',
          borderRadius: '12px',
          background: '#111827',
        }}
      >
        <h2 style={{ fontSize: '19px', marginBottom: '12px' }}>
          관리자 인증
        </h2>

        <input
          type="password"
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          placeholder="관리자 비밀키 입력"
          autoComplete="off"
          disabled={loading}
          style={{
            width: '100%',
            boxSizing: 'border-box',
            padding: '14px',
            borderRadius: '7px',
            border: '1px solid #4b5563',
            background: '#1f2937',
            color: 'white',
            fontSize: '15px',
          }}
        />

        <p
          style={{
            color: '#9ca3af',
            fontSize: '12px',
            marginTop: '10px',
          }}
        >
          과거 데이터 수집에 사용했던 관리자 비밀키를 입력하세요.
          비밀키는 서버로 전송되며 화면에 표시되지 않습니다.
        </p>
      </section>

      <section style={{ marginTop: '30px' }}>
        <h2 style={{ fontSize: '21px', marginBottom: '16px' }}>
          지표 계산
        </h2>

        {timeframes.map((item) => {
          const result = results[item.value];

          return (
            <div
              key={item.value}
              style={{
                marginBottom: '16px',
                padding: '22px',
                border: '1px solid #374151',
                borderRadius: '12px',
                background: '#111827',
              }}
            >
              <h3 style={{ fontSize: '19px', fontWeight: 'bold' }}>
                {item.title}
              </h3>

              <p
                style={{
                  color: '#9ca3af',
                  marginTop: '7px',
                  marginBottom: '18px',
                }}
              >
                {item.description}
              </p>

              <button
                onClick={() => calculate(item.value)}
                disabled={loading}
                style={{
                  width: '100%',
                  padding: '14px',
                  borderRadius: '8px',
                  border: 'none',
                  background: loading ? '#4b5563' : '#2563eb',
                  color: 'white',
                  fontSize: '15px',
                  fontWeight: 'bold',
                  cursor: loading ? 'not-allowed' : 'pointer',
                }}
              >
                {activeTimeframe === item.value
                  ? '지표 계산 및 저장 중...'
                  : `${item.value} 지표 계산 시작`}
              </button>

              {result && (
                <div
                  style={{
                    marginTop: '18px',
                    padding: '16px',
                    borderRadius: '8px',
                    border: `1px solid ${
                      result.success ? '#059669' : '#dc2626'
                    }`,
                    background: '#0b1220',
                  }}
                >
                  <h4
                    style={{
                      color: result.success ? '#34d399' : '#f87171',
                      fontWeight: 'bold',
                    }}
                  >
                    {result.success ? '계산 성공' : '계산 실패'}
                  </h4>

                  <p style={{ marginTop: '10px' }}>
                    {result.message}
                  </p>

                  {result.success && (
                    <div
                      style={{
                        marginTop: '12px',
                        lineHeight: '2',
                        fontSize: '14px',
                      }}
                    >
                      <p>종목: {result.instrument}</p>
                      <p>시간봉: {result.timeframe}</p>
                      <p>
                        원본 캔들:
                        {' '}
                        {result.sourceCandles?.toLocaleString()}개
                      </p>
                      <p>
                        계산 완료:
                        {' '}
                        {result.processedCandles?.toLocaleString()}개
                      </p>
                      <p>
                        저장 및 갱신:
                        {' '}
                        {result.savedRecords?.toLocaleString()}개
                      </p>
                      <p>
                        DB 전체:
                        {' '}
                        {result.databaseTotal?.toLocaleString()}개
                      </p>
                      <p>
                        RSI 계산값:
                        {' '}
                        {result.validRsiRecords?.toLocaleString()}개
                      </p>
                      <p>
                        EMA 200 계산값:
                        {' '}
                        {result.validEma200Records?.toLocaleString()}개
                      </p>
                      <p>
                        MACD Signal 계산값:
                        {' '}
                        {result.validMacdSignalRecords?.toLocaleString()}개
                      </p>
                    </div>
                  )}

                  {result.error && (
                    <p
                      style={{
                        color: '#f87171',
                        marginTop: '10px',
                        fontSize: '13px',
                      }}
                    >
                      {result.error}
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </section>

      <section
        style={{
          marginTop: '24px',
          padding: '18px',
          borderRadius: '10px',
          background: '#1f2937',
          color: '#d1d5db',
          fontSize: '13px',
          lineHeight: '1.8',
        }}
      >
        <strong>주의사항</strong>
        <p>
          한 번에 하나의 시간봉만 계산할 수 있습니다.
          계산 중에는 페이지를 닫지 마세요.
        </p>
        <p>
          1시간봉은 약 78,000개로 데이터가 많으므로
          실행시간 제한이 발생할 수 있습니다.
        </p>
      </section>
    </main>
  );
}
