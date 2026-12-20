```tsx
'use client';

import { useState } from 'react';

type EvaluationResponse = {
  success?: boolean;
  message?: string;
  error?: string;
  cycleId?: string | number;
  dataInfo?: Record<string, unknown>;
  summary?: Record<string, unknown>;
  results?: Array<Record<string, unknown>>;
  warnings?: string[];
};

export default function EvaluateTestPage() {
  const [loading, setLoading] = useState(false);
  const [result, setResult] =
    useState<EvaluationResponse | null>(null);
  const [error, setError] = useState('');

  async function runEvaluation() {
    setLoading(true);
    setResult(null);
    setError('');

    try {
      const response = await fetch('/api/ai-research/evaluate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          cycleId: 1,
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        setError(
          data.error || `요청 실패 (${response.status})`,
        );
        setResult(data);
        return;
      }

      setResult(data);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : '서버 연결에 실패했습니다.',
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="mx-auto max-w-4xl space-y-6 p-6">
      <div>
        <h1 className="text-2xl font-bold">
          AI 전략 평가 테스트
        </h1>
        <p className="mt-2 text-sm text-gray-500">
          생성된 전략 후보를 과거 BTC 시장 데이터로
          백테스트합니다.
        </p>
      </div>

      <div className="rounded-xl border p-5">
        <p className="font-semibold">연구 사이클 ID: 1</p>
        <p className="mt-2 text-sm text-gray-500">
          BTC-USDT · 기존 생성 전략 최대 10개
        </p>

        <button
          type="button"
          onClick={runEvaluation}
          disabled={loading}
          className="mt-5 rounded-lg bg-blue-600 px-5 py-3 font-semibold text-white disabled:opacity-50"
        >
          {loading ? '전략 평가 진행 중...' : '10개 전략 백테스트 시작'}
        </button>
      </div>

      {loading && (
        <div className="rounded-xl border p-5">
          평가가 진행 중입니다. 페이지를 닫지 말고
          잠시 기다려 주세요.
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-400 p-5">
          <h2 className="font-bold text-red-600">
            평가 요청 실패
          </h2>
          <p className="mt-2 break-words">{error}</p>
        </div>
      )}

      {result && (
        <div className="space-y-4">
          <div className="rounded-xl border p-5">
            <h2 className="text-lg font-bold">
              평가 결과 요약
            </h2>

            <pre className="mt-3 whitespace-pre-wrap break-words text-sm">
              {JSON.stringify(
                {
                  success: result.success,
                  message: result.message,
                  cycleId: result.cycleId,
                  summary: result.summary,
                  dataInfo: result.dataInfo,
                },
                null,
                2,
              )}
            </pre>
          </div>

          {result.results && (
            <div className="rounded-xl border p-5">
              <h2 className="text-lg font-bold">
                전략별 평가 결과
              </h2>

              <div className="mt-4 space-y-4">
                {result.results.map((item, index) => (
                  <div
                    key={String(item.candidateId ?? index)}
                    className="rounded-lg border p-4"
                  >
                    <p className="font-semibold">
                      {String(item.strategyName ?? '이름 없음')}
                    </p>

                    <p className="mt-1 text-sm">
                      후보 ID: {String(item.candidateId)}
                    </p>

                    <p className="mt-1 text-sm">
                      결과: {item.passed === true ? '통과' : '탈락'}
                    </p>

                    <p className="mt-1 text-sm">
                      평가 단계: {String(item.datasetRole)}
                    </p>

                    {typeof item.rejectionReason === 'string' &&
                      item.rejectionReason.length > 0 && (
                        <p className="mt-2 text-sm text-red-600">
                          탈락 사유: {item.rejectionReason}
                        </p>
                      )}

                    {item.metrics !== undefined &&
                      item.metrics !== null && (
                        <pre className="mt-3 whitespace-pre-wrap break-words text-xs">
                          {JSON.stringify(item.metrics, null, 2)}
                        </pre>
                      )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {result.warnings && (
            <div className="rounded-xl border p-5">
              <h2 className="font-semibold">주의사항</h2>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
                {result.warnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            </div>
          )}

          <details className="rounded-xl border p-5">
            <summary className="cursor-pointer font-semibold">
              전체 응답 데이터 보기
            </summary>
            <pre className="mt-3 overflow-x-auto whitespace-pre-wrap break-words text-xs">
              {JSON.stringify(result, null, 2)}
            </pre>
          </details>
        </div>
      )}
    </main>
  );
}
```
