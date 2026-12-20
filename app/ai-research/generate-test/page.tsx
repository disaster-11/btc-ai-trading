
'use client';

import { useState } from 'react';

type Result = {
  success?: boolean;
  message?: string;
  error?: string;
  cycleId?: string;
  requestedCount?: number;
  generatedCount?: number;
  savedCount?: number;
  rejectedCount?: number;
  candidates?: Array<{
    id: string;
    name: string;
    strategyType: string;
  }>;
  rejectedCandidates?: Array<{
    index: number;
    errors: string[];
  }>;
};

export default function GenerateTestPage() {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  async function generateCandidates() {
    setLoading(true);
    setResult(null);

    try {
      const response = await fetch('/api/ai-research/generate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          cycleId: 1,
        }),
      });

      const data = await response.json();

      setResult(data);
    } catch {
      setResult({
        success: false,
        error: '서버에 연결하지 못했습니다. 페이지를 새로고침하고 다시 확인해 주세요.',
      });
    } finally {
      setLoading(false);
    }
  }

  return (
    <main style={{
      maxWidth: 800,
      margin: '40px auto',
      padding: 24,
      fontFamily: 'Arial, sans-serif',
    }}>
      <h1>AI 전략 후보 생성 테스트</h1>

      <p>연구 사이클 ID: 1</p>
      <p>대상: BTC-USDT</p>
      <p>시간봉: 1H</p>

      <button
        onClick={generateCandidates}
        disabled={loading}
        style={{
          padding: '14px 22px',
          background: loading ? '#888' : '#2563eb',
          color: 'white',
          border: 'none',
          borderRadius: 8,
          cursor: loading ? 'wait' : 'pointer',
          fontSize: 16,
        }}
      >
        {loading ? 'AI 전략 생성 중...' : 'AI 전략 후보 생성 시작'}
      </button>

      {loading && (
        <p>Gemini가 전략을 생성하고 데이터베이스에 저장하고 있습니다.</p>
      )}

      {result && (
        <section style={{ marginTop: 30 }}>
          <h2>실행 결과</h2>

          <p>
            성공 여부: {result.success ? '성공' : '실패'}
          </p>

          {result.message && <p>{result.message}</p>}
          {result.error && <p style={{ color: 'red' }}>{result.error}</p>}

          {result.generatedCount !== undefined && (
            <p>생성된 후보: {result.generatedCount}개</p>
          )}

          {result.savedCount !== undefined && (
            <p>DB 저장 완료: {result.savedCount}개</p>
          )}

          {result.rejectedCount !== undefined && (
            <p>검증 탈락: {result.rejectedCount}개</p>
          )}

          {result.candidates?.map((candidate) => (
            <article
              key={candidate.id}
              style={{
                padding: 14,
                marginTop: 12,
                border: '1px solid #ccc',
                borderRadius: 8,
              }}
            >
              <strong>{candidate.name}</strong>
              <p>후보 ID: {candidate.id}</p>
              <p>전략 유형: {candidate.strategyType}</p>
            </article>
          ))}

          {result.rejectedCandidates?.length ? (
            <>
              <h3>검증 탈락 후보</h3>
              {result.rejectedCandidates.map((item) => (
                <article key={item.index}>
                  <p>후보 {item.index}</p>
                  {item.errors.map((error, index) => (
                    <p key={index}>{error}</p>
                  ))}
                </article>
              ))}
            </>
          ) : null}
        </section>
      )}
    </main>
  );
}
