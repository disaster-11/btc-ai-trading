'use client';

import { Fragment, useEffect, useState } from 'react';

type MetricSet = {
  returnPct: number | null;
  mddPct: number | null;
  profitFactor: number | null;
  trades: number | null;
};

type Candidate = {
  candidateNumber: number;
  id: string;
  name: string;
  generation: number;
  strategyType: string;
  status: string;
  hypothesis: string | null;
  parameters: Record<string, unknown>;
  entryRules: Record<string, unknown>;
  exitRules: Record<string, unknown>;
  original: {
    train: MetricSet;
    validation: MetricSet;
  };
};

type Payload = {
  success: boolean;
  cycle?: { id: number; instrument: string; timeframe: string; status: string };
  candidates?: Candidate[];
  note?: string;
  error?: string;
};

function metric(value: number | null, digits = 2) {
  return value === null || !Number.isFinite(value) ? '-' : value.toFixed(digits);
}

export default function B1ResearchPage() {
  const [cycleId, setCycleId] = useState('1');
  const [payload, setPayload] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [expandedCandidate, setExpandedCandidate] = useState<string | null>(null);
  const [testLoading, setTestLoading] = useState(false);
  const [testResult, setTestResult] = useState<Record<string, any> | null>(null);
  const [testError, setTestError] = useState('');
  const [authenticated, setAuthenticated] = useState(false);
  const [authLoading, setAuthLoading] = useState(true);
  const [adminSecret, setAdminSecret] = useState('');

  async function login() {
    setAuthLoading(true);
    setError('');
    try {
      const response = await fetch('/api/ai-research/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: adminSecret }),
      });
      const result = await response.json();
      if (!response.ok || result.success !== true) {
        throw new Error(result.error || '관리자 인증에 실패했습니다.');
      }
      setAuthenticated(true);
      setAdminSecret('');
      await loadCandidates();
    } catch (err) {
      setError(err instanceof Error ? err.message : '관리자 인증에 실패했습니다.');
    } finally {
      setAuthLoading(false);
    }
  }

  async function logout() {
    await fetch('/api/ai-research/auth', { method: 'DELETE' });
    setAuthenticated(false);
    setPayload(null);
    setTestResult(null);
  }

  async function runIndependentTest() {
    setTestLoading(true);
    setTestError('');
    setTestResult(null);
    try {
      const response = await fetch('/api/ai-research/b1/test?cycleId=' + encodeURIComponent(cycleId), { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok || data.success !== true) throw new Error(data.error || '독립 TEST에 실패했습니다.');
      setTestResult(data);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : '독립 TEST에 실패했습니다.');
    } finally {
      setTestLoading(false);
    }
  }

  async function loadCandidates() {
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/ai-research/b1?cycleId=' + encodeURIComponent(cycleId), {
        cache: 'no-store',
      });
      const data = await response.json();
      if (!response.ok || data.success !== true) {
        throw new Error(data.error || '후보 조회에 실패했습니다.');
      }
      setPayload(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '후보 조회에 실패했습니다.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetch('/api/ai-research/auth', { cache: 'no-store' })
      .then((response) => response.json())
      .then((result) => {
        const isAuthenticated = result.authenticated === true;
        setAuthenticated(isAuthenticated);
        if (isAuthenticated) void loadCandidates();
      })
      .catch(() => setAuthenticated(false))
      .finally(() => setAuthLoading(false));
  }, []);

  return (
    <main className="mx-auto max-w-6xl space-y-6 p-6">
      <div>
        <h1 className="text-2xl font-bold">B1 독립 전략 검증 준비</h1>
        <p className="mt-2 text-sm text-gray-500">
          기존 후보와 평가 기록을 읽기만 하며, Gemini 호출이나 DB 변경은 하지 않습니다.
        </p>
      </div>

      <section className="rounded-xl border p-5 space-y-3">
        <h2 className="font-semibold">관리자 인증</h2>
        {authenticated ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-green-700">관리자 인증 완료 · 세션은 8시간 유지됩니다.</p>
            <button type="button" onClick={logout} className="rounded-lg border px-4 py-2">로그아웃</button>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-gray-500">운영 AI 전략 연구소와 동일한 관리자 비밀키로 인증하세요. 키는 브라우저에 저장하지 않습니다.</p>
            <input
              type="password"
              value={adminSecret}
              onChange={(event) => setAdminSecret(event.target.value)}
              autoComplete="off"
              placeholder="관리자 비밀키"
              className="w-full rounded-lg border px-3 py-2"
              disabled={authLoading}
            />
            <button
              type="button"
              onClick={login}
              disabled={authLoading || !adminSecret.trim()}
              className="rounded-lg bg-blue-600 px-4 py-2 text-white disabled:opacity-50"
            >
              {authLoading ? '인증 확인 중...' : '로그인'}
            </button>
          </div>
        )}
      </section>

      {authenticated && <section className="rounded-xl border p-5 space-y-3">
        <label className="block text-sm text-gray-600">연구 번호</label>
        <div className="flex flex-wrap gap-3">
          <input
            type="number"
            min="1"
            value={cycleId}
            onChange={(event) => setCycleId(event.target.value)}
            className="w-40 rounded-lg border px-3 py-2"
          />
          <button
            onClick={loadCandidates}
            disabled={loading || !/^[1-9]\d*$/.test(cycleId)}
            className="rounded-lg border px-4 py-2 disabled:opacity-50"
          >
            {loading ? '조회 중...' : '후보 목록 조회'}
          </button>
        </div>
        {payload?.cycle && (
          <p className="text-sm text-gray-600">
            연구 {payload.cycle.id} · {payload.cycle.instrument} · {payload.cycle.timeframe} · {payload.candidates?.length ?? 0}개 후보
          </p>
        )}
      </section>}

      {error && <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}

      {authenticated && payload?.candidates && (
        <section className="rounded-xl border p-5">
          <h2 className="mb-4 text-lg font-semibold">기존 후보 목록</h2>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-sm">
              <thead>
                <tr className="border-b text-left text-gray-500">
                  <th className="p-2">번호</th>
                  <th className="p-2">후보 ID</th>
                  <th className="p-2">전략명</th>
                  <th className="p-2">세대</th>
                  <th className="p-2">상태</th>
                  <th className="p-2">TRAIN 수익률</th>
                  <th className="p-2">TRAIN PF</th>
                  <th className="p-2">VALIDATION 수익률</th>
                  <th className="p-2">VALIDATION PF</th>
                  <th className="p-2">상세</th>
                </tr>
              </thead>
              <tbody>
                {payload.candidates.map((candidate) => (
                  <Fragment key={candidate.id}>
                  <tr className={candidate.candidateNumber === 11 ? 'border-b bg-amber-50' : 'border-b'}>
                    <td className="p-2">{candidate.candidateNumber}</td>
                    <td className="p-2 font-mono">{candidate.id}</td>
                    <td className="p-2">
                      <div className="font-medium">{candidate.name}</div>
                      <div className="text-xs text-gray-500">{candidate.strategyType}</div>
                    </td>
                    <td className="p-2">{candidate.generation}</td>
                    <td className="p-2">{candidate.status}</td>
                    <td className="p-2 tabular-nums">{metric(candidate.original.train.returnPct)}%</td>
                    <td className="p-2 tabular-nums">{metric(candidate.original.train.profitFactor)}</td>
                    <td className="p-2 tabular-nums">{metric(candidate.original.validation.returnPct)}%</td>
                    <td className="p-2 tabular-nums">{metric(candidate.original.validation.profitFactor)}</td>
                    <td className="p-2">
                      <button
                        type="button"
                        onClick={() => setExpandedCandidate((current) => current === candidate.id ? null : candidate.id)}
                        className="rounded-md border px-3 py-1 text-xs"
                      >
                        {expandedCandidate === candidate.id ? '규칙 닫기' : '규칙 보기'}
                      </button>
                    </td>
                  </tr>
                  {expandedCandidate === candidate.id && (
                    <tr className="border-b bg-slate-50">
                      <td colSpan={10} className="p-4">
                        <div className="space-y-3">
                          <div>
                            <h3 className="font-semibold">전략 가설</h3>
                            <p className="mt-1 whitespace-pre-wrap text-sm">{candidate.hypothesis || '저장된 가설 없음'}</p>
                          </div>
                          <div className="grid gap-3 md:grid-cols-3">
                            <div>
                              <h3 className="mb-1 font-semibold">매개변수</h3>
                              <pre className="overflow-x-auto rounded-lg bg-white p-3 text-xs">{JSON.stringify(candidate.parameters, null, 2)}</pre>
                            </div>
                            <div>
                              <h3 className="mb-1 font-semibold">진입 규칙</h3>
                              <pre className="overflow-x-auto rounded-lg bg-white p-3 text-xs">{JSON.stringify(candidate.entryRules, null, 2)}</pre>
                            </div>
                            <div>
                              <h3 className="mb-1 font-semibold">청산 규칙</h3>
                              <pre className="overflow-x-auto rounded-lg bg-white p-3 text-xs">{JSON.stringify(candidate.exitRules, null, 2)}</pre>
                            </div>
                          </div>
                          <div className="grid gap-2 text-xs text-gray-600 sm:grid-cols-4">
                            <p>TRAIN MDD: {metric(candidate.original.train.mddPct)}%</p>
                            <p>TRAIN 거래 수: {candidate.original.train.trades ?? '-'}</p>
                            <p>VALIDATION MDD: {metric(candidate.original.validation.mddPct)}%</p>
                            <p>VALIDATION 거래 수: {candidate.original.validation.trades ?? '-'}</p>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-4 text-xs text-gray-500">
            {payload.note}
          </p>
        </section>
      )}

      {authenticated && <section className="rounded-xl border p-5 space-y-3">
        <div>
          <h2 className="text-lg font-semibold">B1 독립 TEST 실행</h2>
          <p className="mt-1 text-sm text-gray-500">후보 11번의 고정된 B1 규칙으로 마지막 20% 데이터만 계산합니다. DB 기록이나 후보 상태는 변경하지 않습니다.</p>
        </div>
        <button type="button" onClick={runIndependentTest} disabled={testLoading || !/^[1-9]\d*$/.test(cycleId)} className="rounded-lg border px-4 py-2 disabled:opacity-50">
          {testLoading ? '독립 TEST 계산 중...' : '후보 11번 독립 TEST 실행'}
        </button>
        {testError && <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{testError}</p>}
        {testResult && (
          <div className="space-y-3">
            <p className="text-sm text-gray-600">{testResult.candidate.name} · {testResult.dataset.testCandles.toLocaleString()}개 TEST 캔들 · 읽기 전용</p>
            <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
              <div className="rounded-lg bg-slate-50 p-3"><div className="text-xs text-gray-500">수익률</div><div className="text-lg font-semibold">{metric(testResult.metrics.totalReturnPct)}%</div></div>
              <div className="rounded-lg bg-slate-50 p-3"><div className="text-xs text-gray-500">PF</div><div className="text-lg font-semibold">{metric(testResult.metrics.profitFactor, 3)}</div></div>
              <div className="rounded-lg bg-slate-50 p-3"><div className="text-xs text-gray-500">MDD</div><div className="text-lg font-semibold">{metric(testResult.metrics.maxDrawdownPct)}%</div></div>
              <div className="rounded-lg bg-slate-50 p-3"><div className="text-xs text-gray-500">승률</div><div className="text-lg font-semibold">{metric(testResult.metrics.winRate)}%</div></div>
              <div className="rounded-lg bg-slate-50 p-3"><div className="text-xs text-gray-500">거래 수</div><div className="text-lg font-semibold">{testResult.metrics.totalTrades}</div></div>
            </div>
            <div className="grid gap-2 text-sm sm:grid-cols-2">
              <p>초기 자본: {metric(testResult.config.initialCapital, 0)} USDT</p>
              <p>최종 자본: {metric(testResult.metrics.finalCapital)} USDT</p>
              <p>수수료 합계: {metric(testResult.metrics.totalFees, 4)} USDT</p>
              <p>슬리피지 비용: {metric(testResult.metrics.totalSlippageCost, 4)} USDT</p>
            </div>
            <div><h3 className="font-semibold text-sm">청산 사유별 거래 수</h3><pre className="mt-1 overflow-x-auto rounded-lg bg-slate-50 p-3 text-xs">{JSON.stringify(testResult.exitReasons, null, 2)}</pre></div>
            {testResult.diagnostics && (
              <div className="space-y-4 border-t pt-4">
                <div>
                  <h3 className="font-semibold">진입 당시 시장 국면별 성과</h3>
                  <p className="text-xs text-gray-500">진입 직전 신호 확정 1시간봉의 지표로 분류했어. 전략 규칙을 바꾸거나 재최적화하지 않는 사후 분석이야.</p>
                  <div className="mt-2 overflow-x-auto">
                    <table className="min-w-full text-sm">
                      <thead><tr className="border-b text-left"><th className="p-2">국면</th><th className="p-2">거래</th><th className="p-2">승률</th><th className="p-2">PF</th><th className="p-2">순손익</th><th className="p-2">평균 거래%</th></tr></thead>
                      <tbody>{testResult.diagnostics.byRegime.map((g: any) => <tr key={g.label} className="border-b"><td className="p-2">{g.label}</td><td className="p-2">{g.trades}</td><td className="p-2">{metric(g.winRatePct)}%</td><td className="p-2">{metric(g.profitFactor, 3)}</td><td className="p-2">{metric(g.netPnl, 2)}</td><td className="p-2">{metric(g.averageTradePct)}%</td></tr>)}</tbody>
                    </table>
                  </div>
                </div>
                <div>
                  <h3 className="font-semibold text-sm">청산 사유별 실제 성과</h3>
                  <div className="mt-1 overflow-x-auto"><table className="min-w-full text-xs"><thead><tr className="border-b text-left"><th className="p-2">청산 사유</th><th className="p-2">거래</th><th className="p-2">승률</th><th className="p-2">PF</th><th className="p-2">순손익</th><th className="p-2">첫 봉 평균 종가%</th></tr></thead><tbody>{testResult.diagnostics.byExitReason.map((g: any) => <tr key={g.label} className="border-b"><td className="p-2">{g.label}</td><td className="p-2">{g.trades}</td><td className="p-2">{metric(g.winRatePct)}%</td><td className="p-2">{metric(g.profitFactor, 3)}</td><td className="p-2">{metric(g.netPnl, 2)}</td><td className="p-2">{metric(g.averageFirstBarClosePct)}%</td></tr>)}</tbody></table></div>
                </div>
                <div className="grid gap-4 lg:grid-cols-2">
                  <div>
                    <h3 className="font-semibold text-sm">RSI 구간별</h3>
                    <div className="mt-1 overflow-x-auto"><table className="min-w-full text-xs"><thead><tr className="border-b text-left"><th className="p-2">RSI</th><th className="p-2">거래</th><th className="p-2">승률</th><th className="p-2">PF</th><th className="p-2">순손익</th></tr></thead><tbody>{testResult.diagnostics.byRsi.map((g: any) => <tr key={g.label} className="border-b"><td className="p-2">{g.label}</td><td className="p-2">{g.trades}</td><td className="p-2">{metric(g.winRatePct)}%</td><td className="p-2">{metric(g.profitFactor, 3)}</td><td className="p-2">{metric(g.netPnl, 2)}</td></tr>)}</tbody></table></div>
                  </div>
                  <div>
                    <h3 className="font-semibold text-sm">거래량 구간별</h3>
                    <div className="mt-1 overflow-x-auto"><table className="min-w-full text-xs"><thead><tr className="border-b text-left"><th className="p-2">거래량</th><th className="p-2">거래</th><th className="p-2">승률</th><th className="p-2">PF</th><th className="p-2">순손익</th></tr></thead><tbody>{testResult.diagnostics.byVolume.map((g: any) => <tr key={g.label} className="border-b"><td className="p-2">{g.label}</td><td className="p-2">{g.trades}</td><td className="p-2">{metric(g.winRatePct)}%</td><td className="p-2">{metric(g.profitFactor, 3)}</td><td className="p-2">{metric(g.netPnl, 2)}</td></tr>)}</tbody></table></div>
                  </div>
                </div>
                <details className="rounded-lg border p-3">
                  <summary className="cursor-pointer text-sm font-semibold">개별 거래 {testResult.diagnostics.trades.length}건 보기</summary>
                  <div className="mt-3 overflow-x-auto">
                    <table className="min-w-full text-xs">
                      <thead><tr className="border-b text-left"><th className="p-2">#</th><th className="p-2">진입 시각(KST)</th><th className="p-2">시장 국면</th><th className="p-2">RSI</th><th className="p-2">거래량/평균</th><th className="p-2">첫 봉 고가%</th><th className="p-2">첫 봉 종가%</th><th className="p-2">청산</th><th className="p-2">손익 USDT</th><th className="p-2">손익%</th><th className="p-2">보유 봉</th></tr></thead>
                      <tbody>{testResult.diagnostics.trades.map((t: any) => <tr key={t.tradeNumber} className="border-b"><td className="p-2">{t.tradeNumber}</td><td className="p-2 whitespace-nowrap">{new Date(t.entryTime).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}</td><td className="p-2 whitespace-nowrap">{t.regime}</td><td className="p-2">{metric(t.signalRsi, 1)}</td><td className="p-2">{t.signalVolumeRatio === null ? '-' : metric(t.signalVolumeRatio, 2) + 'x'}</td><td className="p-2">{metric(t.firstBarHighPct)}%</td><td className="p-2">{metric(t.firstBarClosePct)}%</td><td className="p-2 whitespace-nowrap">{t.exitReason}</td><td className="p-2">{metric(t.netPnl, 2)}</td><td className="p-2">{metric(t.pnlPct)}%</td><td className="p-2">{t.holdingBars}</td></tr>)}</tbody>
                    </table>
                  </div>
                </details>
              </div>
            )}
            <p className="text-xs text-gray-500">{testResult.note}</p>
          </div>
        )}
      </section>}

      <p className="text-sm text-gray-500">
        이 페이지는 기존 후보와 평가 기록을 읽기만 합니다. Gemini 호출, 후보 상태 변경, DB 기록 변경은 수행하지 않습니다.
      </p>
    </main>
  );
}
