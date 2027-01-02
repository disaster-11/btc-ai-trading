'use client';

import { useCallback, useEffect, useState } from 'react';

type Lockbox = {
  id: number | string;
  cycle_id: number | string;
  instrument: string;
  timeframe: string;
  status: string;
  frozen_at: string;
  freeze_candle_time: number | string;
  candidate_count: number;
  dataset_candle_count: number | null;
  dataset_fingerprint: string | null;
  last_error: string | null;
  completed_candidates?: number;
};

type Props = { cycleId: number };

export default function ResearchLockboxPanel({ cycleId }: Props) {
  const [lockbox, setLockbox] = useState<Lockbox | null>(null);
  const [schemaReady, setSchemaReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [results, setResults] = useState<Array<Record<string, unknown>>>([]);

  const refreshList = useCallback(async () => {
    const response = await fetch('/api/ai-research/lockbox', { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok || data.success !== true) throw new Error(data.error || 'Lockbox 상태 조회에 실패했습니다.');
    setSchemaReady(data.schemaReady !== false);
    const current = (data.lockboxes as Lockbox[]).find((item) => Number(item.cycle_id) === cycleId) ?? null;
    setLockbox(current);
  }, [cycleId]);

  useEffect(() => {
    if (!Number.isSafeInteger(cycleId) || cycleId <= 0) return;
    void refreshList().catch((err) => setError(err instanceof Error ? err.message : 'Lockbox 조회 실패'));
  }, [cycleId, refreshList]);

  async function act(action: 'freeze' | 'refresh' | 'execute') {
    setLoading(true);
    setError('');
    setMessage('');
    setResults([]);
    try {
      const response = await fetch('/api/ai-research/lockbox', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'freeze' ? { action, cycleId } : { action, lockboxId: lockbox?.id }),
      });
      const data = await response.json();
      if (!response.ok || data.success !== true) throw new Error(data.error || 'Lockbox 요청에 실패했습니다.');
      if (data.lockbox) setLockbox(data.lockbox as Lockbox);
      if (Array.isArray(data.results)) setResults(data.results);
      if (action === 'freeze') setMessage(data.alreadyFrozen ? '이미 동결된 Lockbox입니다.' : `후보 ${data.frozenCandidateCount}개를 동결했습니다. 동결 이후 새 캔들이 필요합니다.`);
      if (action === 'refresh') setMessage(data.ready ? `독립 TEST 데이터 준비 완료 · ${data.lockbox.dataset_candle_count}개 캔들 · 모든 후보 최소 30회 거래 충족` : data.reason || '미래 데이터가 더 필요합니다.');
      if (action === 'execute') setMessage(`독립 TEST 실행 완료 · ${data.summary?.evaluated ?? 0}개 평가 · ${data.summary?.passed ?? 0}개 통과`);
      await refreshList();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lockbox 처리 중 오류가 발생했습니다.');
      await refreshList().catch(() => undefined);
    } finally {
      setLoading(false);
    }
  }

  const canFreeze = schemaReady && !lockbox;
  const canRefresh = Boolean(lockbox && ['FROZEN', 'WAITING_FOR_DATA'].includes(lockbox.status));
  const canExecute = Boolean(lockbox && ['READY', 'FAILED'].includes(lockbox.status));

  return (
    <section className="rounded-xl border border-violet-200 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">미래 독립 TEST Lockbox</h2>
        <span className="rounded-full bg-violet-50 px-3 py-1 text-xs font-medium text-violet-800">과거 20% 데이터 사용 금지</span>
      </div>
      <p className="mt-2 text-sm text-gray-600">
        WALK-FORWARD 통과 후보와 전략 정의를 동결하고, 동결 시점 이후의 확정 캔들만 수집합니다. 지표·현재 레짐 분류기 커버리지 100%, 시간 누락 0건, 후보별 최소 거래 30회를 충족해야 실행할 수 있습니다.
      </p>
      {!schemaReady ? (
        <p className="mt-4 text-sm text-amber-800">Lockbox DB 마이그레이션이 아직 이 Preview 데이터베이스에 적용되지 않았습니다. 운영 DB에는 자동으로 적용하지 않았으며, 격리 DB 검증 후 별도 배포 단계에서 적용합니다.</p>
      ) : lockbox ? (
        <div className="mt-4 rounded-lg bg-gray-50 p-3 text-sm">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <p>Lockbox #{lockbox.id}</p>
            <p>사이클 #{lockbox.cycle_id}</p>
            <p>상태 <strong>{lockbox.status}</strong></p>
            <p>동결 후보 <strong>{lockbox.candidate_count}개</strong></p>
            <p>독립 캔들 <strong>{lockbox.dataset_candle_count ?? '수집 대기'}</strong></p>
            <p>평가 완료 <strong>{lockbox.completed_candidates ?? 0}개</strong></p>
          </div>
          <p className="mt-2 break-all text-xs text-gray-500">데이터 fingerprint: {lockbox.dataset_fingerprint ?? '아직 미생성'}</p>
          {lockbox.last_error && <p className="mt-2 whitespace-pre-wrap text-xs text-amber-800">{lockbox.last_error}</p>}
        </div>
      ) : (
        <p className="mt-4 text-sm text-gray-600">현재 선택한 사이클에는 동결된 Lockbox가 없습니다. 새 연구 프로토콜의 WALK-FORWARD 통과 후보가 있어야 동결할 수 있습니다.</p>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        {canFreeze && <button onClick={() => void act('freeze')} disabled={loading || !Number.isSafeInteger(cycleId) || cycleId <= 0} className="rounded-lg bg-violet-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">후보 및 전략 동결</button>}
        {canRefresh && <button onClick={() => void act('refresh')} disabled={loading} className="rounded-lg border border-violet-700 px-4 py-2 text-sm text-violet-800 disabled:opacity-50">미래 데이터 준비 확인</button>}
        {canExecute && <button onClick={() => void act('execute')} disabled={loading} className="rounded-lg bg-purple-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">독립 TEST 실행</button>}
        {loading && <span className="self-center text-sm text-gray-500">처리 중...</span>}
      </div>
      {message && <p className="mt-3 whitespace-pre-wrap text-sm text-gray-700">{message}</p>}
      {error && <p className="mt-3 whitespace-pre-wrap text-sm text-red-700">{error}</p>}
      {results.length > 0 && <div className="mt-3 space-y-1 text-sm">{results.map((item, index) => <p key={index}>후보 {String(item.candidateId)} · {item.passed === true ? '통과' : item.passed === false ? '탈락' : item.reused === true ? '기존 결과 재사용' : '처리 완료'} · 거래 {String(item.totalTrades ?? '-')}회</p>)}</div>}
    </section>
  );
}
