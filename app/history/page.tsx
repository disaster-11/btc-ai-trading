
'use client';

import { useRef, useState } from 'react';

type Timeframe = '1H' | '4H' | '1D';

interface ImportResult {
  success: boolean;
  message: string;
  instrument?: string;
  timeframe?: string;
  pagesProcessed?: number;
  fetched?: number;
  inserted?: number;
  databaseTotal?: number;
  oldestCandle?: string | null;
  newestCandle?: string | null;
  error?: string;
}

export default function HistoryPage() {
  const [secret, setSecret] = useState('');
  const [pages, setPages] = useState('5');
  const [timeframe, setTimeframe] = useState<Timeframe>('1H');
  const [loading, setLoading] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [batchCount, setBatchCount] = useState(0);
  const [totalFetched, setTotalFetched] = useState(0);
  const [totalInserted, setTotalInserted] = useState(0);
  const stopRef = useRef(false);

  async function startImport() {
    if (!secret.trim()) {
      alert('관리자 비밀키를 입력해 주세요.');
      return;
    }

    stopRef.current = false;
    setLoading(true);
    setStopping(false);
    setResult(null);
    setBatchCount(0);
    setTotalFetched(0);
    setTotalInserted(0);

    let previousOldest: number | null = null;
    let batches = 0;
    let fetchedTotal = 0;
    let insertedTotal = 0;

    try {
      while (!stopRef.current) {
        const response = await fetch('/api/history/import', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            secret,
            timeframe,
            pages: Number(pages),
          }),
        });

        const data = (await response.json()) as ImportResult;

        if (!response.ok || !data.success) {
          throw new Error(
            data.message || '데이터 수집에 실패했습니다.'
          );
        }

        batches += 1;
        fetchedTotal += data.fetched ?? 0;
        insertedTotal += data.inserted ?? 0;

        setBatchCount(batches);
        setTotalFetched(fetchedTotal);
        setTotalInserted(insertedTotal);
        setResult(data);

        const currentOldest = data.oldestCandle
          ? Number(data.oldestCandle)
          : null;

        if (
          !currentOldest ||
          !Number.isFinite(currentOldest) ||
          (previousOldest !== null &&
            currentOldest >= previousOldest) ||
          (data.pagesProcessed ?? 0) === 0 ||
          (data.inserted ?? 0) === 0
        ) {
          break;
        }

        previousOldest = currentOldest;

        await new Promise((resolve) => setTimeout(resolve, 700));
      }
    } catch (error) {
      setResult({
        success: false,
        message:
          error instanceof Error
            ? error.message
            : '알 수 없는 오류가 발생했습니다.',
      });
    } finally {
      setLoading(false);
      setStopping(false);
    }
  }

  function stopImport() {
    stopRef.current = true;
    setStopping(true);
  }

  return (
    <main
      style={{
        maxWidth: '760px',
        margin: '40px auto',
        padding: '24px',
        color: '#e5e7eb',
        fontFamily: 'Arial, sans-serif',
      }}
    >
      <h1 style={{ fontSize: '28px', fontWeight: 'bold' }}>
        BTC Historical Data
      </h1>

      <p style={{ color: '#9ca3af', marginTop: '10px' }}>
        OKX에서 제공하는 가장 오래된 BTC 1시간봉·4시간봉·1일봉 데이터를 확인 가능한 범위까지 반복 수집해 Neon 데이터베이스에 저장합니다.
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
        <h2 style={{ fontSize: '19px', marginBottom: '20px' }}>
          데이터 수집 설정
        </h2>

        <label style={{ display: 'block', marginBottom: '8px' }}>
          관리자 비밀키
        </label>

        <input
          type="password"
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          placeholder="HISTORY_IMPORT_SECRET"
          autoComplete="off"
          disabled={loading}
          style={{
            width: '100%',
            padding: '13px',
            boxSizing: 'border-box',
            borderRadius: '7px',
            border: '1px solid #4b5563',
            background: '#1f2937',
            color: 'white',
            marginBottom: '20px',
          }}
        />

        <label style={{ display: 'block', marginBottom: '8px' }}>
          수집 시간봉
        </label>
        <select
          value={timeframe}
          onChange={(event) => setTimeframe(event.target.value as Timeframe)}
          disabled={loading}
          style={{ width: '100%', padding: '13px', borderRadius: '7px', border: '1px solid #4b5563', background: '#1f2937', color: 'white', marginBottom: '20px' }}
        >
          <option value="1H">1시간봉</option>
          <option value="4H">4시간봉</option>
          <option value="1D">1일봉</option>
        </select>

        <label style={{ display: 'block', marginBottom: '8px' }}>
          배치당 수집 페이지 수
        </label>

        <select
          value={pages}
          onChange={(event) => setPages(event.target.value)}
          disabled={loading}
          style={{
            width: '100%',
            padding: '13px',
            borderRadius: '7px',
            border: '1px solid #4b5563',
            background: '#1f2937',
            color: 'white',
            marginBottom: '20px',
          }}
        >
          <option value="1">1페이지 (최대 100개)</option>
          <option value="2">2페이지 (최대 200개)</option>
          <option value="3">3페이지 (최대 300개)</option>
          <option value="4">4페이지 (최대 400개)</option>
          <option value="5">5페이지 (최대 500개)</option>
        </select>

        {!loading ? (
          <button
            onClick={startImport}
            style={{
              width: '100%',
              padding: '15px',
              borderRadius: '8px',
              border: 'none',
              background: '#2563eb',
              color: 'white',
              fontSize: '16px',
              fontWeight: 'bold',
              cursor: 'pointer',
            }}
          >
            {timeframe} BTC 자동 수집 시작
          </button>
        ) : (
          <button
            onClick={stopImport}
            disabled={stopping}
            style={{
              width: '100%',
              padding: '15px',
              borderRadius: '8px',
              border: 'none',
              background: stopping ? '#4b5563' : '#dc2626',
              color: 'white',
              fontSize: '16px',
              fontWeight: 'bold',
              cursor: stopping ? 'not-allowed' : 'pointer',
            }}
          >
            {stopping ? '현재 배치 종료 대기 중...' : '수집 중지'}
          </button>
        )}
      </section>

      {loading && (
        <section
          style={{
            marginTop: '24px',
            padding: '24px',
            borderRadius: '12px',
            border: '1px solid #2563eb',
            background: '#111827',
          }}
        >
          <h2 style={{ color: '#60a5fa', fontSize: '20px' }}>
            과거 데이터 자동 수집 중
          </h2>
          <p style={{ marginTop: '16px' }}>
            완료된 배치: {batchCount}
          </p>
          <p style={{ marginTop: '10px' }}>
            누적 가져온 캔들: {totalFetched.toLocaleString()}
          </p>
          <p style={{ marginTop: '10px' }}>
            누적 신규 저장: {totalInserted.toLocaleString()}
          </p>
          <p style={{ marginTop: '16px', color: '#9ca3af' }}>
            이 화면을 열어 두세요. 중지 버튼을 누르면 현재 요청이 끝난 뒤 멈춥니다.
          </p>
        </section>
      )}

      {result && (
        <section
          style={{
            marginTop: '24px',
            padding: '24px',
            borderRadius: '12px',
            border: `1px solid ${result.success ? '#059669' : '#dc2626'}`,
            background: '#111827',
          }}
        >
          <h2
            style={{
              fontSize: '20px',
              color: result.success ? '#34d399' : '#f87171',
            }}
          >
            {result.success ? '최근 배치 처리 결과' : '수집 실패'}
          </h2>

          <p style={{ marginTop: '12px' }}>{result.message}</p>

          {result.success && (
            <div style={{ marginTop: '20px', lineHeight: '2' }}>
              <p>종목: {result.instrument}</p>
              <p>시간봉: {result.timeframe}</p>
              <p>전체 처리 배치: {batchCount}</p>
              <p>이번 배치 처리 페이지: {result.pagesProcessed}</p>
              <p>이번 배치 가져온 캔들: {result.fetched}</p>
              <p>이번 배치 신규 저장: {result.inserted}</p>
              <p>누적 가져온 캔들: {totalFetched.toLocaleString()}</p>
              <p>누적 신규 저장: {totalInserted.toLocaleString()}</p>
              <p>
                데이터베이스 총 캔들:
                {' '}
                {result.databaseTotal?.toLocaleString()}
              </p>
              <p>가장 오래된 캔들: {result.oldestCandle}</p>
              <p>가장 최근 캔들: {result.newestCandle}</p>
            </div>
          )}

          {result.error && (
            <p style={{ color: '#f87171', marginTop: '12px' }}>
              {result.error}
            </p>
          )}
        </section>
      )}

      <p
        style={{
          marginTop: '24px',
          color: '#9ca3af',
          fontSize: '13px',
          lineHeight: '1.7',
        }}
      >
        주의: 관리자 비밀키를 다른 사람과 공유하지 마세요.
        자동 수집 중에는 브라우저 화면을 열어 두어야 합니다.
        수집 중지 시 현재 진행 중인 요청이 끝난 뒤 중단됩니다.
      </p>
    </main>
  );
}
