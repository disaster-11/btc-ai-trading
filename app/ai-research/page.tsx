
'use client';

import { useEffect, useRef, useState } from 'react';

type ResearchStatus = {
  success: boolean;
  cycle: {
    id: number;
    status: string;
    total_candidates: number;
  };
  run: {
    status: string;
    current_generation: number;
    max_generations: number;
    current_step: string;
    last_error: string | null;
  } | null;
  progress: {
    currentGeneration: number;
    maxGenerations: number;
    currentStep: string;
    runStatus: string;
  };
  candidates: {
    total: number;
    byStatus: Record<string, number>;
  };
  evaluations: {
    evaluation_stage: string;
    dataset_role: string;
    total: number;
    passed: number;
    failed: number;
  }[];
  error: string | null;
};

const MAX_CALLS = 10;

type GeminiUsage = {
  limit: number;
  totalRequests: number;
  remainingRequests: number;
  successfulRequests: number;
  failedRequests: number;
  pendingRequests: number;
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  errors503: number;
};

export default function AIResearchPage() {
  const [cycleId, setCycleId] = useState('1');
  const [data, setData] = useState<ResearchStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [autoRunning, setAutoRunning] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [adminSecret, setAdminSecret] = useState('');
  const [authenticated, setAuthenticated] = useState(false);
  const [authLoading, setAuthLoading] = useState(true);
  const [usage, setUsage] = useState<GeminiUsage | null>(null);
  const [usageError, setUsageError] = useState('');

  const stopRequested = useRef(false);

  async function loadUsage() {
    try {
      const response = await fetch('/api/ai-research/usage', { cache: 'no-store' });
      const result = await response.json();
      if (!response.ok || result.success !== true) {
        throw new Error(result.error || '사용량 조회에 실패했습니다.');
      }
      setUsage(result as GeminiUsage);
      setUsageError('');
    } catch (err) {
      setUsageError(err instanceof Error ? err.message : '사용량 조회에 실패했습니다.');
    }
  }

  useEffect(() => {
    fetch('/api/ai-research/auth', { cache: 'no-store' })
      .then((response) => response.json())
      .then((result) => {
        const isAuthenticated = result.authenticated === true;
        setAuthenticated(isAuthenticated);
        if (isAuthenticated) void loadUsage();
      })
      .catch(() => setAuthenticated(false))
      .finally(() => setAuthLoading(false));
  }, []);

  async function login() {
    setAuthLoading(true);
    setError('');
    try {
      const response = await fetch('/api/ai-research/auth', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: adminSecret }),
      });
      const responseText = await response.text();
      let result: { success?: boolean; error?: string } = {};
      try {
        result = responseText ? JSON.parse(responseText) : {};
      } catch {
        throw new Error(`서버 응답을 해석하지 못했습니다. (HTTP ${response.status})`);
      }

      if (!response.ok || result.success !== true) {
        const detail = result.error || '서버에서 로그인 요청을 거부했습니다.';
        throw new Error(`${detail} (HTTP ${response.status})`);
      }

      setAuthenticated(true);
      setAdminSecret('');
      setError('');
      setMessage('관리자 인증이 완료되었습니다.');
      void loadUsage();
    } catch (err) {
      setAuthenticated(false);
      setError(
        err instanceof Error
          ? err.message
          : '로그인 요청 중 알 수 없는 오류가 발생했습니다.'
      );
    } finally {
      setAuthLoading(false);
    }
  }

  async function logout() {
    await fetch('/api/ai-research/auth', { method: 'DELETE' });
    setAuthenticated(false); setData(null); setMessage('로그아웃했습니다.');
  }

  async function loadStatus(id = Number(cycleId)) {
    const response = await fetch(
      `/api/ai-research/status?cycleId=${id}`,
      { cache: 'no-store' }
    );

    const result = await response.json();

    if (!response.ok) {
      throw new Error(result.error || '상태 조회에 실패했습니다.');
    }

    setData(result);
    return result as ResearchStatus;
  }

  async function runOneStep(id: number) {
    const response = await fetch('/api/ai-research/orchestrate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ cycleId: id }),
    });

    const result = await response.json();

    if (!response.ok) {
      throw new Error(result.error || '연구 단계 실행에 실패했습니다.');
    }

    return result;
  }

  async function runResearch() {
    const id = Number(cycleId);

    if (!Number.isInteger(id) || id <= 0) {
      setError('올바른 연구 번호를 입력해 주세요.');
      return;
    }

    stopRequested.current = false;
    setAutoRunning(true);
    setLoading(true);
    setError('');
    setMessage('연구 상태를 확인하고 있습니다.');

    try {
      let status = await loadStatus(id);

      if (
        status.progress.runStatus === 'COMPLETED' ||
        status.cycle.status === 'COMPLETED'
      ) {
        setMessage('이 연구는 이미 완료되었습니다.');
        return;
      }

      for (let step = 1; step <= MAX_CALLS; step++) {
        if (stopRequested.current) {
          setMessage('사용자 요청으로 반복 실행을 중지했습니다.');
          break;
        }

        setMessage(
          `연구 진행 중... (${step}/${MAX_CALLS} 단계 호출)`
        );

        const result = await runOneStep(id);

        if (result.message) {
          setMessage(String(result.message));
        }

        status = await loadStatus(id);
        await loadUsage();

        if (
          status.progress.runStatus === 'COMPLETED' ||
          status.cycle.status === 'COMPLETED'
        ) {
          setMessage('최대 2세대 연구가 완료되었습니다.');
          break;
        }

        if (
          status.progress.runStatus === 'FAILED' ||
          status.progress.runStatus === 'PAUSED'
        ) {
          setMessage(
            status.error ||
            '연구가 일시 중지되었거나 실패했습니다. 오류 내용을 확인해 주세요.'
          );
          break;
        }

        if (stopRequested.current) {
          setMessage('사용자 요청으로 반복 실행을 중지했습니다.');
          break;
        }

        if (step === MAX_CALLS) {
          setMessage(
            '최대 호출 횟수에 도달했습니다. 상태를 확인하고 다시 실행해 주세요.'
          );
          break;
        }

        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : '연구 실행 중 오류가 발생했습니다.'
      );

      try {
        await loadStatus(id);
      } catch {
        // 상태 조회도 실패한 경우 기존 오류 메시지를 유지합니다.
      }
    } finally {
      // Refresh usage even when the research request fails, so failed Gemini
      // attempts are visible in the dashboard immediately.
      await loadUsage();
      setAutoRunning(false);
      setLoading(false);
    }
  }

  function stopResearch() {
    stopRequested.current = true;
    setMessage(
      '중지 요청을 전달했습니다. 현재 진행 중인 서버 작업이 끝나면 반복 실행을 멈춥니다.'
    );
  }

  async function runFinalTest() {
    const id = Number(cycleId);
    if (!Number.isInteger(id) || id <= 0) { setError('올바른 연구 번호를 입력해 주세요.'); return; }
    setLoading(true); setError(''); setMessage('독립 TEST 평가를 시작합니다.');
    try {
      let batch = 0;
      let hasMore = true;
      while (hasMore) {
        batch += 1;
        const response = await fetch('/api/ai-research/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cycleId: id }) });
        const result = await response.json();
        if (!response.ok || result.success !== true) throw new Error(result.error || '최종 TEST 평가에 실패했습니다.');
        hasMore = result.hasMore === true;
        setMessage(`독립 TEST 평가 진행 중... ${batch}번째 묶음 / 이번 묶음 ${result.summary?.evaluated ?? 0}개 처리`);
        if (batch >= 100) throw new Error('안전 제한으로 100개 묶음 이후 중지했습니다. 상태를 확인한 뒤 다시 실행해 주세요.');
      }
      setMessage('독립 TEST 평가가 모두 완료되었습니다. 이제 최종 전략을 선정할 수 있습니다.');
      await loadStatus(id);
    } catch (err) { setError(err instanceof Error ? err.message : '최종 TEST 평가 중 오류가 발생했습니다.'); }
    finally { setLoading(false); }
  }

  async function selectStrategy() {
    const id = Number(cycleId);

    if (!Number.isInteger(id) || id <= 0) {
      setError('올바른 연구 번호를 입력해 주세요.');
      return;
    }

    setLoading(true);
    setError('');
    setMessage('');

    try {
      const response = await fetch(
        `/api/ai-research/select?cycleId=${id}`,
        { cache: 'no-store' }
      );

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || '전략 선정에 실패했습니다.');
      }

      if (result.status === 'WAIT') {
        setMessage(result.message);
      } else {
        const selected = result.selectedStrategy;

        setMessage(
          `${result.message}\n선정 전략: ${selected.strategyName}\n수익률: ${selected.totalReturnPct}%\n수익 팩터: ${selected.profitFactor}\n최대 낙폭: ${selected.maxDrawdownPct}%`
        );
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : '최종 전략 선정 중 오류가 발생했습니다.'
      );
    } finally {
      setLoading(false);
    }
  }

  const statusLabel: Record<string, string> = {
    CREATED: '생성됨',
    RUNNING: '진행 중',
    PAUSED: '일시 중지',
    COMPLETED: '완료',
    FAILED: '실패',
    PASSED: '통과',
    REJECTED: '탈락',
    GENERATED: '생성됨',
    GENERATE: '전략 생성',
    EVALUATE: '전략 평가',
    INITIALIZE: '초기화',
    NOT_STARTED: '시작 전',
  };

  function label(value: string) {
    return statusLabel[value] || value || '-';
  }

  return (
    <main className="mx-auto max-w-5xl space-y-6 p-6">
      <div>
        <h1 className="text-3xl font-bold">AI 전략 연구소</h1>
        <p className="mt-2 text-sm text-gray-500">
          AI 전략 생성, 백테스트 및 독립 검증 시스템
        </p>
      </div>

      <section className="rounded-xl border p-5">
        <h2 className="mb-3 text-lg font-semibold">관리자 인증</h2>
        {authenticated ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-green-700">관리자 인증 완료 · 세션은 8시간 유지됩니다.</p>
            <button onClick={logout} className="rounded-lg border px-4 py-2">로그아웃</button>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-gray-500">Vercel 환경변수 HISTORY_IMPORT_SECRET에 등록한 관리자 비밀키를 입력하세요. 키는 브라우저에 저장하지 않습니다.</p>
            <input type="password" value={adminSecret} onChange={(event) => setAdminSecret(event.target.value)} autoComplete="off" placeholder="관리자 비밀키" className="w-full rounded-lg border px-3 py-2" disabled={authLoading} />
            <button onClick={login} disabled={authLoading || !adminSecret.trim()} className="rounded-lg bg-blue-600 px-4 py-2 text-white disabled:opacity-50">{authLoading ? '인증 확인 중...' : '로그인'}</button>
            {error && (
              <p className="whitespace-pre-wrap rounded-lg bg-red-50 p-3 text-sm text-red-700">
                {error}
              </p>
            )}
          </div>
        )}
      </section>

      {authenticated && <section className="rounded-xl border p-5">
        <h2 className="mb-3 text-lg font-semibold">연구 제어</h2>

        <label className="mb-2 block text-sm text-gray-600">
          연구 번호
        </label>

        <input
          type="number"
          min="1"
          value={cycleId}
          disabled={autoRunning}
          onChange={(event) => setCycleId(event.target.value)}
          className="mb-4 w-full rounded-lg border px-3 py-2"
        />

        <div className="flex flex-wrap gap-3">
          <button
            onClick={() => {
              setLoading(true);
              setError('');
              loadStatus()
                .catch((err) => {
                  setError(
                    err instanceof Error
                      ? err.message
                      : '상태 조회에 실패했습니다.'
                  );
                })
                .finally(() => setLoading(false));
            }}
            disabled={loading}
            className="rounded-lg border px-4 py-2 disabled:opacity-50"
          >
            상태 조회
          </button>

          <button
            onClick={runResearch}
            disabled={loading}
            className="rounded-lg bg-blue-600 px-4 py-2 font-medium text-white disabled:opacity-50"
          >
            {autoRunning ? '연구 진행 중...' : '2세대 자동 연구 시작'}
          </button>

          {autoRunning && (
            <button
              onClick={stopResearch}
              className="rounded-lg border border-red-600 px-4 py-2 text-red-700"
            >
              반복 실행 중지
            </button>
          )}

          <button
            onClick={runFinalTest}
            disabled={loading || autoRunning}
            className="rounded-lg border border-purple-600 px-4 py-2 text-purple-700 disabled:opacity-50"
          >
            독립 TEST 실행
          </button>

          <button
            onClick={selectStrategy}
            disabled={loading || autoRunning}
            className="rounded-lg border border-green-600 px-4 py-2 text-green-700 disabled:opacity-50"
          >
            최종 전략 선정
          </button>
        </div>

        {message && (
          <p className="mt-4 whitespace-pre-wrap rounded-lg bg-gray-100 p-3 text-sm">
            {message}
          </p>
        )}

        {error && (
          <p className="mt-4 whitespace-pre-wrap text-sm text-red-600">
            {error}
          </p>
        )}
      </section>}

      {authenticated && (
        <section className="rounded-xl border p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-semibold">Gemini API 사용량 · 최근 24시간</h2>
            <button onClick={loadUsage} className="rounded-lg border px-3 py-1.5 text-sm">새로고침</button>
          </div>
          {usage ? (
            <>
              <div className="grid gap-3 sm:grid-cols-4">
                <div className="rounded-lg bg-gray-100 p-3">
                  <p className="text-xs text-gray-500">요청 사용량</p>
                  <p className="mt-1 text-xl font-bold">{usage.totalRequests} / {usage.limit}</p>
                </div>
                <div className="rounded-lg bg-gray-100 p-3">
                  <p className="text-xs text-gray-500">남은 요청</p>
                  <p className="mt-1 text-xl font-bold">{usage.remainingRequests}회</p>
                </div>
                <div className="rounded-lg bg-gray-100 p-3">
                  <p className="text-xs text-gray-500">성공 / 실패</p>
                  <p className="mt-1 text-xl font-bold">{usage.successfulRequests} / {usage.failedRequests}</p>
                </div>
                <div className="rounded-lg bg-gray-100 p-3">
                  <p className="text-xs text-gray-500">503 오류</p>
                  <p className="mt-1 text-xl font-bold">{usage.errors503}회</p>
                </div>
              </div>
              <p className="mt-3 text-sm text-gray-600">
                입력 {usage.promptTokens.toLocaleString()} · 출력 {usage.outputTokens.toLocaleString()} · 합계 {usage.totalTokens.toLocaleString()} 토큰
              </p>
              <p className="mt-1 text-xs text-gray-500">
                연구소 자체 제한은 최근 24시간 12회이며, 재시도 요청도 각각 계산합니다. Google의 실제 한도와는 별도로 집계됩니다.
              </p>
            </>
          ) : (
            <p className="text-sm text-gray-500">사용량 기록이 아직 없거나 조회되지 않았습니다.</p>
          )}
          {usageError && <p className="mt-2 text-sm text-red-600">{usageError}</p>}
        </section>
      )}

      {authenticated && data && (
        <>
          <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border p-4">
              <p className="text-sm text-gray-500">연구 상태</p>
              <p className="mt-2 text-xl font-bold">
                {label(data.progress.runStatus)}
              </p>
            </div>

            <div className="rounded-xl border p-4">
              <p className="text-sm text-gray-500">현재 세대</p>
              <p className="mt-2 text-xl font-bold">
                {data.progress.currentGeneration} / {data.progress.maxGenerations}
              </p>
            </div>

            <div className="rounded-xl border p-4">
              <p className="text-sm text-gray-500">현재 단계</p>
              <p className="mt-2 text-xl font-bold">
                {label(data.progress.currentStep)}
              </p>
            </div>

            <div className="rounded-xl border p-4">
              <p className="text-sm text-gray-500">전체 전략</p>
              <p className="mt-2 text-xl font-bold">
                {data.candidates.total}개
              </p>
            </div>
          </section>

          <section className="rounded-xl border p-5">
            <h2 className="mb-4 text-lg font-semibold">전략 현황</h2>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {Object.entries(data.candidates.byStatus).map(
                ([status, count]) => (
                  <div key={status} className="rounded-lg bg-gray-100 p-4">
                    <p className="text-sm text-gray-600">{label(status)}</p>
                    <p className="mt-1 text-2xl font-bold">{count}개</p>
                  </div>
                )
              )}
            </div>
          </section>

          <section className="rounded-xl border p-5">
            <h2 className="mb-4 text-lg font-semibold">검증 결과</h2>

            {data.evaluations.length === 0 ? (
              <p className="text-sm text-gray-500">
                아직 검증 결과가 없습니다.
              </p>
            ) : (
              <div className="space-y-3">
                {data.evaluations.map((item, index) => (
                  <div
                    key={`${item.evaluation_stage}-${item.dataset_role}-${index}`}
                    className="flex flex-wrap justify-between gap-3 border-b pb-3"
                  >
                    <div>
                      <p className="font-medium">{item.evaluation_stage}</p>
                      <p className="text-sm text-gray-500">
                        데이터: {item.dataset_role}
                      </p>
                    </div>

                    <div className="text-right text-sm">
                      <p>전체 {item.total}건</p>
                      <p className="text-green-700">통과 {item.passed}건</p>
                      <p className="text-red-600">탈락 {item.failed}건</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {data.error && (
            <section className="rounded-xl border border-red-300 p-5">
              <h2 className="font-semibold text-red-600">최근 오류</h2>
              <p className="mt-2 whitespace-pre-wrap text-sm">
                {data.error}
              </p>
            </section>
          )}

          <p className="text-xs text-gray-500">
            연구 번호: {data.cycle.id} · 사이클 상태: {label(data.cycle.status)}
          </p>
        </>
      )}
    </main>
  );
}
