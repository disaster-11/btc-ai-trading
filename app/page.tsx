
'use client';

import { useState } from 'react';

type Timeframe = '1H' | '4H' | '1D';

interface CalculationResult {
  success: boolean;
  message: string;
  timeframe?: string;
  totalCandles?: number;
  startIndex?: number;
  endIndex?: number;
  nextIndex?: number;
  batchSize?: number;
  savedRecords?: number;
  databaseTotal?: number;
  validRsiRecords?: number;
  validEma200Records?: number;
  validMacdSignalRecords?: number;
  hasMore?: boolean;
  error?: string;
}

interface Progress {
  completed: number;
  total: number;
  saved: number;
  databaseTotal: number;
}

export default function IndicatorsPage() {
  const [secret, setSecret] = useState('');
  const [loading, setLoading] = useState(false);
  const [activeTimeframe, setActiveTimeframe] =
    useState<Timeframe | null>(null);

  const [progress, setProgress] = useState<
    Partial<Record<Timeframe, Progress>>
  >({});

  const [results, setResults] = useState<
    Partial<Record<Timeframe, CalculationResult>>
  >({});

  async function calculate(timeframe: Timeframe) {
    if (!secret.trim()) {
      alert('관리자 비밀키를 입력해 주세요.');
      return;
    }

    if (loading) return;

    setLoading(true);
    setActiveTimeframe(timeframe);

    setResults((previous) => ({
      ...previous,
      [timeframe]: undefined,
    }));

    setProgress((previous) => ({
      ...previous,
      [timeframe]: {
        completed: 0,
        total: 0,
        saved: 0,
        databaseTotal: 0,
      },
    }));

    let startIndex = 0;
    let totalSaved = 0;
    let totalCandles = 0;
    let databaseTotal = 0;

    const batchSize = 5000;

    try {
      while (true) {
        const response = await fetch(
          '/api/indicators/calculate',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              secret,
              timeframe,
              startIndex,
              batchSize,
            }),
          }
        );

        const data =
          (await response.json()) as CalculationResult;

        if (!response.ok || !data.success) {
          throw new Error(
            data.message ||
              data.error ||
              '지표 계산에 실패했습니다.'
          );
        }

        if (
          typeof data.nextIndex !== 'number' ||
          typeof data.totalCandles !== 'number'
        ) {
          throw new Error('서버 응답 형식이 올바르지 않습니다.');
        }

        if (data.nextIndex <= startIndex && data.hasMore) {
          throw new Error('계산 진행 위치가 변경되지 않았습니다.');
        }

        totalCandles = data.totalCandles;
        totalSaved += data.savedRecords ?? 0;
        databaseTotal = data.databaseTotal ?? databaseTotal;

        startIndex = data.nextIndex;

        setProgress((previous) => ({
          ...previous,
          [timeframe]: {
            completed: startIndex,
            total: totalCandles,
            saved: totalSaved,
            databaseTotal,
          },
        }));

        if (!data.hasMore) {
          break;
        }
      }

      setResults((previous) => ({
        ...previous,
        [timeframe]: {
          success: true,
          message: '모든 지표 계산 및 저장이 완료되었습니다.',
          timeframe,
          totalCandles,
          savedRecords: totalSaved,
          databaseTotal,
        },
      }));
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

  const timeframes = [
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
  ] as const;

  return (
    <main
      style={{
        maxWidth: 850,
        margin: '0 auto',
        padding: '40px 20px',
        color: 'inherit',
      }}
    >
      <h1 style={{ fontSize: 30, fontWeight: 800 }}>
        AI Trading - 지표 계산
      </h1>

      <p style={{ marginTop: 12, opacity: 0.75 }}>
        저장된 BTC 과거 캔들 데이터에 기술적 지표를
        계산하고 데이터베이스에 저장합니다.
      </p>

      <section
        style={{
          marginTop: 30,
          padding: 20,
          border: '1px solid #8885',
          borderRadius: 12,
        }}
      >
        <label
          htmlFor="admin-secret"
          style={{
            display: 'block',
            fontWeight: 700,
            marginBottom: 10,
          }}
        >
          관리자 비밀키
        </label>

        <input
          id="admin-secret"
          type="password"
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          placeholder="HISTORY_IMPORT_SECRET 입력"
          autoComplete="off"
          style={{
            width: '100%',
            padding: 13,
            border: '1px solid #8888',
            borderRadius: 8,
            background: 'transparent',
            color: 'inherit',
            fontSize: 15,
          }}
        />

        <p
          style={{
            fontSize: 12,
            opacity: 0.65,
            marginTop: 8,
          }}
        >
          Vercel에 설정한 HISTORY_IMPORT_SECRET을 입력하세요.
          이 값은 브라우저에 표시하거나 다른 사람에게 공유하지 마세요.
        </p>
      </section>

      <section style={{ marginTop: 30 }}>
        <h2 style={{ fontSize: 21, fontWeight: 700 }}>
          시간봉별 지표 계산
        </h2>

        <p style={{ marginTop: 8, opacity: 0.7 }}>
          한 번에 최대 5,000개씩 자동으로 나누어 처리합니다.
        </p>

        <div
          style={{
            display: 'grid',
            gap: 16,
            marginTop: 20,
          }}
        >
          {timeframes.map((item) => {
            const itemProgress = progress[item.value];
            const result = results[item.value];

            const percentage =
              itemProgress && itemProgress.total > 0
                ? Math.min(
                    100,
                    Math.floor(
                      (itemProgress.completed /
                        itemProgress.total) *
                        100
                    )
                  )
                : 0;

            return (
              <div
                key={item.value}
                style={{
                  border: '1px solid #8885',
                  borderRadius: 12,
                  padding: 20,
                }}
              >
                <h3
                  style={{
                    fontSize: 19,
                    fontWeight: 700,
                  }}
                >
                  {item.title}
                </h3>

                <p
                  style={{
                    marginTop: 6,
                    opacity: 0.7,
                    fontSize: 14,
                  }}
                >
                  {item.description}
                </p>

                <button
                  onClick={() => calculate(item.value)}
                  disabled={loading}
                  style={{
                    width: '100%',
                    marginTop: 18,
                    padding: 13,
                    border: 'none',
                    borderRadius: 8,
                    background: loading
                      ? '#777'
                      : '#2563eb',
                    color: 'white',
                    fontWeight: 700,
                    cursor: loading ? 'not-allowed' : 'pointer',
                  }}
                >
                  {loading && activeTimeframe === item.value
                    ? '계산 진행 중...'
                    : `${item.title} 지표 계산 시작`}
                </button>

                {itemProgress && (
                  <div style={{ marginTop: 18 }}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        fontSize: 13,
                        marginBottom: 8,
                      }}
                    >
                      <span>진행률</span>
                      <strong>{percentage}%</strong>
                    </div>

                    <div
                      style={{
                        width: '100%',
                        height: 10,
                        background: '#8884',
                        borderRadius: 10,
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          width: `${percentage}%`,
                          height: '100%',
                          background: '#16a34a',
                          transition: 'width 0.2s',
                        }}
                      />
                    </div>

                    <p
                      style={{
                        marginTop: 10,
                        fontSize: 13,
                        opacity: 0.75,
                      }}
                    >
                      처리: {itemProgress.completed.toLocaleString()}
                      {' / '}
                      {itemProgress.total.toLocaleString()}
                      <br />
                      누적 저장: {itemProgress.saved.toLocaleString()}
                      <br />
                      DB 저장 개수: {itemProgress.databaseTotal.toLocaleString()}
                    </p>
                  </div>
                )}

                {result && (
                  <div
                    style={{
                      marginTop: 16,
                      padding: 14,
                      borderRadius: 8,
                      background: result.success
                        ? '#16a34a18'
                        : '#dc262618',
                      border: `1px solid ${
                        result.success ? '#16a34a66' : '#dc262666'
                      }`,
                    }}
                  >
                    <strong>
                      {result.success ? '계산 완료' : '계산 실패'}
                    </strong>

                    <p
                      style={{
                        marginTop: 8,
                        fontSize: 14,
                      }}
                    >
                      {result.message}
                    </p>

                    {result.success && (
                      <p
                        style={{
                          marginTop: 8,
                          fontSize: 13,
                          lineHeight: 1.8,
                        }}
                      >
                        전체 캔들: {result.totalCandles?.toLocaleString()}
                        <br />
                        이번 실행 저장: {result.savedRecords?.toLocaleString()}
                        <br />
                        DB 저장 개수: {result.databaseTotal?.toLocaleString()}
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <p
        style={{
          marginTop: 25,
          fontSize: 13,
          opacity: 0.65,
          lineHeight: 1.7,
        }}
      >
        주의: 계산이 진행되는 동안 페이지를 닫거나 새로고침하지 마세요.
        오류가 발생하면 오류 내용을 확인한 뒤 다시 실행할 수 있습니다.
        재실행 시 처음부터 계산하며 기존 결과는 중복 저장되지 않고 갱신됩니다.
      </p>
    </main>
  );
}
