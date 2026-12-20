
'use client';

import { useState } from 'react';

export default function AIResearchTestPage() {
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  const [result, setResult] = useState<unknown>(null);

  async function createCycle() {
    setLoading(true);
    setMessage('');
    setResult(null);

    try {
      const response = await fetch('/api/ai-research/cycles', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          cycleName: `BTC AI Research ${new Date().toISOString()}`,
          instrument: 'BTC-USDT',
          timeframe: '1H',
          researchConfig: {
            mode: 'INITIAL_TEST',
            candidateCount: 10,
            direction: 'BOTH',
          },
        }),
      });

      const data = await response.json();

      setResult(data);

      if (!response.ok || !data.success) {
        throw new Error(data.message || '연구 생성 실패');
      }

      setMessage('연구 사이클 생성 성공!');
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : '알 수 없는 오류가 발생했습니다.'
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <main style={{
      maxWidth: 700,
      margin: '60px auto',
      padding: 24,
      fontFamily: 'Arial, sans-serif',
    }}>
      <h1>BTC AI Research Test</h1>

      <p>
        AI 연구 사이클 생성 API가 데이터베이스에
        정상적으로 저장되는지 확인합니다.
      </p>

      <button
        onClick={createCycle}
        disabled={loading}
        style={{
          padding: '14px 22px',
          background: '#2563eb',
          color: 'white',
          border: 0,
          borderRadius: 8,
          cursor: 'pointer',
          fontSize: 16,
        }}
      >
        {loading ? '생성 중...' : '연구 사이클 생성 테스트'}
      </button>

      {message && (
        <p style={{ marginTop: 24, fontWeight: 'bold' }}>
          {message}
        </p>
      )}

      {result !== null && (
        <pre style={{
          marginTop: 20,
          padding: 16,
          background: '#f1f5f9',
          color: '#111827',
          borderRadius: 8,
          overflowX: 'auto',
          whiteSpace: 'pre-wrap',
        }}>
          {JSON.stringify(result, null, 2)}
        </pre>
      )}
    </main>
  );
}
