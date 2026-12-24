'use client';

import { useState } from 'react';

type Trade = {
  number: number;
  side: 'LONG' | 'SHORT';
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  netReturnPct: number;
  netPnl: number;
  exitReason: string;
  isSGrade: boolean;
  marketRegime: 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS' | 'UNKNOWN';
};
type Summary = {
  strategy: string;
  totalReturnPct: number;
  finalCapital: number;
  maxDrawdownPct: number;
  intrabarMaxDrawdownPct: number;
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactor: number | null;
  feesPaid: number;
  longTrades: number;
  shortTrades: number;
  ambiguousBars: number;
  trades: Trade[];
};
type ResponseData = {
  success: boolean;
  message?: string;
  data?: { candleCount: number; startTime: number; endTime: number };
  assumptions?: Record<string, string | number>;
  results?: { v7: Summary; v4: Summary; v4HardStop1Pct: Summary; v4HardStop2Pct: Summary; v4TrendFilter: Summary; v4ShortDowntrend: Summary; v4LongUptrend: Summary; v4NormalShortAll: Summary; v4NormalShortDown: Summary; v4NormalShortSideways: Summary; v4NormalShortDownside: Summary; v4SShortDown: Summary; v4NormalShortSl075: Summary; v4NormalShortSl100: Summary; v4NormalShortSl150: Summary; v4NormalShortSl150Fee075: Summary; v4NormalShortSl150Fee100: Summary; v4NormalShortSl150Slip002: Summary; v4NormalShortSl150Slip005: Summary; v4NormalShortSl125: Summary; v4NormalShortSl175: Summary; v4NormalShortSl200: Summary; v4NormalShortSl150CostModerate: Summary; v4NormalShortSl150CostConservative: Summary };
  notes?: string[];
};

const number = (value: number | null | undefined, digits = 2) =>
  value === null || value === undefined || !Number.isFinite(value)
    ? '—'
    : value.toLocaleString('ko-KR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const date = (value: number) => new Date(value).toLocaleDateString('ko-KR');

function Metric({ label, value, suffix = '' }: { label: string; value: string; suffix?: string }) {
  return <div className="rounded-xl border border-slate-700 bg-slate-900 p-4">
    <div className="text-xs text-slate-400">{label}</div>
    <div className="mt-2 text-xl font-bold tabular-nums text-slate-100">{value}{suffix}</div>
  </div>;
}

type GroupStats = {
  label: string; count: number; wins: number; losses: number; winRate: number;
  totalPnl: number; avgWin: number; avgLoss: number; profitFactor: number | null;
};

function groupStats(trades: Trade[]): GroupStats[] {
  const groups = [
    { label: '롱 · S급', rows: trades.filter(t => t.side === 'LONG' && t.isSGrade) },
    { label: '롱 · 일반', rows: trades.filter(t => t.side === 'LONG' && !t.isSGrade) },
    { label: '숏 · S급', rows: trades.filter(t => t.side === 'SHORT' && t.isSGrade) },
    { label: '숏 · 일반', rows: trades.filter(t => t.side === 'SHORT' && !t.isSGrade) },
  ];
  return groups.map(({ label, rows }) => {
    const wins = rows.filter(t => t.netPnl > 0);
    const losses = rows.filter(t => t.netPnl < 0);
    const grossProfit = wins.reduce((sum, t) => sum + t.netPnl, 0);
    const grossLoss = Math.abs(losses.reduce((sum, t) => sum + t.netPnl, 0));
    return {
      label, count: rows.length, wins: wins.length, losses: losses.length,
      winRate: rows.length ? wins.length / rows.length * 100 : 0,
      totalPnl: rows.reduce((sum, t) => sum + t.netPnl, 0),
      avgWin: wins.length ? grossProfit / wins.length : 0,
      avgLoss: losses.length ? grossLoss / losses.length : 0,
      profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    };
  });
}

function V4Breakdown({ trades }: { trades: Trade[] }) {
  const stats = groupStats(trades);
  return <section className="rounded-2xl border border-cyan-800/60 bg-slate-900 p-5">
    <h2 className="text-lg font-bold">기존 V4 세부 성과 분석</h2>
    <p className="mt-2 text-xs text-slate-400">원본 V4 거래만 방향과 신호 등급으로 분류했어. 순손익은 거래별 수수료 반영 후 값이야.</p>
    <div className="mt-4 overflow-x-auto">
      <table className="w-full min-w-[760px] text-left text-sm">
        <thead className="text-xs text-slate-400"><tr>
          <th className="p-2">구분</th><th className="p-2">거래</th><th className="p-2">승 / 패</th><th className="p-2">승률</th><th className="p-2">총 순손익</th><th className="p-2">평균 수익</th><th className="p-2">평균 손실</th><th className="p-2">PF</th>
        </tr></thead>
        <tbody>{stats.map(s => <tr key={s.label} className="border-t border-slate-800">
          <td className="p-2 font-semibold">{s.label}</td><td className="p-2 tabular-nums">{s.count}</td><td className="p-2 tabular-nums">{s.wins} / {s.losses}</td><td className="p-2 tabular-nums">{number(s.winRate)}%</td>
          <td className={`p-2 tabular-nums ${s.totalPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{number(s.totalPnl)} USDT</td>
          <td className="p-2 tabular-nums">{number(s.avgWin)} USDT</td><td className="p-2 tabular-nums">{number(s.avgLoss)} USDT</td><td className="p-2 tabular-nums">{number(s.profitFactor)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <p className="mt-3 text-xs text-slate-500">평균 손실은 손실 거래의 절대 금액이야. PF는 해당 그룹의 총수익 ÷ 총손실로 계산했어.</p>
  </section>;
}

function ShortExitAnalysis({ trades }: { trades: Trade[] }) {
  const shorts = trades.filter(t => t.side === 'SHORT' && !t.isSGrade);
  const reasons = ['TAKE_PROFIT', 'STOP_LOSS', 'OB_CLOSE', 'END_OF_DATA'];
  const rows = reasons.map(reason => {
    const group = shorts.filter(t => t.exitReason === reason);
    const wins = group.filter(t => t.netPnl > 0);
    const losses = group.filter(t => t.netPnl < 0);
    const profit = wins.reduce((sum, t) => sum + t.netPnl, 0);
    const loss = Math.abs(losses.reduce((sum, t) => sum + t.netPnl, 0));
    const avgHoldHours = group.length ? group.reduce((sum, t) => sum + (t.exitTime - t.entryTime) / 3600000, 0) / group.length : 0;
    return { reason, count: group.length, wins: wins.length, losses: losses.length, winRate: group.length ? wins.length / group.length * 100 : 0, pnl: group.reduce((sum, t) => sum + t.netPnl, 0), pf: loss > 0 ? profit / loss : null, avgHoldHours };
  }).filter(row => row.count > 0);
  const totalPnl = shorts.reduce((sum, t) => sum + t.netPnl, 0);
  return <section className="rounded-2xl border border-cyan-800/60 bg-slate-900 p-5">
    <h2 className="text-lg font-bold">일반 숏 · 청산 사유 분석</h2>
    <p className="mt-2 text-xs text-slate-400">원본 V4의 일반 숏 거래만 분석해. 보유 시간은 진입부터 청산까지의 경과 시간이야.</p>
    <div className="mt-4 overflow-x-auto"><table className="w-full min-w-[680px] text-left text-sm">
      <thead className="text-xs text-slate-400"><tr><th className="p-2">청산 사유</th><th className="p-2">거래</th><th className="p-2">승 / 패</th><th className="p-2">승률</th><th className="p-2">총 순손익</th><th className="p-2">PF</th><th className="p-2">평균 보유</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.reason} className="border-t border-slate-800"><td className="p-2 font-semibold">{row.reason}</td><td className="p-2 tabular-nums">{row.count}</td><td className="p-2 tabular-nums">{row.wins} / {row.losses}</td><td className="p-2 tabular-nums">{number(row.winRate)}%</td><td className={`p-2 tabular-nums ${row.pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{number(row.pnl)} USDT</td><td className="p-2 tabular-nums">{number(row.pf)}</td><td className="p-2 tabular-nums">{number(row.avgHoldHours)}시간</td></tr>)}</tbody>
    </table></div>
    <p className="mt-3 text-xs text-slate-400">일반 숏 합계: {shorts.length}회 · 총 순손익 {number(totalPnl)} USDT</p>
  </section>;
}
type RegimeRow = { label: string; count: number; wins: number; losses: number; winRate: number; pnl: number; pf: number | null; avgHold: number; };

function regimeRows(trades: Trade[]): RegimeRow[] {
  const groups = [
    { key: 'DOWNTREND', label: '하락 추세' },
    { key: 'UPTREND', label: '상승 추세' },
    { key: 'SIDEWAYS', label: '횡보·전환' },
    { key: 'UNKNOWN', label: '판정 불가' },
  ];
  return groups.map(({ key, label }) => {
    const rows = trades.filter(t => t.marketRegime === key);
    const wins = rows.filter(t => t.netPnl > 0);
    const losses = rows.filter(t => t.netPnl < 0);
    const grossProfit = wins.reduce((sum, t) => sum + t.netPnl, 0);
    const grossLoss = Math.abs(losses.reduce((sum, t) => sum + t.netPnl, 0));
    const avgHold = rows.length ? rows.reduce((sum, t) => sum + (t.exitTime - t.entryTime) / 3600000, 0) / rows.length : 0;
    return { label, count: rows.length, wins: wins.length, losses: losses.length, winRate: rows.length ? wins.length / rows.length * 100 : 0, pnl: rows.reduce((sum, t) => sum + t.netPnl, 0), pf: grossLoss > 0 ? grossProfit / grossLoss : null, avgHold };
  });
}

function MarketRegimeAnalysis({ trades }: { trades: Trade[] }) {
  const allRows = regimeRows(trades);
  const shortRows = regimeRows(trades.filter(t => t.side === 'SHORT' && !t.isSGrade));
  const table = (rows: RegimeRow[]) => <div className="mt-3 overflow-x-auto"><table className="w-full min-w-[680px] text-left text-sm">
    <thead className="text-xs text-slate-400"><tr><th className="p-2">진입 당시 장세</th><th className="p-2">거래</th><th className="p-2">승 / 패</th><th className="p-2">승률</th><th className="p-2">순손익</th><th className="p-2">PF</th><th className="p-2">평균 보유</th></tr></thead>
    <tbody>{rows.map(row => <tr key={row.label} className="border-t border-slate-800"><td className="p-2 font-semibold">{row.label}</td><td className="p-2 tabular-nums">{row.count}</td><td className="p-2 tabular-nums">{row.wins} / {row.losses}</td><td className="p-2 tabular-nums">{number(row.winRate)}%</td><td className={`p-2 tabular-nums ${row.pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{number(row.pnl)} USDT</td><td className="p-2 tabular-nums">{number(row.pf)}</td><td className="p-2 tabular-nums">{number(row.avgHold)}시간</td></tr>)}</tbody>
  </table></div>;
  return <section className="rounded-2xl border border-cyan-800/60 bg-slate-900 p-5">
    <h2 className="text-lg font-bold">시장 국면별 성과 분석</h2>
    <p className="mt-2 text-xs text-slate-400">각 거래의 진입 시점에서만 계산한 1시간봉 SMA20 기준이야. 종가가 SMA20 위이고 SMA20이 5봉 전보다 높으면 상승, 반대면 하락, 나머지는 횡보·전환으로 분류했어.</p>
    <h3 className="mt-5 font-semibold">기존 V4 전체 거래</h3>
    {table(allRows)}
    <h3 className="mt-6 font-semibold">일반 숏 거래만</h3>
    {table(shortRows)}
    <p className="mt-3 text-xs text-slate-500">주의: 이 분류는 시장 국면의 근사치야. SMA20 규칙 하나로 장세를 확정할 수 없고, 분류 기준을 바꾸면 결과도 달라질 수 있어. UNKNOWN은 SMA 계산에 필요한 과거 봉이 부족한 경우야.</p>
  </section>;
}
type SplitStats = { count: number; returnPct: number; winRate: number; pf: number | null; tradeMdd: number; };

function splitStats(trades: Trade[]): SplitStats {
  const ordered = [...trades].sort((a, b) => a.entryTime - b.entryTime);
  let equity = 10000;
  let peak = equity;
  let tradeMdd = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let wins = 0;
  for (const trade of ordered) {
    equity *= 1 + trade.netReturnPct / 100;
    if (trade.netPnl > 0) { wins++; grossProfit += trade.netPnl; }
    if (trade.netPnl < 0) grossLoss += Math.abs(trade.netPnl);
    peak = Math.max(peak, equity);
    if (peak > 0) tradeMdd = Math.max(tradeMdd, (peak - equity) / peak * 100);
  }
  return { count: ordered.length, returnPct: (equity / 10000 - 1) * 100, winRate: ordered.length ? wins / ordered.length * 100 : 0, pf: grossLoss > 0 ? grossProfit / grossLoss : null, tradeMdd };
}

function OutOfSampleAnalysis({ startTime, endTime, strategies }: { startTime: number; endTime: number; strategies: { label: string; result: Summary }[] }) {
  const cutTime = startTime + (endTime - startTime) * 0.7;
  const rows = strategies.map(({ label, result }) => ({
    label,
    train: splitStats(result.trades.filter(t => t.entryTime < cutTime)),
    test: splitStats(result.trades.filter(t => t.entryTime >= cutTime)),
  }));
  const cell = (stats: SplitStats) => <>{stats.count}회 · {number(stats.returnPct)}% · PF {number(stats.pf)}</>;
  return <section className="rounded-2xl border border-amber-800/60 bg-slate-900 p-5">
    <h2 className="text-lg font-bold">시간순 분리 검증 · 앞 70% / 뒤 30%</h2>
    <p className="mt-2 text-xs text-slate-400">거래 진입 시각 기준으로 전체 기간의 앞 70%와 뒤 30%를 나눴어. 뒤 30%는 전략을 고르는 데 사용하지 않을 검증 구간으로 취급해야 해. 수익률은 거래별 순수익률을 복리 적용했고, PF는 거래별 순손익으로 계산했어.</p>
    <div className="mt-4 overflow-x-auto"><table className="w-full min-w-[760px] text-left text-sm">
      <thead className="text-xs text-slate-400"><tr><th className="p-2">전략</th><th className="p-2">앞 70% 성과</th><th className="p-2">뒤 30% 성과</th><th className="p-2">뒤 30% 거래종료 MDD</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.label} className="border-t border-slate-800"><td className="p-2 font-semibold">{row.label}</td><td className="p-2 tabular-nums">{cell(row.train)}</td><td className="p-2 tabular-nums">{cell(row.test)}</td><td className="p-2 tabular-nums">{number(row.test.tradeMdd)}%</td></tr>)}</tbody>
    </table></div>
    <p className="mt-3 text-xs text-slate-500">분할 기준: {date(cutTime)}. MDD는 거래 종료 시점 기준이라 봉 내부의 미실현 낙폭은 포함하지 않아. 거래 수가 적은 구간의 PF·수익률은 신뢰도가 낮아.</p>
  </section>;
}
function AnnualPerformance({ result }: { result: Summary }) {
  const years = new Map<number, Trade[]>();
  for (const trade of [...result.trades].sort((a, b) => a.entryTime - b.entryTime)) {
    const year = new Date(trade.entryTime).getFullYear();
    years.set(year, [...(years.get(year) ?? []), trade]);
  }
  const rows = [...years.entries()].sort((a, b) => a[0] - b[0]).map(([year, trades]) => {
    let equity = 10000;
    let wins = 0;
    let grossProfit = 0;
    let grossLoss = 0;
    let streak = 0;
    let maxStreak = 0;
    for (const trade of trades) {
      equity *= 1 + trade.netReturnPct / 100;
      if (trade.netPnl > 0) { wins++; grossProfit += trade.netPnl; streak = 0; }
      else if (trade.netPnl < 0) { grossLoss += Math.abs(trade.netPnl); streak++; maxStreak = Math.max(maxStreak, streak); }
    }
    return { year, count: trades.length, returnPct: (equity / 10000 - 1) * 100, winRate: trades.length ? wins / trades.length * 100 : 0, pf: grossLoss > 0 ? grossProfit / grossLoss : null, maxStreak };
  });
  let streak = 0;
  let maxStreak = 0;
  for (const trade of [...result.trades].sort((a, b) => a.entryTime - b.entryTime)) {
    if (trade.netPnl < 0) { streak++; maxStreak = Math.max(maxStreak, streak); }
    else if (trade.netPnl > 0) streak = 0;
  }
  return <section className="rounded-2xl border border-cyan-800/60 bg-slate-900 p-5">
    <h2 className="text-lg font-bold">일반 숏 SL 1.5% · 연도별 성과 및 연속 손실</h2>
    <p className="mt-2 text-xs text-slate-400">진입 연도 기준으로 거래를 묶고, 각 연도 시작 자본을 10,000 USDT로 동일하게 두어 거래 수익률을 복리 적용했어. 연도별 성과끼리는 연결 수익률이 아니야.</p>
    <div className="mt-4 overflow-x-auto"><table className="w-full min-w-[620px] text-left text-sm">
      <thead className="text-xs text-slate-400"><tr><th className="p-2">연도</th><th className="p-2">거래</th><th className="p-2">연도별 수익률</th><th className="p-2">승률</th><th className="p-2">PF</th><th className="p-2">최대 연속 손실</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.year} className="border-t border-slate-800"><td className="p-2">{row.year}</td><td className="p-2">{row.count}</td><td className={`p-2 ${row.returnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{number(row.returnPct)}%</td><td className="p-2">{number(row.winRate)}%</td><td className="p-2">{number(row.pf)}</td><td className="p-2">{row.maxStreak}회</td></tr>)}</tbody>
    </table></div>
    <p className="mt-3 text-sm text-slate-300">전체 기간 최대 연속 손실: <b>{maxStreak}회</b></p>
  </section>;
}

function FeeSensitivity({ base, fee075, fee100 }: { base: Summary; fee075: Summary; fee100: Summary }) {
  const rows = [
    { label: '편도 0.05% (기준)', result: base },
    { label: '편도 0.075%', result: fee075 },
    { label: '편도 0.10%', result: fee100 },
  ];
  return <section className="rounded-2xl border border-amber-800/60 bg-slate-900 p-5">
    <h2 className="text-lg font-bold">거래 비용 민감도 · 일반 숏 SL 1.5%</h2>
    <p className="mt-2 text-xs text-slate-400">동일한 신호와 손절·익절 규칙을 유지하고 편도 수수료만 높여 다시 계산했어. 이 표에서는 슬리피지를 0%로 고정했어.</p>
    <div className="mt-4 overflow-x-auto"><table className="w-full min-w-[560px] text-left text-sm">
      <thead className="text-xs text-slate-400"><tr><th className="p-2">편도 수수료</th><th className="p-2">수익률</th><th className="p-2">PF</th><th className="p-2">최대 낙폭</th><th className="p-2">거래 수</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.label} className="border-t border-slate-800"><td className="p-2">{row.label}</td><td className={`p-2 ${row.result.totalReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{number(row.result.totalReturnPct)}%</td><td className="p-2">{number(row.result.profitFactor)}</td><td className="p-2">{number(row.result.maxDrawdownPct)}%</td><td className="p-2">{row.result.totalTrades}</td></tr>)}</tbody>
    </table></div>
  </section>;
}

function SlippageSensitivity({ base, slip002, slip005 }: { base: Summary; slip002: Summary; slip005: Summary }) {
  const rows = [
    { label: '슬리피지 0% (기준)', result: base },
    { label: '편도 0.02%', result: slip002 },
    { label: '편도 0.05%', result: slip005 },
  ];
  return <section className="rounded-2xl border border-amber-800/60 bg-slate-900 p-5">
    <h2 className="text-lg font-bold">슬리피지 민감도 · 일반 숏 SL 1.5%</h2>
    <p className="mt-2 text-xs text-slate-400">진입과 청산 양쪽에 불리한 방향으로 슬리피지를 각각 적용했어. 목표가 청산에도 같은 값을 적용한 보수적 가정이야. 수수료는 편도 0.05%로 고정했어.</p>
    <div className="mt-4 overflow-x-auto"><table className="w-full min-w-[760px] text-left text-sm">
      <thead className="text-xs text-slate-400"><tr><th className="p-2">편도 슬리피지</th><th className="p-2">수익률</th><th className="p-2">PF</th><th className="p-2">종가 MDD</th><th className="p-2">봉 내부 MDD</th><th className="p-2">거래 수</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.label} className="border-t border-slate-800"><td className="p-2">{row.label}</td><td className={`p-2 ${row.result.totalReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{number(row.result.totalReturnPct)}%</td><td className="p-2">{number(row.result.profitFactor)}</td><td className="p-2">{number(row.result.maxDrawdownPct)}%</td><td className="p-2">{number(row.result.intrabarMaxDrawdownPct)}%</td><td className="p-2">{row.result.totalTrades}</td></tr>)}</tbody>
    </table></div>
    <p className="mt-3 text-xs text-slate-500">슬리피지는 실제 체결 기록으로 추정한 값이 아니라 스트레스 테스트 가정이야.</p>
  </section>;
}

 
function StopAndCostSensitivity({ base, sl100, sl125, sl175, sl200, moderate, conservative }: {
  base: Summary; sl100: Summary; sl125: Summary; sl175: Summary; sl200: Summary;
  moderate: Summary; conservative: Summary;
}) {
  const stopRows = [
    { label: '1.00%', result: sl100 },
    { label: '1.25%', result: sl125 },
    { label: '1.50% (기준)', result: base },
    { label: '1.75%', result: sl175 },
    { label: '2.00%', result: sl200 },
  ];
  const costRows = [
    { label: '기본', fee: '0.05%', slip: '0%', result: base },
    { label: '보통 스트레스', fee: '0.075%', slip: '0.02%', result: moderate },
    { label: '보수적 스트레스', fee: '0.10%', slip: '0.05%', result: conservative },
  ];
  return <>
    <section className="rounded-2xl border border-cyan-800/60 bg-slate-900 p-5">
      <h2 className="text-lg font-bold">고정 손절 폭 민감도 · 일반 숏</h2>
      <p className="mt-2 text-xs text-slate-400">진입 신호·목표가·포지션 크기는 유지하고 고정 손절 폭만 변경했어. 모든 행은 편도 수수료 0.05%, 슬리피지 0% 기준이야.</p>
      <div className="mt-4 overflow-x-auto"><table className="w-full min-w-[680px] text-left text-sm">
        <thead className="text-xs text-slate-400"><tr><th className="p-2">손절 폭</th><th className="p-2">수익률</th><th className="p-2">PF</th><th className="p-2">종가 MDD</th><th className="p-2">봉 내부 MDD</th><th className="p-2">거래 수</th></tr></thead>
        <tbody>{stopRows.map(row => { const result = row.result; return <tr key={row.label} className="border-t border-slate-800">
          <td className="p-2 font-semibold">{row.label}</td><td className="p-2">{result ? number(result.totalReturnPct) + '%' : '기존 1.00% 결과 아래 카드 참조'}</td><td className="p-2">{result ? number(result.profitFactor) : '—'}</td><td className="p-2">{result ? number(result.maxDrawdownPct) + '%' : '—'}</td><td className="p-2">{result ? number(result.intrabarMaxDrawdownPct) + '%' : '—'}</td><td className="p-2">{result ? result.totalTrades : '—'}</td>
        </tr>; })}</tbody>
      </table></div>
      <p className="mt-3 text-xs text-slate-500">1.00%와 1.50%는 기존 결과를 재사용하고, 1.25%·1.75%·2.00%는 같은 진입 신호로 새로 계산해.</p>
    </section>
    <section className="rounded-2xl border border-amber-800/60 bg-slate-900 p-5">
      <h2 className="text-lg font-bold">복합 거래 비용 스트레스 테스트 · 일반 숏 SL 1.5%</h2>
      <p className="mt-2 text-xs text-slate-400">수수료와 슬리피지를 동시에 올렸어. 슬리피지는 진입·청산 양쪽에 불리한 방향으로 적용하며 익절 체결에도 동일하게 반영해.</p>
      <div className="mt-4 overflow-x-auto"><table className="w-full min-w-[720px] text-left text-sm">
        <thead className="text-xs text-slate-400"><tr><th className="p-2">시나리오</th><th className="p-2">편도 수수료</th><th className="p-2">편도 슬리피지</th><th className="p-2">수익률</th><th className="p-2">PF</th><th className="p-2">봉 내부 MDD</th></tr></thead>
        <tbody>{costRows.map(row => <tr key={row.label} className="border-t border-slate-800"><td className="p-2 font-semibold">{row.label}</td><td className="p-2">{row.fee}</td><td className="p-2">{row.slip}</td><td className={`p-2 ${row.result.totalReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{number(row.result.totalReturnPct)}%</td><td className="p-2">{number(row.result.profitFactor)}</td><td className="p-2">{number(row.result.intrabarMaxDrawdownPct)}%</td></tr>)}</tbody>
      </table></div>
      <p className="mt-3 text-xs text-slate-500">스트레스 수치는 실제 체결 기록에서 추정한 값이 아니라 가정한 비용이야.</p>
    </section>
  </>;
}

function BestCandidateSummary({ base, moderate, conservative }: { base: Summary; moderate: Summary; conservative: Summary }) {
  const scenarios = [
    { label: '기본 가정', fee: '편도 0.05%', slip: '0%', result: base },
    { label: '중간 비용', fee: '편도 0.075%', slip: '0.02%', result: moderate },
    { label: '보수적 비용', fee: '편도 0.10%', slip: '0.05%', result: conservative },
  ];
  return <section className="rounded-2xl border border-cyan-700 bg-slate-900 p-5 sm:p-6">
    <div className="flex flex-wrap items-center gap-2">
      <span className="rounded-full bg-cyan-950 px-3 py-1 text-xs font-bold text-cyan-300">현재 검토 후보</span>
      <span className="text-xs text-slate-400">실전 확정 전략 아님</span>
    </div>
    <h2 className="mt-3 text-xl font-bold">V4 일반 숏 · 고정 손절 1.5%</h2>
    <p className="mt-2 text-sm text-slate-300">S급 신호를 제외한 일반 숏만 진입하고, 시장 국면 필터는 두지 않는 후보야. 목표 수익은 기존 V4 일반 신호의 0.85% 규칙을 유지해.</p>
    <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
      <Metric label="기본 가정 수익률" value={`${base.totalReturnPct >= 0 ? '+' : ''}${number(base.totalReturnPct)}`} suffix="%" />
      <Metric label="승률" value={number(base.winRatePct)} suffix="%" />
      <Metric label="Profit Factor" value={number(base.profitFactor)} />
      <Metric label="봉 내부 MDD" value={number(base.intrabarMaxDrawdownPct)} suffix="%" />
    </div>
    <div className="mt-5 overflow-x-auto">
      <table className="w-full min-w-[580px] text-left text-sm">
        <thead className="text-xs text-slate-400"><tr><th className="p-2">비용 가정</th><th className="p-2">수수료</th><th className="p-2">슬리피지</th><th className="p-2">수익률</th><th className="p-2">PF</th><th className="p-2">거래 수</th></tr></thead>
        <tbody>{scenarios.map(row => <tr key={row.label} className="border-t border-slate-800">
          <td className="p-2 font-semibold">{row.label}</td><td className="p-2">{row.fee}</td><td className="p-2">{row.slip}</td>
          <td className={`p-2 tabular-nums ${row.result.totalReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{row.result.totalReturnPct >= 0 ? '+' : ''}{number(row.result.totalReturnPct)}%</td>
          <td className="p-2 tabular-nums">{number(row.result.profitFactor)}</td><td className="p-2 tabular-nums">{row.result.totalTrades}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <div className="mt-4 rounded-lg border border-amber-800/70 bg-amber-950/20 p-3 text-sm text-amber-100">
      주의: 보수적 비용 가정에서 손익이 악화되거나 음수로 바뀔 수 있어. 거래 수가 69회 수준으로 많지 않고, 손절 폭을 여러 번 비교한 결과이므로 최적화 과적합 가능성도 있어. 당장은 기록·검토용 후보로만 두고 실전 자동매매나 실계좌 진입에 사용하지 마.
    </div>
  </section>;
}

function StrategyCard({ title, result }: { title: string; result: Summary }) {
  return <section className="rounded-2xl border border-slate-700 bg-slate-900 p-5">
    <h2 className="text-lg font-bold text-slate-100">{title}</h2>
    <div className={`mt-3 text-3xl font-extrabold tabular-nums ${result.totalReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
      {result.totalReturnPct >= 0 ? '+' : ''}{number(result.totalReturnPct)}%
    </div>
    <div className="mt-1 text-xs text-slate-400">최종 자산 {number(result.finalCapital)} USDT</div>
    <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3">
      <Metric label="승률" value={number(result.winRatePct)} suffix="%" />
      <Metric label="Profit Factor" value={number(result.profitFactor)} />
      <Metric label="종가 기준 최대 낙폭" value={number(result.maxDrawdownPct)} suffix="%" />
      <Metric label="봉 내부 불리한 낙폭" value={number(result.intrabarMaxDrawdownPct)} suffix="%" />
      <Metric label="총 거래" value={number(result.totalTrades, 0)} suffix="회" />
      <Metric label="롱 / 숏" value={`${result.longTrades} / ${result.shortTrades}`} />
      <Metric label="수수료 합계" value={number(result.feesPaid)} suffix=" USDT" />
    </div>
    <p className="mt-4 text-xs text-slate-400">수익 {result.wins}회 · 손실 {result.losses}회 · 애매한 동시 터치 봉 {result.ambiguousBars}개</p>
  </section>;
}

export default function StrategyComparisonPage() {
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<ResponseData | null>(null);
  const [error, setError] = useState('');

  async function run() {
    setLoading(true);
    setError('');
    setData(null);
    try {
      const response = await fetch('/api/strategy-comparison', { cache: 'no-store' });
      const body = (await response.json()) as ResponseData;
      if (!response.ok || !body.success || !body.results) {
        throw new Error(body.message || '전략 비교에 실패했습니다.');
      }
      setData(body);
    } catch (err) {
      setError(err instanceof Error ? err.message : '요청 중 오류가 발생했습니다.');
    } finally {
      setLoading(false);
    }
  }

  const v7 = data?.results?.v7;
  const v4 = data?.results?.v4;
  const v4HardStop1Pct = data?.results?.v4HardStop1Pct;
  const v4HardStop2Pct = data?.results?.v4HardStop2Pct;
  const v4TrendFilter = data?.results?.v4TrendFilter;
  const v4ShortDowntrend = data?.results?.v4ShortDowntrend;
  const v4LongUptrend = data?.results?.v4LongUptrend;
  const v4NormalShortAll = data?.results?.v4NormalShortAll;
  const v4NormalShortDown = data?.results?.v4NormalShortDown;
  const v4NormalShortSideways = data?.results?.v4NormalShortSideways;
  const v4NormalShortDownside = data?.results?.v4NormalShortDownside;
  const v4SShortDown = data?.results?.v4SShortDown;
  const v4NormalShortSl075 = data?.results?.v4NormalShortSl075;
  const v4NormalShortSl100 = data?.results?.v4NormalShortSl100;
  const v4NormalShortSl150 = data?.results?.v4NormalShortSl150;
  const v4NormalShortSl150Fee075 = data?.results?.v4NormalShortSl150Fee075;
  const v4NormalShortSl150Fee100 = data?.results?.v4NormalShortSl150Fee100;
  const v4NormalShortSl150Slip002 = data?.results?.v4NormalShortSl150Slip002;
  const v4NormalShortSl150Slip005 = data?.results?.v4NormalShortSl150Slip005;
  const v4NormalShortSl125 = data?.results?.v4NormalShortSl125;
  const v4NormalShortSl175 = data?.results?.v4NormalShortSl175;
  const v4NormalShortSl200 = data?.results?.v4NormalShortSl200;
  const v4NormalShortSl150CostModerate = data?.results?.v4NormalShortSl150CostModerate;
  const v4NormalShortSl150CostConservative = data?.results?.v4NormalShortSl150CostConservative;

  return <main className="min-h-screen px-4 py-8 text-slate-100 sm:px-6">
    <div className="mx-auto max-w-6xl space-y-6">
      <header>
        <p className="text-xs font-bold tracking-widest text-cyan-400">STRATEGY LAB</p>
        <h1 className="mt-2 text-3xl font-bold">V4 장세 필터 실험 포함 · 전략 비교</h1>
        <p className="mt-2 text-sm text-slate-400">동일한 BTC-USDT 1시간봉 데이터로 V7, 기존 V4, V4 + 진입가 대비 1% 및 2% 강제손절을 비교합니다.</p>
      </header>

      <section className="rounded-2xl border border-slate-700 bg-slate-900 p-5">
        <h2 className="font-semibold">백테스트 조건</h2>
        <div className="mt-3 grid gap-2 text-sm text-slate-300 sm:grid-cols-2">
          <p>종목 / 시간봉: BTC-USDT / 1시간</p>
          <p>초기 자본: 10,000 USDT</p>
          <p>수수료: 편도 0.05%</p>
          <p>기본 슬리피지: 0% (별도 민감도 실험 0.02% / 0.05%)</p>
          <p>포지션 크기: 당시 자본의 100%, 1배</p>
          <p>진입: 확정 신호 봉 종가</p>
        </div>
        <button onClick={run} disabled={loading} className="mt-5 rounded-lg bg-cyan-600 px-5 py-3 font-bold text-white disabled:cursor-wait disabled:opacity-60">
          {loading ? '전체 과거 데이터 분석 중…' : '네 전략 백테스트 실행'}
        </button>
        <p className="mt-2 text-xs text-slate-500">먼저 과거 데이터 수집 메뉴에서 BTC 1시간봉을 가능한 가장 오래된 시점까지 수집해 주세요.</p>
      </section>

      {error && <div role="alert" className="rounded-xl border border-rose-800 bg-rose-950 p-4 text-sm text-rose-200">{error}</div>}

      {data?.data && <div className="rounded-xl border border-slate-700 bg-slate-900 p-4 text-sm text-slate-300">
        <b>사용 데이터:</b> {data.data.candleCount.toLocaleString('ko-KR')}개 확정봉 · {date(data.data.startTime)} ~ {date(data.data.endTime)}
      </div>}

      {v7 && v4 && v4HardStop1Pct && v4HardStop2Pct && v4TrendFilter && v4ShortDowntrend && v4LongUptrend && v4NormalShortAll && v4NormalShortDown && v4NormalShortSideways && v4NormalShortDownside && v4SShortDown && v4NormalShortSl075 && v4NormalShortSl100 && v4NormalShortSl150 && v4NormalShortSl150Fee075 && v4NormalShortSl150Fee100 && v4NormalShortSl150Slip002 && v4NormalShortSl150Slip005 && <>
        <BestCandidateSummary base={v4NormalShortSl150} moderate={v4NormalShortSl150CostModerate ?? v4NormalShortSl150} conservative={v4NormalShortSl150CostConservative ?? v4NormalShortSl150} />

        <div className="grid gap-4 lg:grid-cols-2">
          <StrategyCard title="V7 Faster HL · 롱 전용" result={v7} />
          <StrategyCard title="V4 · 롱·숏 양방향 (기존)" result={v4} />
          <StrategyCard title="V4 + 1% 강제손절 · 롱·숏" result={v4HardStop1Pct} />
          <StrategyCard title="V4 + 2% 강제손절 · 롱·숏" result={v4HardStop2Pct} />
          <StrategyCard title="V4 + 장세 방향 필터 · 상승장 롱 / 하락장 숏" result={v4TrendFilter} />
          <StrategyCard title="V4 · 하락장 일반 숏만" result={v4ShortDowntrend} />
          <StrategyCard title="V4 · 상승장 롱만" result={v4LongUptrend} />
          <StrategyCard title="V4 · 일반 숏 전체 장세" result={v4NormalShortAll} />
          <StrategyCard title="V4 · 하락장 일반 숏" result={v4NormalShortDown} />
          <StrategyCard title="V4 · 횡보·전환장 일반 숏" result={v4NormalShortSideways} />
          <StrategyCard title="V4 · 하락+횡보 일반 숏" result={v4NormalShortDownside} />
          <StrategyCard title="V4 · 하락장 S급 숏" result={v4SShortDown} />
          <StrategyCard title="일반 숏 · 고정 손절 0.75%" result={v4NormalShortSl075} />
          <StrategyCard title="일반 숏 · 고정 손절 1.0%" result={v4NormalShortSl100} />
          <StrategyCard title="일반 숏 · 고정 손절 1.5%" result={v4NormalShortSl150} />
        </div>

        <AnnualPerformance result={v4NormalShortSl150} />
        <FeeSensitivity base={v4NormalShortSl150} fee075={v4NormalShortSl150Fee075} fee100={v4NormalShortSl150Fee100} />
        <SlippageSensitivity base={v4NormalShortSl150} slip002={v4NormalShortSl150Slip002} slip005={v4NormalShortSl150Slip005} />
        {v4NormalShortSl125 && v4NormalShortSl175 && v4NormalShortSl200 && v4NormalShortSl150CostModerate && v4NormalShortSl150CostConservative && <StopAndCostSensitivity base={v4NormalShortSl150} sl100={v4NormalShortSl100} sl125={v4NormalShortSl125} sl175={v4NormalShortSl175} sl200={v4NormalShortSl200} moderate={v4NormalShortSl150CostModerate} conservative={v4NormalShortSl150CostConservative} />}

        <OutOfSampleAnalysis startTime={data?.data?.startTime ?? 0} endTime={data?.data?.endTime ?? 0} strategies={[{ label: 'V4 기존', result: v4 }, { label: 'V4 + 1% 손절', result: v4HardStop1Pct }, { label: 'V4 + 2% 손절', result: v4HardStop2Pct }, { label: 'V4 장세 필터', result: v4TrendFilter }, { label: '하락장 숏 전용', result: v4ShortDowntrend }, { label: '상승장 롱 전용', result: v4LongUptrend }, { label: '일반 숏 전체', result: v4NormalShortAll }, { label: '하락장 일반 숏', result: v4NormalShortDown }, { label: '횡보장 일반 숏', result: v4NormalShortSideways }, { label: '하락+횡보 일반 숏', result: v4NormalShortDownside }, { label: '하락장 S급 숏', result: v4SShortDown }, { label: '일반 숏 SL 0.75%', result: v4NormalShortSl075 }, { label: '일반 숏 SL 1.0%', result: v4NormalShortSl100 }, { label: '일반 숏 SL 1.5%', result: v4NormalShortSl150 }]} />

        <section className="rounded-2xl border border-slate-700 bg-slate-900 p-5">
          <V4Breakdown trades={v4.trades} />
          <div className="mt-5"><ShortExitAnalysis trades={v4.trades} /></div>
          <div className="mt-5"><MarketRegimeAnalysis trades={v4.trades} /></div>

        <h2 className="text-lg font-bold">거래 기록</h2>
          <div className="mt-4 space-y-3">
            {[{ title: 'V7', trades: v7.trades }, { title: 'V4', trades: v4.trades }, { title: 'V4 + 1% 손절', trades: v4HardStop1Pct.trades }, { title: 'V4 + 2% 손절', trades: v4HardStop2Pct.trades }, { title: 'V4 장세 필터', trades: v4TrendFilter.trades }, { title: '하락장 숏 전용', trades: v4ShortDowntrend.trades }, { title: '상승장 롱 전용', trades: v4LongUptrend.trades }, { title: '일반 숏 전체', trades: v4NormalShortAll.trades }, { title: '하락장 일반 숏', trades: v4NormalShortDown.trades }, { title: '횡보장 일반 숏', trades: v4NormalShortSideways.trades }, { title: '하락+횡보 일반 숏', trades: v4NormalShortDownside.trades }, { title: '하락장 S급 숏', trades: v4SShortDown.trades }, { title: '일반 숏 SL 0.75%', trades: v4NormalShortSl075.trades }, { title: '일반 숏 SL 1.0%', trades: v4NormalShortSl100.trades }, { title: '일반 숏 SL 1.5%', trades: v4NormalShortSl150.trades }].map((group) => (
              <details key={group.title} className="rounded-lg border border-slate-700 p-3">
                <summary className="cursor-pointer font-semibold">{group.title} 거래 내역 ({group.trades.length}회)</summary>
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full min-w-[720px] text-left text-xs">
                    <thead className="text-slate-400"><tr><th className="p-2">#</th><th className="p-2">방향</th><th className="p-2">진입일</th><th className="p-2">청산일</th><th className="p-2">진입가</th><th className="p-2">청산가</th><th className="p-2">순손익</th><th className="p-2">청산 사유</th></tr></thead>
                    <tbody>{group.trades.map((trade) => <tr key={trade.number} className="border-t border-slate-800">
                      <td className="p-2">{trade.number}</td><td className="p-2">{trade.side}{trade.isSGrade ? ' · S' : ''}</td><td className="p-2">{new Date(trade.entryTime).toLocaleString('ko-KR')}</td><td className="p-2">{new Date(trade.exitTime).toLocaleString('ko-KR')}</td><td className="p-2">{number(trade.entryPrice)}</td><td className="p-2">{number(trade.exitPrice)}</td><td className={`p-2 ${trade.netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{number(trade.netPnl)} USDT ({number(trade.netReturnPct)}%)</td><td className="p-2">{trade.exitReason}</td>
                    </tr>)}</tbody>
                  </table>
                </div>
              </details>
            ))}
          </div>
        </section>

        <section className="rounded-2xl border border-amber-800/60 bg-amber-950/20 p-5">
          <h2 className="font-semibold text-amber-200">백테스트 해석 시 주의사항</h2>
          <ul className="mt-3 list-disc space-y-2 pl-5 text-sm text-slate-300">
            {(data.notes ?? []).map((note, index) => <li key={index}>{note}</li>)}
          </ul>
        </section>
      </>}
    </div>
  </main>;
}
