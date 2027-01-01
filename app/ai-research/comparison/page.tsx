
'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

type Metrics = {
  totalReturnPct: number | null;
  maxDrawdownPct: number | null;
  winRate: number | null;
  profitFactor: number | null;
  totalTrades: number | null;
  totalFees: number | null;
  slippageCost: number | null;
};

type Evaluation = {
  evaluationStage: string;
  datasetRole: string;
  startTime: string;
  endTime: string;
  metrics: Metrics;
  passed: boolean | null;
  rejectionReason: string | null;
  isCurrentConfig: boolean;
  evaluatedAt: string;
};

type Candidate = {
  candidateId: string;
  strategyName: string;
  strategyType: string;
  hypothesis: string | null;
  status: string;
  rejectionReason: string | null;
  evaluations: Evaluation[];
};

type ApiResponse = {
  success: boolean;
  message?: string;
  error?: string;
  cycle?: {
    id: string;
    name: string | null;
    instrument: string;
    timeframe: string;
    status: string;
    candidateCount: number;
    completedCandidates: number;
  };
  summary?: {
    totalCandidates: number;
    passed: number;
    rejected: number;
    pending: number;
    testEvaluated?: number;
    testPassed?: number;
  };
  candidates?: Candidate[];
  warnings?: string[];
};

type SortKey =
  | 'return'
  | 'profitFactor'
  | 'drawdown'
  | 'winRate'
  | 'trades';

type DatasetRole = 'TRAIN' | 'VALIDATION' | 'TEST';

function formatNumber(value: number | null, digits = 2) {
  if (value === null || !Number.isFinite(value)) {
    return '-';
  }

  return value.toFixed(digits);
}

function getEvaluation(
  candidate: Candidate,
  role: DatasetRole,
) {
  return candidate.evaluations
    .filter((evaluation) => evaluation.datasetRole === role && (role !== 'TEST' || evaluation.isCurrentConfig))
    .sort((a, b) => Date.parse(b.evaluatedAt) - Date.parse(a.evaluatedAt))[0];
}

function getSortValue(
  candidate: Candidate,
  sortKey: SortKey,
) {
  const validation = getEvaluation(candidate, 'VALIDATION');
  const train = getEvaluation(candidate, 'TRAIN');
  const metrics = validation?.metrics ?? train?.metrics;

  if (!metrics) {
    return Number.NEGATIVE_INFINITY;
  }

  switch (sortKey) {
    case 'return':
      return metrics.totalReturnPct ?? Number.NEGATIVE_INFINITY;

    case 'profitFactor':
      return metrics.profitFactor ?? Number.NEGATIVE_INFINITY;

    case 'drawdown':
      return metrics.maxDrawdownPct === null
        ? Number.NEGATIVE_INFINITY
        : -Math.abs(metrics.maxDrawdownPct);

    case 'winRate':
      return metrics.winRate ?? Number.NEGATIVE_INFINITY;

    case 'trades':
      return metrics.totalTrades ?? Number.NEGATIVE_INFINITY;

    default:
      return Number.NEGATIVE_INFINITY;
  }
}

function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    PASSED: 'bg-green-100 text-green-700',
    REJECTED: 'bg-red-100 text-red-700',
    GENERATED: 'bg-blue-100 text-blue-700',
    RUNNING: 'bg-yellow-100 text-yellow-700',
  };

  const labels: Record<string, string> = {
    PASSED: '통과',
    REJECTED: '탈락',
    GENERATED: '대기',
    RUNNING: '진행 중',
  };

  return (
    <span
      className={`inline-flex rounded-full px-3 py-1 text-xs font-bold ${
        styles[status] ?? 'bg-gray-100 text-gray-700'
      }`}
    >
      {labels[status] ?? status}
    </span>
  );
}

function EvaluationBadge({
  passed,
}: {
  passed: boolean | null;
}) {
  if (passed === true) {
    return <StatusBadge status="PASSED" />;
  }

  if (passed === false) {
    return <StatusBadge status="REJECTED" />;
  }

  return (
    <span className="inline-flex rounded-full bg-gray-100 px-3 py-1 text-xs font-bold text-gray-600">
      미평가
    </span>
  );
}

function MetricCell({
  value,
  suffix = '',
  positiveGood = true,
}: {
  value: number | null;
  suffix?: string;
  positiveGood?: boolean;
}) {
  if (value === null || !Number.isFinite(value)) {
    return <span className="text-gray-400">-</span>;
  }

  const positive = value > 0;
  const color =
    value === 0
      ? 'text-gray-700'
      : positive === positiveGood
        ? 'text-green-700'
        : 'text-red-600';

  return (
    <span className={`font-semibold tabular-nums ${color}`}>
      {formatNumber(value)}
      {suffix}
    </span>
  );
}

export default function StrategyComparisonPage() {
  const [cycleId, setCycleId] = useState('1');
  const [sortKey, setSortKey] = useState<SortKey>('return');
  const [data, setData] = useState<ApiResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const loadComparison = useCallback(async () => {
    if (!/^[1-9]\d*$/.test(cycleId)) {
      setError('연구 사이클 ID를 올바르게 입력해 주세요.');
      return;
    }

    setLoading(true);
    setError('');
    setData(null);

    try {
      const response = await fetch(
        `/api/ai-research/comparison?cycleId=${encodeURIComponent(cycleId)}`,
        {
          method: 'GET',
          cache: 'no-store',
        },
      );

      const result = (await response.json()) as ApiResponse;

      if (!response.ok || !result.success) {
        throw new Error(
          result.error ?? `조회에 실패했습니다. (${response.status})`,
        );
      }

      setData(result);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : '전략 비교 데이터를 불러오지 못했습니다.',
      );
    } finally {
      setLoading(false);
    }
  }, [cycleId]);

  useEffect(() => {
    void loadComparison();
  }, [loadComparison]);

  const sortedCandidates = useMemo(() => {
    if (!data?.candidates) {
      return [];
    }

    return [...data.candidates].sort(
      (a, b) =>
        getSortValue(b, sortKey) - getSortValue(a, sortKey),
    );
  }, [data, sortKey]);

  const bestCandidate = useMemo(() => {
    const passed = sortedCandidates
      .filter((candidate) => candidate.status === 'PASSED' && getEvaluation(candidate, 'TEST')?.passed === true)
      .sort((a, b) => {
        const aMetrics = getEvaluation(a, 'TEST')?.metrics;
        const bMetrics = getEvaluation(b, 'TEST')?.metrics;
        const pfDifference = (bMetrics?.profitFactor ?? -1) - (aMetrics?.profitFactor ?? -1);
        if (pfDifference !== 0) return pfDifference;
        const returnDifference = (bMetrics?.totalReturnPct ?? -Infinity) - (aMetrics?.totalReturnPct ?? -Infinity);
        if (returnDifference !== 0) return returnDifference;
        return Math.abs(aMetrics?.maxDrawdownPct ?? Infinity) - Math.abs(bMetrics?.maxDrawdownPct ?? Infinity);
      });

    return passed[0] ?? null;
  }, [sortedCandidates]);

  const testStats = useMemo(() => {
    const candidates = data?.candidates ?? [];

    const evaluated = candidates.filter(
      (candidate) => getEvaluation(candidate, 'TEST') !== undefined,
    );

    const passed = evaluated.filter(
      (candidate) => getEvaluation(candidate, 'TEST')?.passed === true,
    );

    const rejected = evaluated.filter(
      (candidate) => getEvaluation(candidate, 'TEST')?.passed === false,
    );

    return {
      evaluated: evaluated.length,
      passed: passed.length,
      rejected: rejected.length,
      pending: candidates.length - evaluated.length,
    };
  }, [data]);

  return (
    <main className="mx-auto max-w-7xl space-y-6 p-4 md:p-8">
      <header>
        <p className="text-sm font-semibold uppercase tracking-wider text-blue-600">
          AI Research Workspace
        </p>

        <h1 className="mt-2 text-3xl font-bold">
          AI 전략 성과 비교
        </h1>

        <p className="mt-2 text-sm text-gray-500">
          TRAIN, VALIDATION, FINAL TEST의 독립적인 평가 결과를 비교합니다.
        </p>
      </header>

      <section className="rounded-xl border bg-white p-5 shadow-sm">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
          <div className="flex-1">
            <label
              htmlFor="cycleId"
              className="mb-2 block text-sm font-semibold"
            >
              연구 사이클 ID
            </label>

            <input
              id="cycleId"
              type="number"
              min="1"
              value={cycleId}
              onChange={(event) => setCycleId(event.target.value)}
              className="w-full rounded-lg border px-4 py-3 outline-none focus:border-blue-500"
            />
          </div>

          <button
            type="button"
            onClick={() => void loadComparison()}
            disabled={loading}
            className="rounded-lg bg-blue-600 px-6 py-3 font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {loading ? '조회 중...' : '성과 비교 조회'}
          </button>
        </div>
      </section>

      {loading && (
        <div className="rounded-xl border bg-white p-8 text-center text-gray-500">
          전략 평가 결과를 불러오고 있습니다.
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-300 bg-red-50 p-5">
          <h2 className="font-bold text-red-700">조회 오류</h2>
          <p className="mt-2 break-words text-sm text-red-600">
            {error}
          </p>
        </div>
      )}

      {data?.success && data.cycle && data.summary && (
        <>
          <section className="rounded-xl border bg-white p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-bold">
                  {data.cycle.name || `연구 사이클 ${data.cycle.id}`}
                </h2>

                <p className="mt-1 text-sm text-gray-500">
                  {data.cycle.instrument} · {data.cycle.timeframe}
                </p>
              </div>

              <StatusBadge status={data.cycle.status} />
            </div>
          </section>

          <section className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <SummaryCard
              title="전체 전략"
              value={data.summary.totalCandidates}
              description="등록된 후보"
            />

            <SummaryCard
              title="검증 통과"
              value={data.summary.passed}
              description="TRAIN + VALIDATION 통과"
            />

            <SummaryCard
              title="검증 탈락"
              value={data.summary.rejected}
              description="평가 기준 미달"
            />

            <SummaryCard
              title="검증 대기"
              value={data.summary.pending}
              description="평가 미완료"
            />
          </section>

          <section className="rounded-xl border bg-white p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-bold">
                  최종 TEST 평가 현황
                </h2>

                <p className="mt-1 text-sm text-gray-500">
                  TRAIN과 VALIDATION을 통과한 전략의 미사용 데이터 평가입니다.
                </p>
              </div>

              <span className="rounded-full bg-blue-100 px-3 py-1 text-xs font-bold text-blue-700">
                독립 평가 구간
              </span>
            </div>

            <div className="mt-5 grid grid-cols-2 gap-3 md:grid-cols-4">
              <SummaryCard
                title="TEST 평가 완료"
                value={testStats.evaluated}
                description="최종 평가를 실행한 전략"
              />

              <SummaryCard
                title="TEST 통과"
                value={testStats.passed}
                description="최종 평가 기준 통과"
              />

              <SummaryCard
                title="TEST 탈락"
                value={testStats.rejected}
                description="최종 평가 기준 미달"
              />

              <SummaryCard
                title="TEST 미평가"
                value={testStats.pending}
                description="아직 최종 평가하지 않음"
              />
            </div>

            <p className="mt-4 text-xs leading-5 text-gray-500">
              TEST 통과 여부는 최종 평가 결과이며, 기존 후보의 TRAIN 및 VALIDATION 통과 상태를 변경하지 않습니다.
              TEST 결과를 확인한 뒤 해당 데이터에 맞춰 전략을 수정하면 독립 평가의 의미가 사라집니다.
            </p>
          </section>

          {bestCandidate && (
            <section className="rounded-xl border border-green-300 bg-green-50 p-5">
              <p className="text-sm font-semibold text-green-700">
                TRAIN + VALIDATION 통과 전략 중 비교 우선순위 1위
              </p>

              <h2 className="mt-2 text-xl font-bold text-green-900">
                {bestCandidate.strategyName}
              </h2>

              <p className="mt-1 text-sm text-green-800">
                {bestCandidate.strategyType}
              </p>

              {(() => {
                const evaluation = getEvaluation(
                  bestCandidate,
                  'VALIDATION',
                );

                const metrics = evaluation?.metrics;

                if (!metrics) {
                  return null;
                }

                return (
                  <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4">
                    <BestMetric
                      label="검증 수익률"
                      value={`${formatNumber(metrics.totalReturnPct)}%`}
                    />

                    <BestMetric
                      label="Profit Factor"
                      value={formatNumber(metrics.profitFactor)}
                    />

                    <BestMetric
                      label="최대 낙폭"
                      value={`${formatNumber(metrics.maxDrawdownPct)}%`}
                    />

                    <BestMetric
                      label="거래 횟수"
                      value={formatNumber(metrics.totalTrades, 0)}
                    />
                  </div>
                );
              })()}

              <div className="mt-4 border-t border-green-200 pt-4">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-sm font-semibold text-green-900">
                    최종 TEST 결과
                  </span>

                  <EvaluationBadge
                    passed={
                      getEvaluation(bestCandidate, 'TEST')?.passed ?? null
                    }
                  />
                </div>

                {getEvaluation(bestCandidate, 'TEST') && (
                  <p className="mt-2 text-sm text-green-900">
                    TEST 수익률:{' '}
                    {formatNumber(
                      getEvaluation(bestCandidate, 'TEST')?.metrics.totalReturnPct ?? null,
                    )}%
                    {' · '}
                    PF:{' '}
                    {formatNumber(
                      getEvaluation(bestCandidate, 'TEST')?.metrics.profitFactor ?? null,
                    )}
                    {' · '}
                    MDD:{' '}
                    {formatNumber(
                      getEvaluation(bestCandidate, 'TEST')?.metrics.maxDrawdownPct ?? null,
                    )}%
                  </p>
                )}
              </div>
            </section>
          )}

          <section className="rounded-xl border bg-white p-5 shadow-sm">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-xl font-bold">
                  전략별 성과 비교
                </h2>

                <p className="mt-1 text-sm text-gray-500">
                  각 전략의 TRAIN, VALIDATION, TEST 성과를 나란히 확인합니다.
                  정렬은 VALIDATION 성과를 기준으로 합니다.
                </p>
              </div>

              <select
                value={sortKey}
                onChange={(event) =>
                  setSortKey(event.target.value as SortKey)
                }
                className="rounded-lg border px-3 py-2 text-sm"
                aria-label="정렬 기준"
              >
                <option value="return">검증 수익률 높은 순</option>
                <option value="profitFactor">검증 Profit Factor 높은 순</option>
                <option value="drawdown">검증 낙폭이 낮은 순</option>
                <option value="winRate">검증 승률 높은 순</option>
                <option value="trades">검증 거래 횟수 많은 순</option>
              </select>
            </div>

            <div className="mt-5 overflow-x-auto">
              <table className="w-full min-w-[1250px] border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b bg-gray-50 text-xs text-gray-500">
                    <th className="p-3">전략</th>
                    <th className="p-3">후보 상태</th>
                    <th className="p-3">평가 구간</th>
                    <th className="p-3">평가 결과</th>
                    <th className="p-3">수익률</th>
                    <th className="p-3">승률</th>
                    <th className="p-3">PF</th>
                    <th className="p-3">MDD</th>
                    <th className="p-3">거래</th>
                    <th className="p-3">수수료</th>
                  </tr>
                </thead>

                <tbody>
                  {sortedCandidates.map((candidate) => {
                    const evaluations: DatasetRole[] = [
                      'TRAIN',
                      'VALIDATION',
                      'TEST',
                    ];

                    return evaluations.map((role) => {
                      const evaluation = getEvaluation(candidate, role);
                      const metrics = evaluation?.metrics;

                      return (
                        <tr
                          key={`${candidate.candidateId}-${role}`}
                          className={`border-b last:border-0 hover:bg-gray-50 ${
                            role === 'TEST' ? 'bg-blue-50/40' : ''
                          }`}
                        >
                          <td className="p-3">
                            <p className="font-semibold">
                              {candidate.strategyName}
                            </p>
                            <p className="mt-1 text-xs text-gray-500">
                              ID {candidate.candidateId} · {candidate.strategyType}
                            </p>
                          </td>

                          <td className="p-3">
                            <StatusBadge status={candidate.status} />
                          </td>

                          <td className="p-3 font-semibold">
                            {role}
                          </td>

                          <td className="p-3">
                            <EvaluationBadge
                              passed={evaluation?.passed ?? null}
                            />
                          </td>

                          <td className="p-3">
                            <MetricCell
                              value={metrics?.totalReturnPct ?? null}
                              suffix="%"
                            />
                          </td>

                          <td className="p-3">
                            <MetricCell
                              value={metrics?.winRate ?? null}
                              suffix="%"
                            />
                          </td>

                          <td className="p-3">
                            <MetricCell
                              value={metrics?.profitFactor ?? null}
                            />
                          </td>

                          <td className="p-3">
                            <MetricCell
                              value={metrics?.maxDrawdownPct ?? null}
                              suffix="%"
                              positiveGood={false}
                            />
                          </td>

                          <td className="p-3">
                            {formatNumber(metrics?.totalTrades ?? null, 0)}
                          </td>

                          <td className="p-3">
                            {formatNumber(metrics?.totalFees ?? null)}
                          </td>
                        </tr>
                      );
                    });
                  })}
                </tbody>
              </table>
            </div>

            {sortedCandidates.length === 0 && (
              <p className="py-10 text-center text-gray-500">
                비교할 전략이 없습니다.
              </p>
            )}
          </section>

          <section className="space-y-3">
            <h2 className="text-xl font-bold">전략별 상세 정보</h2>

            {sortedCandidates.map((candidate) => (
              <details
                key={candidate.candidateId}
                className="rounded-xl border bg-white p-5 shadow-sm"
              >
                <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="font-bold">
                      {candidate.strategyName}
                    </p>
                    <p className="mt-1 text-xs text-gray-500">
                      {candidate.strategyType} · ID {candidate.candidateId}
                    </p>
                  </div>

                  <StatusBadge status={candidate.status} />
                </summary>

                <div className="mt-4 border-t pt-4">
                  {candidate.hypothesis && (
                    <div className="mb-4">
                      <p className="text-sm font-semibold">전략 가설</p>
                      <p className="mt-1 text-sm text-gray-600">
                        {candidate.hypothesis}
                      </p>
                    </div>
                  )}

                  {candidate.rejectionReason && (
                    <div className="mb-4 rounded-lg bg-red-50 p-3">
                      <p className="text-sm font-semibold text-red-700">
                        탈락 사유
                      </p>
                      <p className="mt-1 text-sm text-red-600">
                        {candidate.rejectionReason}
                      </p>
                    </div>
                  )}

                  {candidate.evaluations.length === 0 && (
                    <p className="text-sm text-gray-500">
                      아직 저장된 평가 결과가 없습니다.
                    </p>
                  )}

                  {(['TRAIN', 'VALIDATION', 'TEST'] as DatasetRole[]).map(
                    (role) => {
                      const evaluation = getEvaluation(candidate, role);

                      if (!evaluation) {
                        return (
                          <div
                            key={role}
                            className="mb-3 rounded-lg border border-dashed p-4"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <p className="font-semibold">
                                {role} 평가
                              </p>
                              <EvaluationBadge passed={null} />
                            </div>
                            <p className="mt-2 text-sm text-gray-500">
                              아직 이 구간의 평가 결과가 없습니다.
                            </p>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={role}
                          className={`mb-3 rounded-lg border p-4 last:mb-0 ${
                            role === 'TEST' ? 'border-blue-200 bg-blue-50/30' : ''
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="font-semibold">
                              {role} 평가
                            </p>

                            <EvaluationBadge passed={evaluation.passed} />
                          </div>

                          <div className="mt-3 grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
                            <DetailMetric
                              label="수익률"
                              value={`${formatNumber(evaluation.metrics.totalReturnPct)}%`}
                            />

                            <DetailMetric
                              label="승률"
                              value={`${formatNumber(evaluation.metrics.winRate)}%`}
                            />

                            <DetailMetric
                              label="Profit Factor"
                              value={formatNumber(evaluation.metrics.profitFactor)}
                            />

                            <DetailMetric
                              label="MDD"
                              value={`${formatNumber(evaluation.metrics.maxDrawdownPct)}%`}
                            />

                            <DetailMetric
                              label="거래 횟수"
                              value={formatNumber(evaluation.metrics.totalTrades, 0)}
                            />

                            <DetailMetric
                              label="수수료"
                              value={formatNumber(evaluation.metrics.totalFees)}
                            />

                            <DetailMetric
                              label="슬리피지 비용"
                              value={formatNumber(evaluation.metrics.slippageCost)}
                            />
                          </div>

                          <p className="mt-3 text-xs text-gray-500">
                            평가 기간: {evaluation.startTime
                              ? new Date(evaluation.startTime).toLocaleDateString()
                              : '-'}
                            {' ~ '}
                            {evaluation.endTime
                              ? new Date(evaluation.endTime).toLocaleDateString()
                              : '-'}
                          </p>

                          {evaluation.rejectionReason && (
                            <p className="mt-3 text-sm text-red-600">
                              {evaluation.rejectionReason}
                            </p>
                          )}
                        </div>
                      );
                    },
                  )}
                </div>
              </details>
            ))}
          </section>

          {data.warnings && data.warnings.length > 0 && (
            <section className="rounded-xl border bg-gray-50 p-5">
              <h2 className="font-bold">평가 관련 주의사항</h2>

              <ul className="mt-3 list-disc space-y-2 pl-5 text-sm text-gray-600">
                {data.warnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </main>
  );
}

function SummaryCard({
  title,
  value,
  description,
}: {
  title: string;
  value: number;
  description: string;
}) {
  return (
    <div className="rounded-xl border bg-white p-4 shadow-sm">
      <p className="text-sm text-gray-500">{title}</p>
      <p className="mt-2 text-3xl font-bold tabular-nums">{value}</p>
      <p className="mt-1 text-xs text-gray-400">{description}</p>
    </div>
  );
}

function BestMetric({
  label,
  value,
}: {
  label: string;
  value: string;
}) {
  return (
    <div className="rounded-lg bg-white/70 p-3">
      <p className="text-xs text-green-700">{label}</p>
      <p className="mt-1 text-xl font-bold text-green-900">{value}</p>
    </div>
  );
}

function DetailMetric({
  label,
  value,
}: {
  label: string;
  value: string;
}) {
  return (
    <div>
      <p className="text-xs text-gray-500">{label}</p>
      <p className="mt-1 font-semibold">{value}</p>
    </div>
  );
}
