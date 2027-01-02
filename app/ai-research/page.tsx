
'use client';

import { useEffect, useState } from 'react';
import ResearchLockboxPanel from './lockbox-panel';

const GEMINI_FALLBACK_MODELS = [
  'gemini-helium',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
] as const;

type PreflightResult = {
  ready: boolean;
  cycleId: number;
  runStatus: string;
  currentStep: string;
  requestCount: number;
  requestLimit: number;
  remainingCalls: number;
  preferredModel: string;
  apiKeyConfigured: boolean;
  models: { model: string; state: 'AVAILABLE_TO_TRY' | 'COOLDOWN'; reason: string | null; cooldownUntil: string | null; dailyQuota: boolean }[];
  blockers: string[];
  warnings: string[];
  checkedAt: string;
};


type DataReadinessResult = {
  ready: boolean;
  instrument: string;
  timeframe: string;
  candleCount: number;
  oldestCandleTime: number | null;
  latestCandleTime: number | null;
  ageHours: number | null;
  gapCount: number;
  indicatorCoveragePct: number;
  regimeCoveragePct: number;
  checks: Record<string, boolean>;
  blockers: string[];
};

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
    locked_until: string | null;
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
  reviews?: {
    generation: number;
    review: {
      overall?: string;
      ranking?: { id: string; score: number; reason: string }[];
      commonFailures?: string[];
      nextGeneration?: string[];
      keepPrinciples?: string[];
    };
    created_at: string;
  }[];
  error: string | null;
  providerStatus?: {
    code: string;
    label: string;
    detail: string;
    retryAt: string | null;
  };
  preferredGeminiModel?: string;
  geminiUsage?: {
    requestCount: number;
    plannedCalls: number;
    models?: { model: string; requestCount: number }[];
    logs?: { id: number; model: string; status: 'PENDING' | 'SUCCESS' | 'FAILED'; startedAt: string; completedAt: string | null; durationMs: number | null; httpStatus: number | null; errorMessage: string | null }[];
    cooldowns?: { model: string; reason: string; cooldownUntil: string | null; dailyQuota: boolean }[];
  };
};


export default function AIResearchPage() {
  const [cycleId, setCycleId] = useState('');
  const [latestCycleLoading, setLatestCycleLoading] = useState(false);
  const [latestCycleReady, setLatestCycleReady] = useState(false);
  const [creatingCycle, setCreatingCycle] = useState(false);
  const [preferredGeminiModel, setPreferredGeminiModel] = useState('gemini-3.5-flash-lite');
  const [data, setData] = useState<ResearchStatus | null>(null);
  const [preflight, setPreflight] = useState<PreflightResult | null>(null);
  const [dataReadiness, setDataReadiness] = useState<DataReadinessResult | null>(null);
  const [readinessLoading, setReadinessLoading] = useState(false);
  const [syncingData, setSyncingData] = useState(false);
  const [loading, setLoading] = useState(false);
  const [autoRunning, setAutoRunning] = useState(false);
  const [waitingForRetry, setWaitingForRetry] = useState(false);
  const [monitoring, setMonitoring] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [adminSecret, setAdminSecret] = useState('');
  const [authenticated, setAuthenticated] = useState(false);
  const [authLoading, setAuthLoading] = useState(true);


  useEffect(() => {
    fetch('/api/ai-research/auth', { cache: 'no-store' })
      .then((response) => response.json())
      .then((result) => setAuthenticated(result.authenticated === true))
      .catch(() => setAuthenticated(false))
      .finally(() => setAuthLoading(false));
  }, []);

  useEffect(() => {
    if (!authenticated) {
      setCycleId('');
      setLatestCycleReady(false);
      return;
    }
    void loadLatestCycle();
  }, [authenticated]);

  useEffect(() => {
    const saved = data?.preferredGeminiModel;
    if (saved && ['gemini-helium', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'].includes(saved)) {
      setPreferredGeminiModel(saved);
    }
  }, [data?.preferredGeminiModel]);

  useEffect(() => {
    if (!authenticated || !latestCycleReady) return;

    let active = true;
    const id = Number(cycleId);
    if (!Number.isSafeInteger(id) || id <= 0) return;

    async function monitor() {
      while (active) {
        try {
          const response = await fetch(
            `/api/ai-research/status?cycleId=${id}`,
            { cache: 'no-store' }
          );
          const status = await response.json();
          if (!response.ok) {
            // A temporary status API/network failure must not detach the UI
            // from an already-running durable server workflow.
            if ([408, 425, 429, 500, 502, 503, 504].includes(response.status)) {
              await new Promise((resolve) => setTimeout(resolve, 5000));
              continue;
            }
            break;
          }

          if (active) {
            setData(status);
          }

          const runStatus = status.progress?.runStatus;
          const retryAt = status.run?.locked_until;
          const waitingForRetry =
            runStatus === 'PAUSED' && Boolean(retryAt);
          const isActive =
            runStatus === 'RUNNING' ||
            runStatus === 'CREATED' ||
            waitingForRetry;

          if (active) {
            setAutoRunning(Boolean(isActive));
            setWaitingForRetry(Boolean(waitingForRetry));
          }

          // Keep quota/error telemetry fresh even while research is paused.
          // This reads our own counters and provider's last response; it does not call Gemini.
          await new Promise((resolve) => setTimeout(resolve, isActive ? 3000 : 10000));
        } catch {
          // Keep monitoring after brief connection loss; the workflow itself
          // continues independently on the server.
          await new Promise((resolve) => setTimeout(resolve, 5000));
        }
      }
    }

    void monitor();
    return () => {
      active = false;
    };
  }, [authenticated, latestCycleReady, cycleId, monitoring]);

  async function loadLatestCycle() {
    setLatestCycleLoading(true);
    setError('');
    try {
      const response = await fetch('/api/ai-research/cycles', { cache: 'no-store' });
      const result = await response.json();
      if (!response.ok || result.success !== true) {
        throw new Error(result.error || '최신 연구번호를 불러오지 못했습니다.');
      }
      const latestId = Number(result.cycle?.id);
      if (Number.isSafeInteger(latestId) && latestId > 0) {
        setCycleId(String(latestId));
        setLatestCycleReady(true);
        setPreflight(null);
        setData(null);
        setMonitoring(false);
        setMessage('최신 연구 사이클 #' + latestId + '를 자동 선택했습니다.');
      } else {
        setCycleId('');
        setLatestCycleReady(true);
        setMessage('아직 생성된 연구 사이클이 없습니다. 새 연구 사이클을 생성하세요.');
      }
    } catch (err) {
      setLatestCycleReady(false);
      setError(err instanceof Error ? err.message : '최신 연구번호 조회에 실패했습니다.');
    } finally {
      setLatestCycleLoading(false);
    }
  }

  async function login() {
    setAuthLoading(true);
    setError('');
    try {
      const response = await fetch('/api/ai-research/auth', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: adminSecret }),
      });
      const result = await response.json();
      if (!response.ok || result.success !== true) throw new Error(result.error || '로그인에 실패했습니다.');
      setAuthenticated(true);
      setAdminSecret('');
      setMessage('관리자 인증이 완료되었습니다.');
    } catch (err) {
      setError(err instanceof Error ? err.message : '로그인에 실패했습니다.');
    } finally { setAuthLoading(false); }
  }

  async function logout() {
    await fetch('/api/ai-research/auth', { method: 'DELETE' });
    setAuthenticated(false); setCycleId(''); setLatestCycleReady(false); setData(null); setMessage('로그아웃했습니다.');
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




  async function checkDataReadiness() {
    setReadinessLoading(true);
    setError('');
    try {
      const response = await fetch('/api/ai-research/data-readiness?timeframe=1H', { cache: 'no-store' });
      const result = await response.json();
      if (!response.ok || result.success !== true) {
        throw new Error(result.message || '데이터 준비 상태 조회에 실패했습니다.');
      }
      setDataReadiness(result.readiness as DataReadinessResult);
    } catch (err) {
      setError(err instanceof Error ? err.message : '데이터 준비 상태 조회에 실패했습니다.');
    } finally {
      setReadinessLoading(false);
    }
  }


  async function recalculateAllResearchRegimes(timeframe: '1H' | '4H' | '1D' = '1H') {
    let startIndex = 0;
    let totalRecords = 0;
    let updatedRecords = 0;
    let batches = 0;

    while (true) {
      let batch: any = null;
      let lastError = '시장 레짐 배치 계산에 실패했습니다.';

      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          const response = await fetch('/api/regimes/calculate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ timeframe, startIndex, batchSize: 5000 }),
          });
          const result = await response.json().catch(() => ({}));
          if (response.ok && result.success === true) {
            batch = result;
            break;
          }
          lastError = result.message || result.error || `레짐 계산 실패 (HTTP ${response.status})`;
          const retryable = response.status === 408 || response.status === 425 ||
            response.status === 429 || response.status >= 500;
          if (!retryable) throw new Error(`HTTP ${response.status}: ${lastError}`);
          if (attempt === 5) throw new Error(lastError);
        } catch (error) {
          lastError = error instanceof Error ? error.message : '레짐 계산 요청에 실패했습니다.';
          if (/HTTP 4\d\d/.test(lastError) && !/HTTP (408|425|429)/.test(lastError)) throw error;
          if (attempt === 5) throw new Error(`레짐 배치 6회 재시도 후 실패: ${lastError}`);
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(15000, 1000 * 2 ** attempt)));
      }

      if (!batch) throw new Error(lastError);
      const reportedTotal = Number(batch.totalRecords ?? 0);
      const processed = Number(batch.processed ?? 0);
      const nextIndex = Number(batch.nextIndex ?? -1);
      if (!Number.isSafeInteger(reportedTotal) || reportedTotal <= 0 ||
          !Number.isSafeInteger(processed) || processed <= 0 ||
          !Number.isSafeInteger(nextIndex) || nextIndex !== startIndex + processed) {
        throw new Error('레짐 계산 배치 진행 위치가 올바르지 않습니다. 데이터 일부만 갱신됐을 수 있습니다.');
      }
      if (batches > 0 && reportedTotal !== totalRecords) {
        throw new Error('계산 도중 전체 캔들 수가 변경됐습니다. 데이터 준비 상태를 다시 확인해야 합니다.');
      }
      totalRecords = reportedTotal;
      updatedRecords += Number(batch.inserted ?? 0);
      startIndex = nextIndex;
      batches += 1;
      setMessage(`3/4 전체 과거 시장 레짐 재계산 중... ${startIndex.toLocaleString()} / ${totalRecords.toLocaleString()}개 (${(startIndex / totalRecords * 100).toFixed(1)}%)`);
      if (batch.completed === true || startIndex >= totalRecords) break;
      if (batches > Math.ceil(totalRecords / 5000) + 1) {
        throw new Error('레짐 계산 배치 수가 예상 범위를 초과했습니다. 중단하고 DB 커버리지를 확인해야 합니다.');
      }
    }
    if (startIndex !== totalRecords) {
      throw new Error(`레짐 전체 재계산 미완료: ${startIndex} / ${totalRecords}`);
    }
    return { totalRecords, processed: startIndex, inserted: updatedRecords, batches };
  }

  async function verifyResearchDataReadiness() {
    const response = await fetch('/api/ai-research/data-readiness?timeframe=1H', { cache: 'no-store' });
    const result = await response.json();
    if (!response.ok || result.success !== true) {
      throw new Error(result.message || '데이터 준비 상태 조회에 실패했습니다.');
    }
    setDataReadiness(result.readiness as DataReadinessResult);
    if (!result.readiness?.ready) {
      throw new Error((result.readiness?.blockers ?? ['연구 데이터 준비가 완료되지 않았습니다.']).join('\\n'));
    }
    return result.readiness as DataReadinessResult;
  }

  async function syncResearchData() {
    if (syncingData || loading || autoRunning) return;
    setSyncingData(true);
    setError('');
    setMessage('1/4 최신 확정 BTC 1시간봉을 OKX에서 동기화하고 있습니다.');
    try {
      const refreshResponse = await fetch('/api/market-data/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ timeframe: '1H', limit: 300 }) });
      const refresh = await refreshResponse.json();
      if (!refreshResponse.ok || refresh.success !== true) throw new Error(refresh.message || '최신 캔들 동기화에 실패했습니다.');
      const startIndex = Math.max(0, Number(refresh.databaseTotal ?? 0) - 300);
      setMessage('2/4 전체 과거 데이터를 기준으로 최신 구간 지표를 재계산하고 있습니다.');
      const indicatorResponse = await fetch('/api/indicators/calculate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ timeframe: '1H', startIndex, batchSize: 5000 }) });
      const indicators = await indicatorResponse.json();
      if (!indicatorResponse.ok || indicators.success !== true) throw new Error(indicators.message || '지표 재계산에 실패했습니다.');
      const regimes = await recalculateAllResearchRegimes('1H');
      setMessage('4/4 전체 데이터 준비 상태를 최종 검증하고 있습니다.');
      const readiness = await verifyResearchDataReadiness();
      setMessage('전체 데이터 갱신 및 검증 완료\\n확정 캔들 ' + refresh.confirmed + '개 수신 · DB 전체 ' + refresh.databaseTotal + '개\\n지표 ' + indicators.savedRecords + '개 갱신 · 레짐 ' + regimes.processed.toLocaleString() + '/' + regimes.totalRecords.toLocaleString() + '개 재계산\\n레짐 커버리지 ' + readiness.regimeCoveragePct.toFixed(2) + '% · 배치 ' + regimes.batches + '회\\nGemini 호출 및 연구 시작은 수행하지 않았습니다.');
    } catch (err) {
      setError(err instanceof Error ? err.message : '데이터 동기화 중 오류가 발생했습니다.');
    } finally {
      setSyncingData(false);
    }
  }
  async function createResearchCycle() {
    if (creatingCycle || loading || autoRunning) return;
    setCreatingCycle(true);
    setError('');
    setMessage('새 연구 사이클 생성 전 데이터 준비 상태를 확인하고 있습니다.');
    try {
      setMessage('1/4 최신 확정 BTC 1시간봉을 OKX에서 동기화하고 있습니다.');
      const refreshResponse = await fetch('/api/market-data/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeframe: '1H', limit: 300 }),
      });
      const refresh = await refreshResponse.json();
      if (!refreshResponse.ok || refresh.success !== true) {
        throw new Error(refresh.message || '최신 캔들 동기화에 실패했습니다.');
      }

      setMessage('2/4 최신 구간의 지표를 재계산하고 있습니다.');
      const startIndex = Math.max(0, Number(refresh.databaseTotal ?? 0) - 300);
      const indicatorResponse = await fetch('/api/indicators/calculate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeframe: '1H', startIndex, batchSize: 5000 }),
      });
      const indicators = await indicatorResponse.json();
      if (!indicatorResponse.ok || indicators.success !== true) {
        throw new Error(indicators.message || '지표 재계산에 실패했습니다.');
      }

      const regimes = await recalculateAllResearchRegimes('1H');
      setMessage('4/4 전체 데이터 준비 상태를 최종 검증하고 있습니다.');
      const readiness = await verifyResearchDataReadiness();

      const response = await fetch('/api/ai-research/cycles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cycleName: '자율 BTC 연구 ' + new Date().toISOString(),
          instrument: 'BTC-USDT',
          timeframe: '1H',
          researchConfig: { candidateCount: 8, maxGenerations: 6 },
        }),
      });
      const result = await response.json();
      if (!response.ok || result.success !== true || !result.cycle?.id) {
        throw new Error(result.message || result.error || '새 연구 사이클 생성에 실패했습니다.');
      }
      const createdId = Number(result.cycle.id);
      setCycleId(String(createdId));
      setLatestCycleReady(true);
      setPreflight(null);
      setData(null);
      setMonitoring(false);
      setAutoRunning(false);
      setMessage('새 연구 사이클 #' + createdId + ' 생성 완료. 최신 캔들 ' + refresh.confirmed + '개 확인 · 지표 ' + indicators.savedRecords + '개 갱신 · 레짐 ' + regimes.processed.toLocaleString() + '/' + regimes.totalRecords.toLocaleString() + '개 재계산 · 커버리지 ' + readiness.regimeCoveragePct.toFixed(2) + '% · 레짐 v2 · 후보 8개/세대 · 최대 6세대. Gemini 호출 및 연구 시작은 아직 수행하지 않았습니다.');
    } catch (err) {
      setError(err instanceof Error ? err.message : '새 연구 사이클 생성에 실패했습니다.');
    } finally {
      setCreatingCycle(false);
    }
  }

  async function checkPreflight(id = Number(cycleId)) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('올바른 연구 번호를 입력해 주세요.');
    const response = await fetch(
      `/api/ai-research/preflight?cycleId=${id}&preferredModel=${encodeURIComponent(preferredGeminiModel)}`,
      { cache: 'no-store' }
    );
    const result = await response.json();
    if (!response.ok || result.success !== true) throw new Error(result.error || '재개 전 점검에 실패했습니다.');
    setPreflight(result.preflight as PreflightResult);
    return result.preflight as PreflightResult;
  }

  async function runResearch() {
    const id = Number(cycleId);

    if (!Number.isSafeInteger(id) || id <= 0) {
      setError('올바른 연구 번호를 입력해 주세요.');
      return;
    }

    setLoading(true);
    setError('');
    setMessage('Gemini API 호출 없이 재개 전 점검을 진행하고 있습니다.');

    try {
      const check = await checkPreflight(id);
      if (!check.ready) throw new Error(check.blockers.join('\n'));
      setMessage('내부 점검 통과. 백그라운드 연구 시작 요청을 전달하고 있습니다.');
      const response = await fetch('/api/ai-research/background', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cycleId: id, preferredModel: preferredGeminiModel }),
      });
      const result = await response.json();

      if (!response.ok || result.success !== true) {
        throw new Error(result.error || '백그라운드 연구를 시작하지 못했습니다.');
      }

      setMonitoring(true);
      const serverRunStatus = String(result.status ?? 'RUNNING');
      const serverIsActive = serverRunStatus === 'RUNNING' || serverRunStatus === 'CREATED';
      setAutoRunning(serverIsActive);
      setMessage(result.message || (serverIsActive
        ? '백그라운드 연구가 실행 중입니다.'
        : '서버가 연구 상태를 확인했습니다.'));
      await loadStatus(id);
    } catch (err) {
      setMonitoring(false);
      setAutoRunning(false);
      setError(err instanceof Error ? err.message : '백그라운드 연구를 시작하지 못했습니다.');
    } finally {
      setLoading(false);
    }
  }

  async function stopResearch() {
    const id = Number(cycleId);
    if (!Number.isSafeInteger(id) || id <= 0) return;

    setLoading(true);
    setError('');
    setMessage('서버에 안전한 중지 요청을 전달하고 있습니다.');

    try {
      const response = await fetch('/api/ai-research/background/pause', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cycleId: id }),
      });
      const result = await response.json();

      if (!response.ok || result.success !== true) {
        throw new Error(result.error || '백그라운드 연구를 중지하지 못했습니다.');
      }

      setMonitoring(false);
      setAutoRunning(false);
      setMessage(result.message || '백그라운드 연구를 일시 중지했습니다.');
      await loadStatus(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '중지 요청에 실패했습니다.');
    } finally {
      setLoading(false);
    }
  }

  async function runWalkForward() {
    const id = Number(cycleId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      setError('올바른 연구 번호를 입력해 주세요.');
      return;
    }
    setLoading(true);
    setError('');
    setMessage('WALK-FORWARD 시간순 구간 검증을 진행하고 있습니다. Gemini는 호출하지 않습니다.');
    try {
      let batch = 0;
      let hasMore = true;
      let evaluated = 0;
      let passed = 0;
      let rejected = 0;
      let warning = '';
      let message = '';
      while (hasMore) {
        batch += 1;
        const response = await fetch('/api/ai-research/walk-forward', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cycleId: id }),
        });
        const result = await response.json();
        if (!response.ok || result.success !== true) {
          throw new Error(result.error || 'WALK-FORWARD 검증에 실패했습니다.');
        }
        evaluated += Number(result.summary?.evaluated ?? 0);
        passed += Number(result.summary?.passed ?? 0);
        rejected += Number(result.summary?.rejected ?? 0);
        warning = result.warning ?? warning;
        message = result.message ?? message;
        hasMore = result.hasMore === true;
        if (batch >= 10 && hasMore) throw new Error('WALK-FORWARD 배치 안전 한도에 도달했습니다.');
      }
      setMessage(`${message}\n평가 ${evaluated}개 · 통과 ${passed}개 · 탈락 ${rejected}개\n${warning}`);
      await loadStatus(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'WALK-FORWARD 검증 중 오류가 발생했습니다.');
    } finally {
      setLoading(false);
    }
  }

  async function runFinalTest() {
    const id = Number(cycleId);
    if (!Number.isInteger(id) || id <= 0) { setError('올바른 연구 번호를 입력해 주세요.'); return; }
    setLoading(true);
    setError('');
    try {
      setMessage('1/2 WALK-FORWARD 검증을 먼저 실행합니다. Gemini는 호출하지 않습니다.');
      let walkForwardBatch = 0;
      let walkForwardHasMore = true;
      let walkForwardEvaluated = 0;
      let walkForwardPassed = 0;
      let walkForwardRejected = 0;
      let walkForwardWarning = '';
      let walkForwardMessage = '';
      while (walkForwardHasMore) {
        walkForwardBatch += 1;
        const walkForwardResponse = await fetch('/api/ai-research/walk-forward', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cycleId: id }),
        });
        const walkForward = await walkForwardResponse.json();
        if (!walkForwardResponse.ok || walkForward.success !== true) {
          throw new Error(walkForward.error || 'WALK-FORWARD 검증에 실패했습니다.');
        }
        walkForwardEvaluated += Number(walkForward.summary?.evaluated ?? 0);
        walkForwardPassed += Number(walkForward.summary?.passed ?? 0);
        walkForwardRejected += Number(walkForward.summary?.rejected ?? 0);
        walkForwardWarning = walkForward.warning ?? walkForwardWarning;
        walkForwardMessage = walkForward.message ?? walkForwardMessage;
        walkForwardHasMore = walkForward.hasMore === true;
        if (walkForwardBatch >= 10 && walkForwardHasMore) throw new Error('WALK-FORWARD 배치 안전 한도에 도달했습니다.');
      }

      if (walkForwardPassed === 0) {
        await loadStatus(id);
        setMessage(
          'WALK-FORWARD 검증이 완료되었지만 통과 후보가 없습니다. 독립 TEST는 실행하지 않았습니다.\n' +
          `평가 ${walkForwardEvaluated}개 · 통과 0개 · 탈락 ${walkForwardRejected}개\n` +
          (walkForwardWarning || '기존 검증 기준을 유지합니다.')
        );
        return;
      }

      setMessage(
        '2/2 WALK-FORWARD 통과 후보의 독립 TEST를 진행합니다.\n' +
        walkForwardMessage +
        `\nWALK-FORWARD 평가 ${walkForwardEvaluated}개 · 통과 ${walkForwardPassed}개 · 탈락 ${walkForwardRejected}개`
      );

      let batch = 0;
      let hasMore = true;
      while (hasMore) {
        batch += 1;
        const response = await fetch('/api/ai-research/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cycleId: id }),
        });
        const result = await response.json();
        if (!response.ok || result.success !== true) {
          throw new Error(result.error || '최종 TEST 평가에 실패했습니다.');
        }
        hasMore = result.hasMore === true;
        setMessage(`독립 TEST 평가 진행 중... ${batch}번째 묶음 / 이번 묶음 ${result.summary?.evaluated ?? 0}개 처리`);
        if (batch >= 100) throw new Error('안전 제한으로 100개 묶음 이후 중지했습니다. 상태를 확인한 뒤 다시 실행해 주세요.');
      }
      setMessage('WALK-FORWARD 검증 및 적격 후보의 독립 TEST 평가가 완료되었습니다. 이제 최종 전략을 선정할 수 있습니다.');
      await loadStatus(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'WALK-FORWARD / 독립 TEST 평가 중 오류가 발생했습니다.');
    } finally {
      setLoading(false);
    }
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

      const summary = result.summary;
      const summaryText = summary
        ? `\n\nTEST 현황: 전체 ${summary.candidateCount}개 · 평가 완료 ${summary.testedCount}개 · 통과 ${summary.passedCount}개 · 탈락 ${summary.rejectedCount}개 · 미평가 ${summary.pendingCount}개`
        : '';
      const resultLines = Array.isArray(result.testResults)
        ? result.testResults.map((item: {
            candidateId: number;
            strategyName: string;
            testStatus: string;
            totalReturnPct: number | null;
            profitFactor: number | null;
            maxDrawdownPct: number | null;
            totalTrades: number | null;
            rejectionReason: string | null;
            targetRegime?: { trend?: string; volatility?: string } | null;
            allMarketMetrics?: { totalReturnPct?: number; profitFactor?: number | null; totalTrades?: number } | null;
          }) => {
            const status = item.testStatus === 'PASSED' ? 'TEST 통과' : item.testStatus === 'REJECTED' ? 'TEST 탈락' : 'TEST 미평가';
            const value = (number: number | null | undefined) => number === null || number === undefined ? '미측정' : number.toFixed(2);
            const reason = item.rejectionReason ? `\n탈락 사유: ${item.rejectionReason}` : '';
            const regime = item.targetRegime ? `\n목표 레짐: ${item.targetRegime.trend ?? '-'} / ${item.targetRegime.volatility ?? '-'}` : '';
            const baseline = item.allMarketMetrics ? `\n전체 시장 기준: 수익률 ${value(item.allMarketMetrics.totalReturnPct)}% · PF ${value(item.allMarketMetrics.profitFactor)} · 거래 ${item.allMarketMetrics.totalTrades ?? '미측정'}회` : '';
            return `후보 ${item.candidateId} · ${item.strategyName} · ${status}${regime}\n목표 레짐 적용 성과: 수익률 ${value(item.totalReturnPct)}% · PF ${value(item.profitFactor)} · MDD ${value(item.maxDrawdownPct)}% · 거래 ${item.totalTrades ?? '미측정'}회${baseline}${reason}`;
          })
        : [];
      const selectedText = result.status === 'SELECTED' && result.selectedStrategy
        ? `\n\n선정 후보: ${result.selectedStrategy.strategyName}`
        : '';
      setMessage(`${result.message}${summaryText}${selectedText}${resultLines.length ? '\n\n후보별 독립 TEST 결과\n' + resultLines.join('\n\n') : ''}`);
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
    TESTING: '최종 검증 대기',
    AWAITING_FUTURE_TEST: '미래 독립 TEST 대기',
    REJECTED: '탈락',
    GENERATED: '생성됨',
    GENERATE: '전략 생성',
    EVALUATE: '전략 평가',
    FINAL_VALIDATION: '최종 검증',
    INITIALIZE: '초기화',
    NOT_STARTED: '시작 전',
  };

  function label(value: string) {
    return statusLabel[value] || value || '-';
  }

  return (
    <main className="research-page">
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
          </div>
        )}
      </section>

      {authenticated && <section className="rounded-xl border p-5">
        <h2 className="mb-3 text-lg font-semibold">연구 제어</h2>

        <div className="mb-2 flex items-center justify-between gap-3">
          <label className="block text-sm text-gray-600">
            연구 번호
          </label>
          <button
            onClick={() => void loadLatestCycle()}
            disabled={latestCycleLoading || autoRunning}
            className="text-xs font-medium text-blue-700 underline disabled:opacity-50"
          >
            {latestCycleLoading ? '최신 번호 확인 중...' : '최신 번호 불러오기'}
          </button>
        </div>

        <input
          type="number"
          min="1"
          value={cycleId}
          disabled={autoRunning || !latestCycleReady || latestCycleLoading}
          onChange={(event) => setCycleId(event.target.value)}
          className="mb-2 w-full rounded-lg border px-3 py-2"
        />
        <button
          onClick={createResearchCycle}
          disabled={creatingCycle || loading || autoRunning || !latestCycleReady || latestCycleLoading}
          className="mb-4 rounded-lg bg-indigo-600 px-4 py-2 font-medium text-white disabled:opacity-50"
        >
          {creatingCycle ? '새 연구 사이클 생성 중...' : '새 연구 사이클 생성'}
        </button>

        <label className="mb-2 mt-1 block text-sm text-gray-600">
          연구에 사용할 Gemini 우선 모델
        </label>
        <select
          value={preferredGeminiModel}
          onChange={(event) => setPreferredGeminiModel(event.target.value)}
          disabled={loading || autoRunning}
          className="mb-3 w-full rounded-lg border bg-white px-3 py-2"
        >
          <option value="gemini-helium">Gemini Helium 우선 (권장)</option>
          <option value="gemini-4-hydrogen">Gemini 4 Hydrogen 우선</option>
          <option value="gemini-3.8-flash">Gemini 3.8 Flash 우선 (현재 무료 한도 초과 이력)</option>
          <option value="gemini-3.6-flash">Gemini 3.6 Flash 우선 (신규 검증 후보 · 20회/일)</option>
          <option value="gemini-3.5-flash-lite">Gemini 3.5 Flash Lite 우선 (권장 · 500회/일)</option>
        </select>
        <p className="mb-3 text-xs text-gray-500">
          선택한 모델만 사용하며 다른 모델로 자동 전환하지 않습니다. 일시적인 Gemini 오류(서버 혼잡·네트워크·시간 초과·요청 제한·잘못된 응답)는 같은 모델로 1분 후 자동 재시도합니다. 무료 일일 한도 초과처럼 복구 시각을 알 수 없는 오류는 안전하게 대기하며, 한도 복구 후 같은 모델로 재개해야 합니다.
          새 모델은 아직 실측 검증 전이며, 선택만으로 호출하지 않습니다. 연구 재개를 눌렀을 때 실제 Gemini 요청이 발생합니다.
        </p>
        <section className="mb-4 rounded-lg border border-indigo-200 bg-indigo-50 p-3 text-sm text-gray-800">
          <h3 className="mb-2 font-semibold">Gemini 모델 검증 기준 · 100점</h3>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-3">
            <span>응답 안정성 <b>15점</b></span>
            <span>JSON 정확성 <b>10점</b></span>
            <span>전략 다양성 <b>20점</b></span>
            <span>레짐 적합성 <b>20점</b></span>
            <span>TRAIN·VALIDATION 품질 <b>25점</b></span>
            <span>시간·토큰 효율 <b>10점</b></span>
          </div>
          <p className="mt-2 text-xs leading-5 text-gray-600">
            모델 비교 점수와 전략 합격은 별도입니다. 모델은 동일 프롬프트·동일 입력으로 비교하고, 전략은 기존 TRAIN → VALIDATION → WALK-FORWARD → 독립 TEST 기준을 그대로 적용합니다. TEST 결과는 모델·전략 튜닝에 사용하지 않습니다. 실제 호출 검증은 무료 한도를 소비하므로 별도 실행 승인 전에는 자동으로 시작하지 않습니다.
          </p>
        </section>

        <div className="mb-4 flex flex-wrap gap-3">
          <button onClick={syncResearchData} disabled={syncingData || loading || autoRunning} className="rounded-lg bg-emerald-600 px-4 py-2 font-medium text-white disabled:opacity-50">
            {syncingData ? '최신 데이터 동기화 중...' : '최신 데이터 동기화 · 지표 · 레짐 일괄 갱신'}
          </button>
          <button onClick={checkDataReadiness} disabled={readinessLoading || syncingData} className="rounded-lg border px-4 py-2 disabled:opacity-50">
            {readinessLoading ? '확인 중...' : '데이터 준비 상태 확인'}
          </button>
        </div>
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
            onClick={() => {
              setLoading(true);
              setError('');
              setMessage('Gemini API 호출 없이 재개 전 점검 중입니다.');
              checkPreflight()
                .then((result) => setMessage(result.ready
                  ? '내부 점검 통과. 단, Google의 실제 무료 잔여 한도는 API 호출 전 확인할 수 없습니다.'
                  : '재개 차단 조건이 발견되었습니다. 아래 점검 결과를 확인해 주세요.'))
                .catch((err) => setError(err instanceof Error ? err.message : '재개 전 점검에 실패했습니다.'))
                .finally(() => setLoading(false));
            }}
            disabled={loading || autoRunning}
            className="rounded-lg border border-amber-600 px-4 py-2 text-amber-800 disabled:opacity-50"
          >
            재개 전 점검
          </button>

          <button
            onClick={runResearch}
            disabled={loading || autoRunning}
            className="rounded-lg bg-blue-600 px-4 py-2 font-medium text-white disabled:opacity-50"
          >
            {waitingForRetry ? '재시도 대기 중...' : autoRunning ? '연구 진행 중...' : '자동 연구 시작 / 이어서 실행'}
          </button>

          {autoRunning && (
            <button
              onClick={stopResearch}
              className="rounded-lg border border-red-600 px-4 py-2 text-red-700"
            >
              {waitingForRetry ? '예약된 재시도 취소' : '백그라운드 연구 중지'}
            </button>
          )}

          <button
            onClick={runWalkForward}
            disabled={loading || autoRunning}
            className="rounded-lg border border-indigo-600 px-4 py-2 text-indigo-700 disabled:opacity-50"
          >
            WALK-FORWARD 검증
          </button>

          <p className="self-center text-sm text-violet-800">미래 독립 TEST는 상단 Lockbox에서만 동결·실행합니다.</p>

          <button
            onClick={selectStrategy}
            disabled={loading || autoRunning}
            className="rounded-lg border border-green-600 px-4 py-2 text-green-700 disabled:opacity-50"
          >
            최종 전략 선정
          </button>
        </div>


        {dataReadiness && (
          <div className={`mt-4 rounded-lg border p-4 ${dataReadiness.ready ? 'border-green-300 bg-green-50' : 'border-amber-300 bg-amber-50'}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold">{dataReadiness.ready ? '연구 데이터 준비 완료' : '연구 데이터 준비 미완료 · 새 연구 차단'}</p>
              <span className="text-xs text-gray-600">{dataReadiness.instrument} · {dataReadiness.timeframe}</span>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
              <p>확정 캔들 <strong>{dataReadiness.candleCount.toLocaleString('ko-KR')}개</strong></p>
              <p>최신 캔들 경과 <strong>{dataReadiness.ageHours === null ? '없음' : dataReadiness.ageHours.toFixed(1) + '시간'}</strong></p>
              <p>시간 누락 <strong>{dataReadiness.gapCount}건</strong></p>
              <p>지표 커버리지 <strong>{dataReadiness.indicatorCoveragePct.toFixed(2)}%</strong></p>
              <p>레짐 커버리지 <strong>{dataReadiness.regimeCoveragePct.toFixed(2)}%</strong></p>
            </div>
            {dataReadiness.blockers.length > 0 && (
              <div className="mt-3 space-y-1 text-sm text-amber-900">
                <p className="font-semibold">먼저 해결할 항목</p>
                {dataReadiness.blockers.map((item, index) => <p key={index}>• {item}</p>)}
              </div>
            )}
            <p className="mt-3 text-xs text-gray-600">이 조회는 데이터베이스만 확인하며 Gemini를 호출하거나 연구를 시작하지 않습니다.</p>
          </div>
        )}


        {message && (
          <p className="mt-4 whitespace-pre-wrap rounded-lg bg-gray-100 p-3 text-sm">
            {message}
          </p>
        )}

        {preflight && (
          <div className={`mt-4 rounded-lg border p-4 ${preflight.ready ? 'border-green-300 bg-green-50' : 'border-red-300 bg-red-50'}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold">{preflight.ready ? '재개 전 점검 통과' : '재개 전 점검 차단'}</p>
              <span className="text-xs text-gray-600">확인: {new Date(preflight.checkedAt).toLocaleString('ko-KR')}</span>
            </div>
            <p className="mt-1 text-sm">Gemini 호출량: {preflight.requestCount}회 · 내부 호출 상한: 없음 · API 키: {preflight.apiKeyConfigured ? '설정됨' : '미설정'}</p>
            <div className="mt-3 space-y-2">
              {preflight.models.map((item) => (
                <div key={item.model} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span>{item.model}</span>
                  <span className={item.state === 'COOLDOWN' ? 'text-amber-800' : 'text-green-800'}>
                    {item.state === 'COOLDOWN'
                      ? `제외 · ${item.reason ?? '대기 중'}${item.cooldownUntil ? ' · ' + new Date(item.cooldownUntil).toLocaleString('ko-KR') + '까지' : ''}`
                      : '호출 시도 가능(실제 Google 한도 미확인)'}
                  </span>
                </div>
              ))}
            </div>
            {preflight.blockers.length > 0 && (
              <div className="mt-3">
                <p className="text-sm font-semibold text-red-800">차단 사유</p>
                {preflight.blockers.map((item, index) => <p key={index} className="mt-1 text-sm text-red-800">• {item}</p>)}
              </div>
            )}
            {preflight.warnings.length > 0 && (
              <div className="mt-3">
                <p className="text-sm font-semibold text-amber-900">주의 사항</p>
                {preflight.warnings.map((item, index) => <p key={index} className="mt-1 text-sm text-amber-900">• {item}</p>)}
              </div>
            )}
            <p className="mt-3 text-xs text-gray-600">이 점검은 연구소 DB와 설정만 확인합니다. Gemini API를 호출하지 않으며, Google 측 무료 한도 잔여량도 조회하지 않습니다.</p>
          </div>
        )}

        {error && (
          <p className="mt-4 whitespace-pre-wrap text-sm text-red-600">
            {error}
          </p>
        )}
      </section>}

      {authenticated && <ResearchLockboxPanel cycleId={Number(cycleId)} />}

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

          {data.geminiUsage && (
            <section className="rounded-xl border p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-semibold">연구소에서 추적한 Gemini 호출</h2>
                  <p className="mt-1 text-xs text-gray-500">서버 상태를 3~10초 간격으로 자동 갱신 · 조회 자체는 Gemini 요청을 소비하지 않음</p>
                </div>
                <span className="font-semibold tabular-nums">{data.geminiUsage.requestCount}회 · 일시 오류 시 60초 후 자동 재시도</span>
              </div>
              <p className="mt-2 text-xs text-gray-500">
                성공·실패를 포함한 실제 요청 시도 횟수입니다. 선택 모델 하나만 호출하며, 일시적인 연결·서버 오류는 60초 후 같은 모델로 자동 재시도하며, 모델 자동 전환은 하지 않습니다. Google AI Studio의 무료 일일·분당 한도는 별도로 적용됩니다.
              </p>
              <div className="mt-3 rounded-lg bg-gray-50 p-3">
                <p className="mb-1 text-sm font-medium">Gemini 모델별 누적 호출 내역</p>
                <p className="mb-3 text-xs text-gray-500">한 번의 연구 단계에서는 선택한 모델 하나만 호출합니다. 실패해도 다른 모델로 자동 전환하지 않으며, 일시 오류는 자동 재시도하며, Google 무료 일일 한도 소진은 한도 복구 후 사용자가 재개해야 합니다.</p>
                <div className="space-y-2">
                  {GEMINI_FALLBACK_MODELS.map((model, index) => {
                    const usage = data.geminiUsage?.models?.find((item) => item.model === model);
                    return (
                      <div key={model} className="flex flex-wrap items-center justify-between gap-3 text-sm">
                        <span className="break-all"><span className="mr-2 text-gray-500">모델</span>{model}</span>
                        <span className="shrink-0 font-medium tabular-nums">{usage?.requestCount ?? 0}회 시도</span>
                      </div>
                    );
                  })}
                </div>
                <p className="mt-3 text-xs text-gray-500">호출 수 0회는 아직 해당 모델로 요청을 시도하지 않았다는 뜻이며, 모델 지원 또는 무료 한도 잔여를 의미하지 않습니다.</p>
                {data.geminiUsage.cooldowns && data.geminiUsage.cooldowns.length > 0 && (
                  <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
                    <p className="font-semibold text-amber-900">모델별 자동 제외 / 대기</p>
                    {data.geminiUsage.cooldowns.map((item) => (
                      <p key={item.model} className="mt-1 text-amber-800">
                        {item.model}: {item.reason}
                        {item.dailyQuota ? ' · Google 한도 복구 확인 필요' : item.cooldownUntil ? ' · 재시도 가능: ' + new Date(item.cooldownUntil).toLocaleString('ko-KR') : ''}
                      </p>
                    ))}
                  </div>
                )}
              </div>
              <div className="mt-4 rounded-lg border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-semibold">실시간 Gemini 요청 기록</p>
                  <span className="text-xs text-gray-500">최근 30건 · 3~10초 간격 갱신</span>
                </div>
                <p className="mt-1 text-xs text-gray-500">연구소 서버가 기록한 실제 요청입니다. ‘API 응답 성공’은 HTTP 응답 성공을 뜻하며, AI 분석 결과의 유효성까지 보증하지는 않습니다.</p>
                {data.geminiUsage.logs && data.geminiUsage.logs.length > 0 ? (
                  <div className="mt-3 space-y-2">
                    {data.geminiUsage.logs.map((log) => (
                      <div key={log.id} className="rounded-lg bg-gray-50 p-3 text-sm">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium break-all">{log.model}</span>
                          <span className={log.status === 'SUCCESS' ? 'font-medium text-green-700' : log.status === 'FAILED' ? 'font-medium text-red-700' : 'font-medium text-amber-700'}>
                            {log.status === 'SUCCESS' ? 'API 응답 성공' : log.status === 'FAILED' ? '실패' : '응답 대기 중'}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-gray-600">
                          <span>시작: {new Date(log.startedAt).toLocaleString('ko-KR')}</span>
                          {log.durationMs !== null && <span>소요: {(log.durationMs / 1000).toFixed(1)}초</span>}
                          {log.httpStatus !== null && <span>HTTP {log.httpStatus}</span>}
                        </div>
                        {log.errorMessage && <p className="mt-2 break-words text-xs text-red-700">{log.errorMessage}</p>}
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="mt-3 text-sm text-gray-500">아직 기록된 요청이 없습니다. 다음 실제 연구 요청부터 표시됩니다.</p>
                )}
              </div>
            </section>
          )}

          {data.providerStatus && (
            <section className={`rounded-xl border p-5 ${data.providerStatus.code === 'DAILY_LIMIT' || data.providerStatus.code === 'RATE_LIMIT' ? 'border-amber-400 bg-amber-50' : 'bg-gray-50'}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-semibold">Gemini API / 무료 한도 상태</h2>
                <a href="https://aistudio.google.com/usage?timeRange=last-28-days&tab=rate-limit" target="_blank" rel="noreferrer" className="text-sm text-blue-700 underline">Google AI Studio에서 실제 한도 확인</a>
              </div>
              <p className="mt-2 font-medium">{data.providerStatus.label}</p>
              <p className="mt-1 text-sm text-gray-600">{data.providerStatus.detail}</p>
              <p className="mt-2 text-xs text-gray-500">참고: Google은 무료 API의 남은 요청 수를 외부 앱이 읽는 공개 API를 제공하지 않습니다. 이 화면은 이 연구소가 보낸 요청 수와 마지막 Gemini 응답을 실시간에 가깝게 표시합니다. Google 측 사용량 그래프는 반영 지연이 있을 수 있습니다.</p>
              {data.providerStatus.retryAt && (
                <p className="mt-2 text-sm">
                  자동 재시도 예정: {new Date(data.providerStatus.retryAt).toLocaleString('ko-KR')}
                </p>
              )}
              {data.providerStatus.code === 'DAILY_LIMIT' && (
                <p className="mt-2 text-sm font-medium text-amber-800">
                  자동 재시도는 중지되어 있습니다. Google AI Studio에서 한도 복구를 직접 확인한 뒤 ‘자동 연구 시작 / 이어서 실행’을 눌러 주세요.
                </p>
              )}
            </section>
          )}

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

          {data.reviews && data.reviews.length > 0 && (
            <section className="rounded-xl border p-5">
              <h2 className="mb-4 text-lg font-semibold">Gemini 세대별 전략 평가</h2>
              <div className="space-y-4">
                {data.reviews.map((item) => (
                  <div key={item.generation} className="border-b pb-4 last:border-b-0">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="font-semibold">{item.generation}세대 평가</h3>
                      <span className="text-xs text-gray-500">{new Date(item.created_at).toLocaleString('ko-KR')}</span>
                    </div>
                    {item.review?.overall && <p className="mt-2 text-sm">{item.review.overall}</p>}
                    {item.review?.ranking && item.review.ranking.length > 0 && (
                      <div className="mt-2 space-y-1">
                        {item.review.ranking.map((rank) => (
                          <p key={rank.id} className="text-sm">
                            <strong>{rank.id}</strong> · 점수 {rank.score}/100 · {rank.reason}
                          </p>
                        ))}
                      </div>
                    )}
                    {item.review?.commonFailures && item.review.commonFailures.length > 0 && (
                      <p className="mt-2 text-sm text-gray-600">공통 약점: {item.review.commonFailures.join(' / ')}</p>
                    )}
                    {item.review?.nextGeneration && item.review.nextGeneration.length > 0 && (
                      <div className="mt-2 text-sm">
                        <strong>다음 세대 개선 지시</strong>
                        <ul className="ml-5 list-disc">
                          {item.review.nextGeneration.map((tip, index) => <li key={index}>{tip}</li>)}
                        </ul>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {data.error && (
            <section className="rounded-xl border border-red-300 p-5">
              <h2 className="font-semibold text-red-600">최근 오류 / 중단 사유</h2>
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
