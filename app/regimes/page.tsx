
'use client';

import { useRef, useState } from 'react';

type Timeframe = '1D' | '4H' | '1H';

interface Summary {
  uptrend: number;
  downtrend: number;
  sideways: number;
  highVolatility: number;
  normalVolatility: number;
}

const EMPTY_SUMMARY: Summary = {
  uptrend: 0,
  downtrend: 0,
  sideways: 0,
  highVolatility: 0,
  normalVolatility: 0,
};

export default function RegimesPage() {
  const [secret, setSecret] = useState('');
  const [timeframe, setTimeframe] = useState<Timeframe>('1D');
  const [batchSize, setBatchSize] = useState('5000');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [processed, setProcessed] = useState(0);
  const [total, setTotal] = useState(0);
  const [summary, setSummary] = useState<Summary>(EMPTY_SUMMARY);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [completed, setCompleted] = useState(false);

  const stopRef = useRef(false);

  async function startCalculation() {
    if (!secret.trim()) {
      setError('HISTORY_IMPORT_SECRET을 입력해 주세요.');
      return;
    }

    const size = Number(batchSize);

    if (!Number.isInteger(size) || size < 1 || size > 5000) {
      setError('한 번에 계산할 데이터는 1~5000개로 설정해 주세요.');
      return;
    }

    stopRef.current = false;
    setRunning(true);
    setProgress(0);
    setProcessed(0);
    setTotal(0);
    setSummary(EMPTY_SUMMARY);
    setError('');
    setMessage('시장 국면 계산을 준비하고 있습니다.');
    setCompleted(false);

    let startIndex = 0;
    let totalRecords = 0;
    let currentSummary = { ...EMPTY_SUMMARY };

    try {
      while (!stopRef.current) {
        setMessage(
          `${timeframe} 데이터 계산 중... (${startIndex.toLocaleString()}개 처리 완료)`
        );

        let data: any = null;
        let lastError = '계산 요청에 실패했습니다.';

        // 네트워크 단절, 일시적 서버 오류, 레이트 리밋은 같은 배치를 재시도한다.
        // 저장 작업은 동일 candle_time에 대한 UPSERT이므로 응답 유실 후 재시도해도 안전하다.
        for (let attempt = 0; attempt < 6; attempt++) {
          let stopRetrying = false;
          try {
            const response = await fetch('/api/regimes/calculate', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                secret,
                timeframe,
                startIndex,
                batchSize: size,
              }),
            });

            const responseData = await response.json().catch(() => ({}));

            if (response.ok && responseData.success) {
              data = responseData;
              break;
            }

            lastError =
              responseData.message ||
              responseData.error ||
              `계산 요청 실패 (HTTP ${response.status})`;

            const retryable =
              response.status === 408 ||
              response.status === 425 ||
              response.status === 429 ||
              response.status >= 500;

            if (!retryable) {
              stopRetrying = true;
              throw new Error(lastError);
            }
            if (attempt === 5) {
              throw new Error(lastError);
            }
          } catch (requestError) {
            lastError =
              requestError instanceof Error
                ? requestError.message
                : '네트워크 요청에 실패했습니다.';

            if (
              requestError instanceof Error &&
              /HTTP 4\d\d/.test(requestError.message) &&
              !/HTTP (408|425|429)/.test(requestError.message)
            ) {
              throw requestError;
            }

            if (attempt === 5) {
              throw new Error(`6회 재시도 후 실패: ${lastError}`);
            }
          }

          const delayMs = Math.min(15000, 1000 * 2 ** attempt);
          setMessage(
            `일시적 오류 발생. ${attempt + 1}/5 재시도 대기 중... (${Math.ceil(delayMs / 1000)}초)`
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }

        if (!data) {
          throw new Error(`배치 처리 실패: ${lastError}`);
        }

        totalRecords = Number(data.totalRecords || 0);
        startIndex = Number(data.nextIndex ?? startIndex + data.processed);

        setTotal(totalRecords);
        setProcessed(startIndex);

        if (data.summary) {
          currentSummary = {
            uptrend: currentSummary.uptrend + data.summary.uptrend,
            downtrend: currentSummary.downtrend + data.summary.downtrend,
            sideways: currentSummary.sideways + data.summary.sideways,
            highVolatility:
              currentSummary.highVolatility +
              data.summary.highVolatility,
            normalVolatility:
              currentSummary.normalVolatility +
              data.summary.normalVolatility,
          };

          setSummary({ ...currentSummary });
        }

        const percentage =
          totalRecords > 0
            ? Math.min(100, (startIndex / totalRecords) * 100)
            : 100;

        setProgress(percentage);

        if (data.completed || startIndex >= totalRecords) {
          setProgress(100);
          setCompleted(true);
          setMessage(`${timeframe} 시장 국면 계산 및 저장이 완료되었습니다.`);
          break;
        }

        if (data.processed === 0) {
          throw new Error('새로 처리된 데이터가 없습니다. 진행을 중단했습니다.');
        }
      }

      if (stopRef.current) {
        setMessage('사용자가 계산을 중단했습니다. 저장된 데이터는 유지됩니다.');
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : '알 수 없는 오류가 발생했습니다.'
      );
      setMessage('계산이 중단되었습니다.');
    } finally {
      setRunning(false);
    }
  }

  function stopCalculation() {
    stopRef.current = true;
    setMessage('현재 요청이 끝나면 계산을 중단합니다.');
  }

  return (
    <main
      style={{
        maxWidth: 900,
        margin: '0 auto',
        padding: '32px 20px',
        color: '#f5f5f5',
      }}
    >
      <div style={{ marginBottom: 30 }}>
        <h1 style={{ fontSize: 30, fontWeight: 800 }}>
          Market Regime Analysis
        </h1>
        <p style={{ color: '#999', marginTop: 10 }}>
          BTC 시장 국면 분석 및 데이터 저장
        </p>
      </div>

      <section
        style={{
          background: '#171717',
          border: '1px solid #333',
          borderRadius: 12,
          padding: 22,
          marginBottom: 22,
        }}
      >
        <h2 style={{ fontSize: 19, fontWeight: 700, marginBottom: 18 }}>
          계산 설정
        </h2>

        <label style={{ display: 'block', marginBottom: 8 }}>
          인증 비밀번호
        </label>

        <input
          type="password"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          placeholder="HISTORY_IMPORT_SECRET"
          disabled={running}
          autoComplete="off"
          style={{
            width: '100%',
            padding: 13,
            background: '#262626',
            color: 'white',
            border: '1px solid #444',
            borderRadius: 7,
            marginBottom: 20,
          }}
        />

        <label style={{ display: 'block', marginBottom: 8 }}>
          분석 시간봉
        </label>

        <select
          value={timeframe}
          onChange={(e) => setTimeframe(e.target.value as Timeframe)}
          disabled={running}
          style={{
            width: '100%',
            padding: 13,
            background: '#262626',
            color: 'white',
            border: '1px solid #444',
            borderRadius: 7,
            marginBottom: 20,
          }}
        >
          <option value="1D">1일봉 (1D)</option>
          <option value="4H">4시간봉 (4H)</option>
          <option value="1H">1시간봉 (1H)</option>
        </select>

        <label style={{ display: 'block', marginBottom: 8 }}>
          한 번에 계산할 데이터 수
        </label>

        <select
          value={batchSize}
          onChange={(e) => setBatchSize(e.target.value)}
          disabled={running}
          style={{
            width: '100%',
            padding: 13,
            background: '#262626',
            color: 'white',
            border: '1px solid #444',
            borderRadius: 7,
            marginBottom: 22,
          }}
        >
          <option value="1000">1,000개</option>
          <option value="2000">2,000개</option>
          <option value="3000">3,000개</option>
          <option value="5000">5,000개</option>
        </select>

        <div style={{ display: 'flex', gap: 10 }}>
          <button
            onClick={startCalculation}
            disabled={running}
            style={{
              flex: 1,
              padding: 14,
              background: running ? '#555' : '#2563eb',
              color: 'white',
              border: 'none',
              borderRadius: 8,
              fontWeight: 700,
              cursor: running ? 'not-allowed' : 'pointer',
            }}
          >
            {running ? '계산 진행 중...' : '시장 국면 계산 시작'}
          </button>

          {running && (
            <button
              onClick={stopCalculation}
              style={{
                padding: '14px 20px',
                background: '#991b1b',
                color: 'white',
                border: 'none',
                borderRadius: 8,
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              중단
            </button>
          )}
        </div>
      </section>

      <section
        style={{
          background: '#171717',
          border: '1px solid #333',
          borderRadius: 12,
          padding: 22,
          marginBottom: 22,
        }}
      >
        <h2 style={{ fontSize: 19, fontWeight: 700, marginBottom: 16 }}>
          계산 진행 상황
        </h2>

        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            marginBottom: 10,
            color: '#bbb',
          }}
        >
          <span>진행률</span>
          <strong style={{ color: 'white' }}>
            {progress.toFixed(1)}%
          </strong>
        </div>

        <div
          style={{
            width: '100%',
            height: 13,
            background: '#333',
            borderRadius: 20,
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              width: `${progress}%`,
              height: '100%',
              background: '#22c55e',
              transition: 'width 0.3s',
            }}
          />
        </div>

        <p style={{ marginTop: 14, color: '#bbb' }}>
          처리 데이터: {processed.toLocaleString()} / {total.toLocaleString()}
        </p>

        <p style={{ marginTop: 10, color: completed ? '#4ade80' : '#bbb' }}>
          {message}
        </p>

        {error && (
          <p style={{ marginTop: 12, color: '#f87171' }}>
            오류: {error}
          </p>
        )}
      </section>

      <section
        style={{
          background: '#171717',
          border: '1px solid #333',
          borderRadius: 12,
          padding: 22,
        }}
      >
        <h2 style={{ fontSize: 19, fontWeight: 700, marginBottom: 18 }}>
          분석 결과
        </h2>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
            gap: 12,
          }}
        >
          {[
            ['상승장', summary.uptrend],
            ['하락장', summary.downtrend],
            ['횡보장', summary.sideways],
            ['고변동성', summary.highVolatility],
            ['일반 변동성', summary.normalVolatility],
          ].map(([label, value]) => (
            <div
              key={label}
              style={{
                background: '#262626',
                padding: 16,
                borderRadius: 9,
              }}
            >
              <p style={{ color: '#aaa', marginBottom: 9 }}>
                {label}
              </p>
              <strong style={{ fontSize: 24 }}>
                {Number(value).toLocaleString()}
              </strong>
            </div>
          ))}
        </div>

        <p style={{ color: '#888', fontSize: 13, marginTop: 18 }}>
          결과는 Neon 데이터베이스의 market_regimes 테이블에 저장됩니다.
        </p>
      </section>
    </main>
  );
}
