
'use client';

import { useState } from 'react';

type BacktestResult = {
  success: boolean;
  message?: string;
  error?: string;
  runId?: number;
  strategyId?: number;
  instrument?: string;
  timeframe?: string;
  candlesProcessed?: number;
  initialCapital?: number;
  finalCapital?: number;
  metrics?: {
    totalTrades: number;
    winningTrades: number;
    losingTrades: number;
    winRate: number;
    profitFactor: number | null;
    totalReturnPct: number;
    maxDrawdownPct: number;
  };
  costs?: {
    totalFees: number;
    totalSlippage: number;
  };
  parameters?: {
    feeRate: number;
    slippageRate: number;
    stopLossPct: number;
    takeProfitPct: number;
  };
};

const DEFAULTS = {
  initialCapital: '10000',
  timeframe: '1H',
  feeRate: '0.05',
  slippageRate: '0.05',
  stopLossPct: '2',
  takeProfitPct: '4',
};

function formatNumber(value: number | undefined, digits = 2) {
  if (value === undefined || !Number.isFinite(value)) return '-';

  return value.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export default function BacktestPage() {
  const [initialCapital, setInitialCapital] = useState(
    DEFAULTS.initialCapital,
  );
  const [timeframe, setTimeframe] = useState(DEFAULTS.timeframe);
  const [feeRate, setFeeRate] = useState(DEFAULTS.feeRate);
  const [slippageRate, setSlippageRate] = useState(
    DEFAULTS.slippageRate,
  );
  const [stopLossPct, setStopLossPct] = useState(
    DEFAULTS.stopLossPct,
  );
  const [takeProfitPct, setTakeProfitPct] = useState(
    DEFAULTS.takeProfitPct,
  );

  const [secret, setSecret] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [error, setError] = useState('');

  async function runBacktest() {
    setError('');
    setResult(null);

    if (!secret.trim()) {
      setError('관리자 인증키를 입력해 주세요.');
      return;
    }

    const values = [
      initialCapital,
      feeRate,
      slippageRate,
      stopLossPct,
      takeProfitPct,
    ].map(Number);

    if (
      values.some((value) => !Number.isFinite(value)) ||
      values[0] <= 0 ||
      values[1] < 0 ||
      values[2] < 0 ||
      values[3] <= 0 ||
      values[4] <= 0
    ) {
      setError('입력값을 올바르게 확인해 주세요.');
      return;
    }

    setLoading(true);

    try {
      const response = await fetch('/api/backtest', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-history-import-secret': secret.trim(),
        },
        body: JSON.stringify({
          initialCapital: values[0],
          timeframe,
          feeRate: values[1] / 100,
          slippageRate: values[2] / 100,
          stopLossPct: values[3] / 100,
          takeProfitPct: values[4] / 100,
        }),
      });

      const data = await response.json();

      if (!response.ok || !data.success) {
        throw new Error(
          data.error || data.message || '백테스트 실행에 실패했습니다.',
        );
      }

      setResult(data);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : '알 수 없는 오류가 발생했습니다.',
      );
    } finally {
      setLoading(false);
    }
  }

  const metrics = result?.metrics;

  return (
    <main className="min-h-screen bg-slate-950 px-4 py-8 text-slate-100">
      <div className="mx-auto max-w-5xl space-y-6">
        <header>
          <p className="text-sm font-semibold text-cyan-400">
            BTC AI TRADING
          </p>
          <h1 className="mt-2 text-3xl font-bold">
            백테스트 엔진
          </h1>
          <p className="mt-2 text-sm text-slate-400">
            과거 BTC 시장 데이터로 매매 전략의 성과를 검증합니다.
          </p>
        </header>

        <section className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
          <h2 className="mb-5 text-lg font-semibold">
            백테스트 설정
          </h2>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-2">
              <span className="text-sm text-slate-400">
                초기 자본금 (USDT)
              </span>
              <input
                type="number"
                min="1"
                value={initialCapital}
                onChange={(e) => setInitialCapital(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 outline-none focus:border-cyan-500"
              />
            </label>

            <label className="space-y-2">
              <span className="text-sm text-slate-400">
                시간봉
              </span>
              <select
                value={timeframe}
                onChange={(e) => setTimeframe(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 outline-none focus:border-cyan-500"
              >
                <option value="1H">1시간봉</option>
                <option value="4H">4시간봉</option>
                <option value="1D">일봉</option>
              </select>
            </label>

            <label className="space-y-2">
              <span className="text-sm text-slate-400">
                수수료 (%)
              </span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={feeRate}
                onChange={(e) => setFeeRate(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 outline-none focus:border-cyan-500"
              />
            </label>

            <label className="space-y-2">
              <span className="text-sm text-slate-400">
                슬리피지 (%)
              </span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={slippageRate}
                onChange={(e) => setSlippageRate(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 outline-none focus:border-cyan-500"
              />
            </label>

            <label className="space-y-2">
              <span className="text-sm text-slate-400">
                손절 (%)
              </span>
              <input
                type="number"
                min="0.01"
                step="0.1"
                value={stopLossPct}
                onChange={(e) => setStopLossPct(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 outline-none focus:border-cyan-500"
              />
            </label>

            <label className="space-y-2">
              <span className="text-sm text-slate-400">
                익절 (%)
              </span>
              <input
                type="number"
                min="0.01"
                step="0.1"
                value={takeProfitPct}
                onChange={(e) => setTakeProfitPct(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 outline-none focus:border-cyan-500"
              />
            </label>

            <label className="space-y-2 sm:col-span-2">
              <span className="text-sm text-slate-400">
                관리자 인증키
              </span>
              <input
                type="password"
                autoComplete="off"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                placeholder="HISTORY_IMPORT_SECRET"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 outline-none focus:border-cyan-500"
              />
              <span className="block text-xs text-slate-500">
                인증키는 서버로 전송되며 결과 화면에 표시되지 않습니다.
              </span>
            </label>
          </div>

          <button
            type="button"
            onClick={runBacktest}
            disabled={loading}
            className="mt-6 w-full rounded-xl bg-cyan-500 px-5 py-4 font-bold text-slate-950 transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading ? '백테스트 실행 중...' : '백테스트 시작'}
          </button>

          {loading && (
            <p className="mt-3 text-center text-sm text-cyan-300">
              과거 데이터를 분석하고 거래 기록을 저장하고 있습니다.
              창을 닫지 말고 기다려 주세요.
            </p>
          )}

          {error && (
            <div className="mt-4 rounded-lg border border-red-800 bg-red-950/40 p-4 text-sm text-red-300">
              {error}
            </div>
          )}
        </section>

        {result && metrics && (
          <>
            <section className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-lg font-semibold">
                  백테스트 결과
                </h2>
                <span className="rounded-full bg-emerald-950 px-3 py-1 text-xs text-emerald-400">
                  완료
                </span>
              </div>

              <p className="mt-2 text-xs text-slate-500">
                실행 ID: {result.runId} · 전략 ID: {result.strategyId}
              </p>

              <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Metric
                  label="총수익률"
                  value={`${formatNumber(metrics.totalReturnPct)}%`}
                  positive={metrics.totalReturnPct >= 0}
                />
                <Metric
                  label="최종 자본금"
                  value={`${formatNumber(result.finalCapital)} USDT`}
                />
                <Metric
                  label="승률"
                  value={`${formatNumber(metrics.winRate)}%`}
                />
                <Metric
                  label="최대 낙폭 (MDD)"
                  value={`${formatNumber(metrics.maxDrawdownPct)}%`}
                  positive={false}
                />
                <Metric
                  label="총 거래 횟수"
                  value={`${metrics.totalTrades}회`}
                />
                <Metric
                  label="승리 / 패배"
                  value={`${metrics.winningTrades} / ${metrics.losingTrades}`}
                />
                <Metric
                  label="Profit Factor"
                  value={
                    metrics.profitFactor === null
                      ? '∞'
                      : formatNumber(metrics.profitFactor)
                  }
                />
                <Metric
                  label="처리한 캔들"
                  value={`${formatNumber(result.candlesProcessed, 0)}개`}
                />
              </div>
            </section>

            <section className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
              <h2 className="text-lg font-semibold">
                거래 비용
              </h2>

              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <Metric
                  label="총 수수료"
                  value={`${formatNumber(result.costs?.totalFees)} USDT`}
                />
                <Metric
                  label="총 슬리피지"
                  value={`${formatNumber(result.costs?.totalSlippage)} USDT`}
                />
              </div>
            </section>

            <section className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
              <h2 className="text-lg font-semibold">
                실행 정보
              </h2>
              <div className="mt-4 space-y-2 text-sm text-slate-400">
                <p>거래 종목: {result.instrument}</p>
                <p>시간봉: {result.timeframe}</p>
                <p>초기 자본금: {formatNumber(result.initialCapital)} USDT</p>
                <p>실행 ID: {result.runId}</p>
              </div>
            </section>
          </>
        )}

        <footer className="text-center text-xs text-slate-600">
          BTC AI TRADING · Historical Backtest System
        </footer>
      </div>
    </main>
  );
}

function Metric({
  label,
  value,
  positive,
}: {
  label: string;
  value: string;
  positive?: boolean;
}) {
  const valueColor =
    positive === undefined
      ? 'text-white'
      : positive
        ? 'text-emerald-400'
        : 'text-red-400';

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-950 p-4">
      <p className="text-xs text-slate-500">{label}</p>
      <p className={`mt-2 break-words text-xl font-bold ${valueColor}`}>
        {value}
      </p>
    </div>
  );
}
