'use client';

import { Fragment, useEffect, useStat      <section className="rounded-xl border p-5 space-y-3">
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
            <p className="text-xs text-gray-500">{testResult.note}</p>
          </div>
        )}
      </section>

e } from 'react';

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
    void loadCandidates();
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
      </section>

      {error && <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}

      {payload?.candidates && (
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

      <p className="text-sm text-gray-500">
        다음 단계는 11번 후보의 실제 진입·청산 규칙과 저장된 기존 성과가 앞서 분석한 전략 11과 일치하는지 확인한 뒤 진행합니다.
      </p>
    </main>
  );
}
