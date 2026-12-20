
'use client';

import { useState } from 'react';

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
  const [pages, setPages] = useState('3');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);

  async function startImport() {
    if (!secret.trim()) {
      alert('관리자 비밀키를 입력해 주세요.');
      return;
    }

    setLoading(true);
    setResult(null);

    try {
      const response = await fetch('/api/history/import', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          secret,
          pages: Number(pages),
        }),
      });

      const data = await response.json();

      setResult(data);

      if (!response.ok) {
        throw new Error(data.message || '데이터 수집에 실패했습니다.');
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
    }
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
        OKX 과거 BTC 1시간봉 데이터를 Neon 데이터베이스에 저장합니다.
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
          수집 페이지 수 (1~5)
        </label>

        <select
          value={pages}
          onChange={(event) => setPages(event.target.value)}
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

        <button
          onClick={startImport}
          disabled={loading}
          style={{
            width: '100%',
            padding: '15px',
            borderRadius: '8px',
            border: 'none',
            background: loading ? '#4b5563' : '#2563eb',
            color: 'white',
            fontSize: '16px',
            fontWeight: 'bold',
            cursor: loading ? 'not-allowed' : 'pointer',
          }}
        >
          {loading ? '데이터 수집 중...' : 'BTC 데이터 수집 시작'}
        </button>
      </section>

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
            {result.success ? '수집 성공' : '수집 실패'}
          </h2>

          <p style={{ marginTop: '12px' }}>{result.message}</p>

          {result.success && (
            <div style={{ marginTop: '20px', lineHeight: '2' }}>
              <p>종목: {result.instrument}</p>
              <p>시간봉: {result.timeframe}</p>
              <p>처리 페이지: {result.pagesProcessed}</p>
              <p>가져온 캔들: {result.fetched}</p>
              <p>새로 저장한 캔들: {result.inserted}</p>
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
        데이터 수집은 여러 번 실행할 수 있으며 중복 캔들은 저장되지 않습니다.
      </p>
    </main>
  );
}
