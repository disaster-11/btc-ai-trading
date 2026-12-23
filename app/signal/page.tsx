'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

type AnyRecord = Record<string, any>;
type Signal = {
  verdict: 'LONG' | 'SHORT' | 'WAIT';
  score: number;
  confidence: number;
  reasons: string[];
  warnings: string[];
  components: { label: string; score: number; detail: string }[];
  updatedAt: string;
  price: number;
  flowMetrics: { buySharePct: number | null; imbalancePct: number | null; flowSource: string; windows: Array<{ minutes: number; buySharePct: number | null; sellSharePct: number | null; count: number; coverageMs: number; complete: boolean }> };
  entry: {
    status: 'READY_TO_WATCH' | 'WAIT' | 'BLOCKED';
    side: 'LONG' | 'SHORT' | 'NONE';
    title: string;
    conditions: string[];
    missing: string[];
    reference: string;
    invalidation: string;
    zone: { lower: number | null; upper: number | null; distancePct: number | null; inside: boolean };
    candleCloseTimes: { h1: number | null; m15: number | null; m5: number | null };
  };
};

const n = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};
const money = (v: number) => '$' + v.toLocaleString('en-US', { maximumFractionDigits: 2 });
const pct = (v: number) => (v > 0 ? '+' : '') + v.toFixed(2) + '%';
const candleCloseLabel = (ts: number | null, durationMs: number) => ts === null ? '데이터 없음' : new Date(ts + durationMs).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

function buildSignal(market: AnyRecord, flow: AnyRecord): Signal {
  const components: Signal['components'] = [];
  const reasons: string[] = [];
  const warnings: string[] = [];
  let total = 0;
  let weight = 0;
  const candles = market.candles ?? {};
  const timeframeRows: Array<[string, string, number]> = [
    ['주봉', '1w', 2], ['일봉', '1d', 2], ['4시간봉', '4h', 1.5], ['1시간봉', '1h', 1],
  ];
  let bullishFrames = 0;
  let bearishFrames = 0;
  for (const [label, key, w] of timeframeRows) {
    const c = candles[key];
    if (!c) { warnings.push(label + ' 지표 데이터 없음'); continue; }
    const close = n(c.close), e20 = n(c.ema20), e50 = n(c.ema50), rsi = n(c.rsi);
    if (close === null || e20 === null || e50 === null || rsi === null) continue;
    let s = 0;
    if (close > e20) s += 1; else if (close < e20) s -= 1;
    if (e20 > e50) s += 1; else if (e20 < e50) s -= 1;
    if (rsi >= 55) s += 0.5; else if (rsi <= 45) s -= 0.5;
    if (s > 0) bullishFrames++;
    if (s < 0) bearishFrames++;
    const normalized = Math.max(-1, Math.min(1, s / 2.5));
    total += normalized * w; weight += w;
    components.push({ label, score: Math.round(normalized * 100), detail: `종가 ${money(close)} · EMA20 ${money(e20)} · EMA50 ${money(e50)} · RSI ${rsi.toFixed(1)}` });
  }

  const analytics = market.analytics ?? {};
  for (const [key, label] of [['1d', '일봉 거래량/다이버전스'], ['4h', '4시간봉 거래량/다이버전스']]) {
    const a = analytics[key];
    if (!a) continue;
    const volume = a.volume;
    let s = 0;
    if (volume?.direction === 'surge_bullish') s += 0.5;
    if (volume?.direction === 'surge_bearish') s -= 0.5;
    const div = a.divergence?.type;
    if (div === 'regular_bullish' || div === 'hidden_bullish') s += 0.5;
    if (div === 'regular_bearish' || div === 'hidden_bearish') s -= 0.5;
    if (s !== 0) {
      total += s * 0.7; weight += 0.7;
      components.push({ label, score: Math.round(s * 100), detail: [volume?.label, a.divergence?.label].filter(Boolean).join(' · ') });
    } else if (volume?.label || a.divergence?.label) {
      components.push({ label, score: 0, detail: [volume?.label, a.divergence?.label].filter(Boolean).join(' · ') });
    }
  }

  const book = flow.orderBook ?? {};
  const imbalance = n(book.imbalancePct);
  if (imbalance !== null) {
    const s = Math.max(-1, Math.min(1, imbalance / 25));
    total += s; weight += 1;
    components.push({ label: '호가 잔량', score: Math.round(s * 100), detail: `매수/매도 불균형 ${imbalance.toFixed(2)}%` });
  } else warnings.push('호가 잔량 데이터 없음');

  const trades = flow.trades ?? {};
  const buyShare = n(trades.buySharePct);
  const sellShare = n(trades.sellSharePct);
  const netTaker = n(trades.netTakerNotional);
  const flowWindows = Array.isArray(trades.windows) ? trades.windows.map((w: AnyRecord) => ({ minutes: Number(w.minutes), buySharePct: n(w.buySharePct), sellSharePct: n(w.sellSharePct), count: Number(w.count) || 0, coverageMs: Number(w.coverageMs) || 0, complete: Boolean(w.complete) })) : [];
  const liveFiveMinuteFlowReady = trades.source === 'OKX WebSocket 실시간 체결' && flowWindows.some((window: { minutes: number; complete: boolean }) => window.minutes === 5 && window.complete);
  if (!liveFiveMinuteFlowReady) warnings.push('실시간 WebSocket 5분 체결 누적이 완성되기 전입니다. 진입 확인은 보류합니다.');
  if (buyShare !== null) {
    const s = Math.max(-1, Math.min(1, (buyShare - 50) / 20));
    total += s * 1.5; weight += 1.5;
    components.push({ label: '실제 체결 흐름', score: Math.round(s * 100), detail: `공격적 매수 체결 비중 ${buyShare.toFixed(2)}% · 순 체결 ${money(netTaker ?? 0)}` });
    if (buyShare >= 60) reasons.push('실제 체결에서 공격적 매수 우세');
    if (buyShare <= 40) reasons.push('실제 체결에서 공격적 매도 우세');
  } else warnings.push('체결 데이터 없음');

  const derivatives = market.derivatives ?? {};
  const funding = n(derivatives.fundingRate?.rate);
  if (funding !== null) {
    let s = 0;
    if (funding > 0.0005) s = -0.35; else if (funding < -0.0005) s = 0.35;
    total += s * 0.5; weight += 0.5;
    components.push({ label: '펀딩비(역방향 참고)', score: Math.round(s * 100), detail: (funding * 100).toFixed(4) + '%' });
  } else warnings.push('펀딩비 데이터 없음');

  const ls = n(derivatives.longShortRatio?.ratio);
  if (ls !== null) {
    let s = 0;
    if (ls > 1.5) s = -0.25; else if (ls < 0.67) s = 0.25;
    total += s * 0.4; weight += 0.4;
    components.push({ label: '롱숏 계정 비율(역방향 참고)', score: Math.round(s * 100), detail: '롱/숏 비율 ' + ls.toFixed(3) });
  } else warnings.push('롱숏 비율 데이터 없음');

  const score = weight ? Math.round((total / weight) * 100) : 0;
  let verdict: Signal['verdict'] = 'WAIT';
  if (score >= 25 && bullishFrames >= bearishFrames) verdict = 'LONG';
  if (score <= -25 && bearishFrames >= bullishFrames) verdict = 'SHORT';
  if (verdict === 'WAIT') reasons.push('방향성 점수가 기준에 미달하거나 시간봉 방향이 충돌');
  else reasons.push(`여러 지표를 가중 합산한 방향성 점수 ${score}`);

  const flowConflict = buyShare !== null && imbalance !== null &&
    Math.sign(buyShare - 50) !== Math.sign(imbalance) &&
    Math.abs(buyShare - 50) >= 10 && Math.abs(imbalance) >= 5;
  if (flowConflict) warnings.push('호가 대기 물량과 실제 체결 방향이 서로 다릅니다. 신호 신뢰도를 낮춰 해석하세요.');

  // Entry timing is intentionally stricter than the market-direction score.
  // The REST snapshot does not contain intrabar sequence, so it cannot confirm a candle rejection/close.
  const h1 = candles['1h'] ?? {};
  const h1Close = n(h1.close), h1Ema20 = n(h1.ema20), h1Ema50 = n(h1.ema50), h1Rsi = n(h1.rsi);
  const price = n(market.price) ?? n(flow.price) ?? h1Close ?? 0;
  // Use live spot price to locate the 1H pullback zone; candle confirmation comes from closed 15m/5m bars.
  const zoneLower = h1Ema20 !== null ? h1Ema20 * (1 - 0.0035) : null;
  const zoneUpper = h1Ema20 !== null ? h1Ema20 * (1 + 0.0035) : null;
  const distancePct = h1Ema20 !== null && h1Ema20 > 0 ? (price / h1Ema20 - 1) * 100 : null;
  const nearEma = price > 0 && zoneLower !== null && zoneUpper !== null && price >= zoneLower && price <= zoneUpper;
  const m15 = candles['15m'] ?? {};
  const m5 = candles['5m'] ?? {};
  const m15Close = n(m15.close), m15Ema20 = n(m15.ema20), m15Rsi = n(m15.rsi);
  const m5Open = n(m5.open), m5Close = n(m5.close), m5Ema20 = n(m5.ema20), m5Rsi = n(m5.rsi);
  const short15m = m15Close !== null && m15Ema20 !== null && m15Close < m15Ema20 && m15Rsi !== null && m15Rsi <= 52;
  const long15m = m15Close !== null && m15Ema20 !== null && m15Close > m15Ema20 && m15Rsi !== null && m15Rsi >= 48;
  const short5m = m5Open !== null && m5Close !== null && m5Ema20 !== null && m5Close < m5Open && m5Close < m5Ema20 && m5Rsi !== null && m5Rsi <= 50;
  const long5m = m5Open !== null && m5Close !== null && m5Ema20 !== null && m5Close > m5Open && m5Close > m5Ema20 && m5Rsi !== null && m5Rsi >= 50;
  const higherBearish = ['1w', '1d', '4h'].every(key => n(candles[key]?.close) !== null && n(candles[key]?.ema20) !== null && (n(candles[key]?.close) as number) < (n(candles[key]?.ema20) as number));
  const higherBullish = ['1w', '1d', '4h'].every(key => n(candles[key]?.close) !== null && n(candles[key]?.ema20) !== null && (n(candles[key]?.close) as number) > (n(candles[key]?.ema20) as number));
  // 실제 체결을 우선하고 취소 가능한 호가 잔량은 보조 경고로만 사용합니다.
  const shortFlow = liveFiveMinuteFlowReady && sellShare !== null && sellShare >= 55;
  const longFlow = liveFiveMinuteFlowReady && buyShare !== null && buyShare >= 55;
  const shortRsi = h1Rsi !== null && h1Rsi >= 45 && h1Rsi <= 62;
  const longRsi = h1Rsi !== null && h1Rsi >= 38 && h1Rsi <= 55;
  const entryConditions: string[] = [];
  const missing: string[] = [];
  let entrySide: Signal['entry']['side'] = 'NONE';
  let entryStatus: Signal['entry']['status'] = 'WAIT';
  let title = '진입 대기';
  let reference = '1시간봉 EMA20 주변의 눌림/되돌림 여부를 관찰';
  let invalidation = '1시간봉 종가가 기준 EMA와 반대 방향으로 확정되면 현재 가정 폐기';

  if (verdict === 'SHORT') {
    entrySide = 'SHORT';
    const checks = [
      { ok: higherBearish, label: '주봉·일봉·4시간봉 하락 방향 일치' },
      { ok: nearEma && shortRsi, label: '가격이 1시간봉 EMA20 ±0.35% 구간이며 RSI 45~62' },
      { ok: short15m, label: '15분봉 종가 EMA20 아래 · RSI 52 이하' },
      { ok: short5m && shortFlow, label: '5분봉 음봉 EMA20 아래 마감 · RSI 50 이하 · 매도 체결 55% 이상' },
    ];
    checks.forEach(check => { if (check.ok) entryConditions.push(check.label); else missing.push(check.label); });
    if (checks.every(check => check.ok)) {
      entryStatus = 'READY_TO_WATCH';
      title = 'SHORT 진입 후보 확인';
      reference = '4개 조건 충족 · 실제 가격 반응과 손절 위치를 직접 확인';
    }
  } else if (verdict === 'LONG') {
    entrySide = 'LONG';
    const checks = [
      { ok: higherBullish, label: '주봉·일봉·4시간봉 상승 방향 일치' },
      { ok: nearEma && longRsi, label: '가격이 1시간봉 EMA20 ±0.35% 구간이며 RSI 38~55' },
      { ok: long15m, label: '15분봉 종가 EMA20 위 · RSI 48 이상' },
      { ok: long5m && longFlow, label: '5분봉 양봉 EMA20 위 마감 · RSI 50 이상 · 매수 체결 55% 이상' },
    ];
    checks.forEach(check => { if (check.ok) entryConditions.push(check.label); else missing.push(check.label); });
    if (checks.every(check => check.ok)) {
      entryStatus = 'READY_TO_WATCH';
      title = 'LONG 진입 후보 확인';
      reference = '4개 조건 충족 · 실제 가격 반응과 손절 위치를 직접 확인';
    }
  } else {
    missing.push('시장 방향이 명확해질 때까지 LONG/SHORT 진입 조건을 계산하지 않음');
  }
  if (flowConflict) {
    warnings.push('호가 잔량과 실제 체결 방향이 충돌합니다. 호가 물량은 취소될 수 있으므로 체결 흐름과 가격 반응을 함께 확인하세요.');
  }
  if (h1Close === null || h1Ema20 === null || h1Ema50 === null || h1Rsi === null ||
      m15Close === null || m15Ema20 === null || m15Rsi === null ||
      m5Open === null || m5Close === null || m5Ema20 === null || m5Rsi === null) {
    entryStatus = 'BLOCKED';
    title = '진입 타이밍 데이터 부족';
    missing.push('1시간봉·15분봉·5분봉 EMA/RSI 및 확정봉 데이터 복구');
  }

  const entry = { status: entryStatus, side: entrySide, title, conditions: entryConditions, missing, reference,
    invalidation: h1Ema50 !== null ? `1시간봉 EMA50 ${money(h1Ema50)} 및 최근 스윙 구조 이탈 여부로 무효화 확인. 고정 손절가는 아직 산출하지 않음.` : invalidation,
    zone: { lower: zoneLower, upper: zoneUpper, distancePct, inside: nearEma },
    candleCloseTimes: { h1: n(h1.ts), m15: n(m15.ts), m5: n(m5.ts) } };
  return {
    verdict, score,
    confidence: Math.min(85, Math.round(Math.abs(score) * 0.75 + (components.length >= 6 ? 15 : 0))),
    reasons, warnings, components, updatedAt: new Date().toISOString(), price,
    flowMetrics: { buySharePct: buyShare, imbalancePct: imbalance, flowSource: String(trades.source ?? 'OKX REST snapshot'), windows: flowWindows }, entry,
  };
}

const inputStyle = { display: 'block', width: '100%', boxSizing: 'border-box' as const, marginTop: 6, padding: 10, borderRadius: 8, border: '1px solid #475569', background: '#0f172a', color: '#f8fafc' };

export default function SignalPage() {
  const [signal, setSignal] = useState<Signal | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [equity, setEquity] = useState('');
  const [riskPct, setRiskPct] = useState('0.5');
  const [entryPrice, setEntryPrice] = useState('');
  const [stopPrice, setStopPrice] = useState('');
  const [leverage, setLeverage] = useState('1');
  const [conditionHistory, setConditionHistory] = useState<Array<{ label: string; from: boolean; to: boolean; at: string }>>([]);
  const [flowHistory, setFlowHistory] = useState<Array<{ buy: number | null; imbalance: number | null; at: string }>>([]);
  const [notificationPermission, setNotificationPermission] = useState<'default' | 'granted' | 'denied' | 'unsupported'>('default');
  const consecutiveMetRef = useRef(0);
  const lastEvaluatedSignalRef = useRef('');
  const alertedThisCycleRef = useRef(false);
  const wsTradesRef = useRef<Map<string, { side: string; notional: number; timestamp: number }>>(new Map());
  const wsFlowRef = useRef<AnyRecord | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const previousConditions = useRef<Record<string, boolean> | null>(null);
  const refresh = useCallback(async (showLoading = true) => {
    if (showLoading) setLoading(true);
    try {
      const [m, f] = await Promise.all([
        fetch('/api/market', { cache: 'no-store' }),
        fetch('/api/market-flow', { cache: 'no-store' }),
      ]);
      const [market, flow] = await Promise.all([m.json(), f.json()]);
      if (!m.ok) throw new Error(market.error || '기술 지표 수집 실패');
      if (!f.ok) throw new Error(flow.error || '호가/체결 수집 실패');
      const ws = wsFlowRef.current;
      const restTrades = flow.trades ?? {};
      const wsFiveComplete = Array.isArray(ws?.windows) && ws.windows.some((item: AnyRecord) => item.minutes === 5 && item.complete);
      const mergedFlow = ws ? {
        ...flow,
        trades: {
          ...restTrades,
          buySharePct: wsFiveComplete ? ws.buySharePct : null,
          sellSharePct: wsFiveComplete ? ws.sellSharePct : null,
          netTakerNotional: wsFiveComplete ? ws.netTakerNotional : null,
          windows: ws.windows,
          source: wsFiveComplete ? ws.source : 'OKX REST (WebSocket 5분 누적 대기 중)',
        },
      } : flow;
      setSignal(buildSignal(market, mergedFlow)); setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : '분석 데이터 수집 실패');
    } finally { if (showLoading) setLoading(false); }
  }, []);
  useEffect(() => {
    if (!('Notification' in window)) setNotificationPermission('unsupported');
    else setNotificationPermission(Notification.permission);
  }, []);
  useEffect(() => {
    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let stopped = false;
    const connect = () => {
      if (stopped) return;
      socket = new WebSocket('wss://ws.okx.com:8443/ws/v5/public');
      socket.onopen = () => {
        setWsConnected(true);
        wsFlowRef.current = { windows: [], source: 'OKX WebSocket 5분 누적 대기 중', buySharePct: null, sellSharePct: null, netTakerNotional: null };
        socket?.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'trades', instId: 'BTC-USDT' }] }));
      };
      socket.onmessage = (event) => {
        if (event.data === 'ping') { socket?.send('pong'); return; }
        try {
          const message = JSON.parse(event.data);
          if (!Array.isArray(message.data)) return;
          const now = Date.now();
          for (const trade of message.data) {
            const id = String(trade.tradeId ?? '');
            const timestamp = Number(trade.ts);
            const price = Number(trade.px);
            const size = Number(trade.sz);
            if (!id || !Number.isFinite(timestamp) || !Number.isFinite(price) || !Number.isFinite(size)) continue;
            wsTradesRef.current.set(id, { side: trade.side === 'buy' ? 'buy' : 'sell', notional: price * size, timestamp });
          }
          const cutoff15 = now - 15 * 60 * 1000;
          for (const [id, trade] of wsTradesRef.current) if (trade.timestamp < cutoff15) wsTradesRef.current.delete(id);
          while (wsTradesRef.current.size > 12000) {
            const oldestId = wsTradesRef.current.keys().next().value;
            if (oldestId === undefined) break;
            wsTradesRef.current.delete(oldestId);
          }
          const all = [...wsTradesRef.current.values()];
          const windows = [1, 5, 15].map((minutes) => {
            const cutoff = now - minutes * 60 * 1000;
            const recent = all.filter(trade => trade.timestamp >= cutoff && trade.timestamp <= now);
            const buy = recent.filter(trade => trade.side === 'buy').reduce((sum, trade) => sum + trade.notional, 0);
            const sell = recent.filter(trade => trade.side === 'sell').reduce((sum, trade) => sum + trade.notional, 0);
            const total = buy + sell;
            const oldest = recent.reduce((value, trade) => Math.min(value, trade.timestamp), now);
            const coverageMs = recent.length ? Math.max(0, now - oldest) : 0;
            return { minutes, count: recent.length, buyNotional: buy, sellNotional: sell,
              buySharePct: total ? buy / total * 100 : null, sellSharePct: total ? sell / total * 100 : null,
              netTakerNotional: buy - sell, coverageMs, complete: recent.length > 0 && coverageMs >= minutes * 60 * 1000 };
          });
          const five = windows.find(item => item.minutes === 5);
          wsFlowRef.current = {
            windows,
            source: 'OKX WebSocket 실시간 체결',
            buySharePct: five?.complete ? five.buySharePct : null,
            sellSharePct: five?.complete ? five.sellSharePct : null,
            netTakerNotional: five?.complete ? five.netTakerNotional : null,
          };
        } catch { /* ignore malformed websocket frames */ }
      };
      socket.onerror = () => socket?.close();
      socket.onclose = () => {
        setWsConnected(false);
        wsFlowRef.current = null;
        if (!stopped) reconnectTimer = window.setTimeout(connect, 3000);
      };
    };
    connect();
    return () => {
      stopped = true;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      socket?.close();
      setWsConnected(false);
    };
  }, []);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    const timer = window.setInterval(() => { refresh(false); }, 15000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const conditionItems = signal ? [
    ...signal.entry.conditions.map(label => ({ label, ok: true })),
    ...signal.entry.missing.map(label => ({ label, ok: false })),
  ] : [];
  useEffect(() => {
    if (!signal) return;
    setFlowHistory(old => [...old, { buy: signal.flowMetrics.buySharePct, imbalance: signal.flowMetrics.imbalancePct, at: signal.updatedAt }].slice(-20));
    const current = Object.fromEntries(conditionItems.map(item => [item.label, item.ok])) as Record<string, boolean>;
    const previous = previousConditions.current;
    if (previous) {
      const changed = Object.keys(current)
        .filter(label => previous[label] !== undefined && previous[label] !== current[label])
        .map(label => ({ label, from: previous[label], to: current[label], at: new Date().toISOString() }));
      if (changed.length) setConditionHistory(old => [...changed, ...old].slice(0, 10));
    }
    previousConditions.current = current;
  }, [signal]);

  const allEntryConditionsMet = signal?.entry.status === 'READY_TO_WATCH' && conditionItems.length === 4 && conditionItems.every(item => item.ok);
  useEffect(() => {
    if (!signal || lastEvaluatedSignalRef.current === signal.updatedAt) return;
    lastEvaluatedSignalRef.current = signal.updatedAt;
    if (!allEntryConditionsMet) {
      consecutiveMetRef.current = 0;
      alertedThisCycleRef.current = false;
      return;
    }
    consecutiveMetRef.current += 1;
    if (consecutiveMetRef.current >= 2 && !alertedThisCycleRef.current && notificationPermission === 'granted') {
      try {
        new Notification(`BTC ${signal.entry.side} 진입 조건 4개 연속 충족`, {
          body: `15초 간격으로 2회 연속 확인했습니다. 현재가 ${money(signal.price)} · 차트와 가격 반응 및 손절 위치를 직접 확인하세요.`,
          tag: 'btc-entry-conditions-met',
        });
        alertedThisCycleRef.current = true;
      } catch { /* 브라우저 알림이 차단된 경우 화면 상태는 유지합니다. */ }
    }
  }, [allEntryConditionsMet, notificationPermission, signal?.updatedAt]);

  const enableNotifications = async () => {
    if (!('Notification' in window)) { setNotificationPermission('unsupported'); return; }
    const permission = await Notification.requestPermission();
    setNotificationPermission(permission);
    if (permission === 'granted' && allEntryConditionsMet && signal && consecutiveMetRef.current >= 2 && !alertedThisCycleRef.current) {
      new Notification(`BTC ${signal.entry.side} 진입 조건 모두 충족`, {
        body: '모든 확인 항목이 충족된 상태입니다. 차트와 가격 반응을 직접 확인하세요.',
        tag: 'btc-entry-conditions-met',
      });
      alertedThisCycleRef.current = true;
    }
  };

  const verdictLabel = signal?.verdict === 'LONG' ? '상승 우세' : signal?.verdict === 'SHORT' ? '하락 우세' : '관망';
  const verdictColor = signal?.verdict === 'LONG' ? '#22c55e' : signal?.verdict === 'SHORT' ? '#ef4444' : '#fbbf24';
  const entryColor = signal?.entry.status === 'READY_TO_WATCH' ? '#fbbf24' : signal?.entry.status === 'BLOCKED' ? '#ef4444' : '#94a3b8';
  const eq = Number(equity), rp = Number(riskPct), ep = Number(entryPrice), sp = Number(stopPrice), lev = Number(leverage);
  const valid = equity !== '' && entryPrice !== '' && stopPrice !== '' && eq > 0 && rp > 0 && rp <= 2 && ep > 0 && sp > 0 && ep !== sp && lev >= 1 && lev <= 20;
  const sideOk = signal?.entry.side === 'LONG' ? sp < ep : signal?.entry.side === 'SHORT' ? sp > ep : false;
  const riskAmount = valid ? eq * rp / 100 : 0;
  const qty = valid ? riskAmount / Math.abs(ep - sp) : 0;
  const notional = qty * ep;
  const margin = lev > 0 ? notional / lev : 0;

  return <main style={{ maxWidth: 1120, margin: '0 auto', padding: '28px 20px 60px', color: '#f8fafc' }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
      <div><div style={{ color: '#38bdf8', fontSize: 12, letterSpacing: 1.5 }}>RULE-BASED MARKET ENGINE</div><h1 style={{ margin: '8px 0' }}>BTC 종합 시장 판단</h1><p style={{ color: '#94a3b8', margin: 0 }}>시장 방향과 실제 진입 타이밍을 분리해서 분석합니다.</p></div>
      <button onClick={() => refresh()} disabled={loading} style={{ background: '#2563eb', color: 'white', border: 0, borderRadius: 9, padding: '11px 16px', fontWeight: 700 }}>{loading ? '분석 중...' : '시장 다시 분석'}</button>
    </div>
    {error && <p role="alert" style={{ padding: 14, background: '#451a1a', borderRadius: 10 }}>{error}</p>}
    {signal && <>
      <section style={{ marginTop: 22, padding: 24, border: '1px solid #334155', borderRadius: 16, background: '#0f172a' }}>
        <div style={{ color: '#94a3b8', fontSize: 13 }}>시장 방향 · BTC-USDT 현물 참고 가격 {money(signal.price)}</div>
        <div style={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: 16, marginTop: 8 }}>
          <strong style={{ fontSize: 38, color: verdictColor }}>{verdictLabel}</strong>
          <span style={{ color: '#cbd5e1' }}>방향성 점수 {signal.score > 0 ? '+' : ''}{signal.score}/100</span>
          <span style={{ color: '#94a3b8' }}>참고 신뢰도 {signal.confidence}/100</span>
        </div>
        <p style={{ color: '#cbd5e1', lineHeight: 1.7 }}>방향성 점수는 승률이나 수익 확률이 아닙니다. LONG/SHORT는 자동 주문 신호가 아닙니다.</p>
      </section>
      <section style={{ marginTop: 16, padding: 20, border: '1px solid #475569', borderRadius: 14, background: '#111827' }}>
        <div style={{ color: '#38bdf8', fontSize: 12, letterSpacing: 1 }}>ENTRY TIMING · 진입 타이밍</div>
        <h2 style={{ margin: '8px 0', color: entryColor }}>{signal.entry.title}</h2>
        <p style={{ color: '#cbd5e1' }}>방향: {signal.entry.side === 'NONE' ? '아직 없음' : signal.entry.side} · 상태: {signal.entry.status === 'READY_TO_WATCH' ? '확인 단계' : signal.entry.status === 'BLOCKED' ? '진입 보류' : '대기'}</p>
        <p style={{ color: '#94a3b8' }}>참고 구간: {signal.entry.reference}</p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: 8, marginTop: 10 }}>
          <div style={{ padding: 10, borderRadius: 8, background: '#0b1220' }}>
            <div style={{ color: '#94a3b8', fontSize: 11 }}>1시간봉 EMA20 관찰 가격대 (±0.35%)</div>
            <b style={{ display: 'block', marginTop: 5 }}>{signal.entry.zone.lower === null || signal.entry.zone.upper === null ? '계산 불가' : money(signal.entry.zone.lower) + ' ~ ' + money(signal.entry.zone.upper)}</b>
            <span style={{ color: signal.entry.zone.inside ? '#4ade80' : '#fbbf24', fontSize: 12 }}>{signal.entry.zone.distancePct === null ? '거리 데이터 없음' : 'EMA20 대비 ' + pct(signal.entry.zone.distancePct)} · {signal.entry.zone.inside ? '관찰 구간 안' : '관찰 구간 밖'}</span>
          </div>
          <div style={{ padding: 10, borderRadius: 8, background: '#0b1220' }}>
            <div style={{ color: '#94a3b8', fontSize: 11 }}>마지막 확정봉 마감 시각</div>
            <span style={{ display: 'block', marginTop: 5, fontSize: 12 }}>1시간봉 · {candleCloseLabel(signal.entry.candleCloseTimes.h1, 60*60*1000)}</span>
            <span style={{ display: 'block', fontSize: 12 }}>15분봉 · {candleCloseLabel(signal.entry.candleCloseTimes.m15, 15*60*1000)}</span>
            <span style={{ display: 'block', fontSize: 12 }}>5분봉 · {candleCloseLabel(signal.entry.candleCloseTimes.m5, 5*60*1000)}</span>
          </div>
        </div>
        <h3 style={{ fontSize: 15 }}>충족한 조건</h3>
        {signal.entry.conditions.map((x,i)=><p key={'c'+i} style={{ color: '#86efac', margin: '6px 0' }}>✓ {x}</p>)}
        <h3 style={{ fontSize: 15 }}>아직 필요한 확인</h3>
        {signal.entry.missing.map((x,i)=><p key={'m'+i} style={{ color: '#fbbf24', margin: '6px 0' }}>• {x}</p>)}
        <p style={{ color: '#94a3b8', fontSize: 13 }}>무효화 참고: {signal.entry.invalidation}</p>
        <div style={{ marginTop: 18, padding: 14, borderRadius: 10, background: '#0b1220', border: '1px solid #334155' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h3 style={{ margin: 0, fontSize: 15 }}>진입 조건 실시간 추적</h3>
            <span style={{ color: '#94a3b8', fontSize: 12 }}>15초마다 자동 갱신 · 마지막 {new Date(signal.updatedAt).toLocaleTimeString('ko-KR')}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 12 }}>
            <button onClick={enableNotifications} disabled={notificationPermission === 'granted' || notificationPermission === 'unsupported'} style={{ background: notificationPermission === 'granted' ? '#166534' : '#334155', color: '#f8fafc', border: '1px solid #475569', borderRadius: 8, padding: '8px 12px', cursor: 'pointer' }}>
              {notificationPermission === 'granted' ? '브라우저 알림 켜짐' : notificationPermission === 'denied' ? '브라우저 설정에서 알림 허용 필요' : notificationPermission === 'unsupported' ? '이 브라우저는 알림 미지원' : '조건 충족 알림 켜기'}
            </button>
            <span style={{ color: '#94a3b8', fontSize: 12 }}>{allEntryConditionsMet ? '4개 진입 확인 조건 충족' : `전체 ${conditionItems.length}개 중 ${conditionItems.filter(item => item.ok).length}개 충족`} · 15초 간격 2회 연속 충족 시 알림</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: 8, marginTop: 12 }}>
            {conditionItems.map((item, i) => <div key={item.label + i} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, padding: 10, borderRadius: 8, background: '#1e293b' }}>
              <span aria-hidden='true' style={{ color: item.ok ? '#4ade80' : '#fbbf24', fontWeight: 800 }}>{item.ok ? '충족' : '대기'}</span>
              <span style={{ color: item.ok ? '#bbf7d0' : '#cbd5e1', fontSize: 13, lineHeight: 1.5 }}>{item.label}</span>
            </div>)}
          </div>
          <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid #263244' }}>
            <h3 style={{ margin: '0 0 10px', fontSize: 14 }}>체결·호가 흐름 변화 (최근 {flowHistory.length}회)</h3>
            <p style={{ margin: '0 0 10px', color: wsConnected ? '#4ade80' : '#fbbf24', fontSize: 11 }}>OKX WebSocket {wsConnected ? '연결됨 · 실시간 체결 수집 중' : '연결 대기/재연결 중'} · {signal.flowMetrics.flowSource} · 체결 누적은 이 페이지를 열어 둔 동안 진행됩니다.</p>
            {signal.flowMetrics.windows.length > 0 && <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(120px,1fr))', gap: 8, marginBottom: 12 }}>
              {signal.flowMetrics.windows.map(window => <div key={window.minutes} style={{ background: '#111827', borderRadius: 8, padding: 10 }}>
                <div style={{ color: '#94a3b8', fontSize: 11 }}>최근 {window.minutes}분 · 체결 {window.count}건</div>
                <div style={{ color: window.complete ? '#4ade80' : '#fbbf24', fontSize: 10, marginTop: 3 }}>{window.complete ? '전체 구간 수집 완료' : `누적 중 · 약 ${(window.coverageMs / 60000).toFixed(1)}분 수집`}</div>
                <b style={{ display: 'block', marginTop: 5, color: '#e2e8f0' }}>매수 {window.buySharePct === null ? '—' : window.buySharePct.toFixed(1) + '%'}</b>
                <span style={{ color: '#94a3b8', fontSize: 12 }}>매도 {window.sellSharePct === null ? '—' : window.sellSharePct.toFixed(1) + '%'}</span>
              </div>)}
            </div>}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: 12 }}>
              <div style={{ background: '#111827', borderRadius: 8, padding: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#cbd5e1' }}><span>공격적 매수 체결 비중</span><b>{signal.flowMetrics.buySharePct === null ? '데이터 없음' : signal.flowMetrics.buySharePct.toFixed(2) + '%'}</b></div>
                <div style={{ display: 'flex', alignItems: 'end', gap: 3, height: 48, marginTop: 8 }}>
                  {flowHistory.map((point, i) => <div key={'buy'+i} title={point.buy === null ? '데이터 없음' : point.buy.toFixed(2)+'%'} style={{ flex: 1, minWidth: 3, height: point.buy === null ? '2px' : Math.max(2, Math.min(100, point.buy)) + '%', background: '#22c55e', opacity: 0.45 + (i / Math.max(1, flowHistory.length)) * 0.55, borderRadius: '3px 3px 0 0' }} />)}
                </div>
                <div style={{ color: '#64748b', fontSize: 10, marginTop: 4 }}>기준선: 55% 이상이면 매수 체결 우세 조건 충족</div>
              </div>
              <div style={{ background: '#111827', borderRadius: 8, padding: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#cbd5e1' }}><span>호가 매수/매도 불균형</span><b>{signal.flowMetrics.imbalancePct === null ? '데이터 없음' : (signal.flowMetrics.imbalancePct > 0 ? '+' : '') + signal.flowMetrics.imbalancePct.toFixed(2) + '%'}</b></div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 3, height: 48, marginTop: 8 }}>
                  {flowHistory.map((point, i) => <div key={'book'+i} title={point.imbalance === null ? '데이터 없음' : point.imbalance.toFixed(2)+'%'} style={{ flex: 1, minWidth: 3, height: Math.max(2, Math.min(100, Math.abs(point.imbalance ?? 0) * 2)) + '%', alignSelf: 'center', background: (point.imbalance ?? 0) >= 0 ? '#38bdf8' : '#f97316', opacity: 0.45 + (i / Math.max(1, flowHistory.length)) * 0.55, borderRadius: 3 }} />)}
                </div>
                <div style={{ color: '#64748b', fontSize: 10, marginTop: 4 }}>양수: 매수 잔량 우세 · 음수: 매도 잔량 우세</div>
              </div>
            </div>
            <p style={{ color: '#64748b', fontSize: 11, margin: '8px 0 0' }}>호가 기록은 최근 20회 스냅샷이며 새로고침하면 초기화됩니다. 체결 누적은 WebSocket 연결 후부터 시작하므로 5분·15분 전체 구간이 쌓이기 전에는 수집 중으로 표시합니다.</p>
          </div>
          <h3 style={{ margin: '16px 0 8px', fontSize: 14 }}>조건 변경 기록</h3>
          {conditionHistory.length ? conditionHistory.map((item, i) => <div key={item.at + item.label + i} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderTop: '1px solid #263244', fontSize: 12 }}>
            <span style={{ color: '#cbd5e1' }}>{item.label}</span>
            <span style={{ color: item.to ? '#4ade80' : '#fbbf24', whiteSpace: 'nowrap' }}>{item.to ? '미충족 → 충족' : '충족 → 미충족'} · {new Date(item.at).toLocaleTimeString('ko-KR')}</span>
          </div>) : <p style={{ color: '#94a3b8', fontSize: 12, margin: 0 }}>아직 조건 변화가 없습니다. 첫 분석 결과를 기준으로 이후 변경을 기록합니다.</p>}
        </div>
        <p style={{ color: '#fbbf24', fontSize: 12, lineHeight: 1.6, marginBottom: 0 }}>확정된 봉과 최근 체결 스냅샷을 15초마다 확인합니다. 봉 마감 직후가 아닌 중간 시점에는 이전 확정봉 값이 유지될 수 있습니다. EMA 반응과 가격 움직임을 직접 확인하기 전에는 진입 신호로 취급하지 않습니다.</p>
      </section>
      <section style={{ marginTop: 16, padding: 20, borderRadius: 14, background: '#111827', border: '1px solid #263244' }}>
        <div style={{ color: '#38bdf8', fontSize: 12, letterSpacing: 1 }}>POSITION RISK · 주문 전 손실 한도 계산</div>
        <h2 style={{ margin: '8px 0 6px', fontSize: 19 }}>포지션 크기 / 손절 기준 계산기</h2>
        <p style={{ color: '#94a3b8', fontSize: 13 }}>거래소 계정 USDT 잔고와 직접 정한 진입·손절가로 수량을 역산합니다. 수수료·슬리피지·펀딩비·강제청산 가격은 포함하지 않습니다.</p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 10, marginTop: 14 }}>
          <label>계정 잔고 (USDT)<input type='number' value={equity} onChange={e => setEquity(e.target.value)} placeholder='예: 700' style={inputStyle} /></label>
          <label>허용 손실 (%)<input type='number' value={riskPct} onChange={e => setRiskPct(e.target.value)} step='0.1' style={inputStyle} /></label>
          <label>진입 가격 (USDT)<input type='number' value={entryPrice} onChange={e => setEntryPrice(e.target.value)} placeholder='진입 예정가' style={inputStyle} /></label>
          <label>손절 가격 (USDT)<input type='number' value={stopPrice} onChange={e => setStopPrice(e.target.value)} placeholder='손절 예정가' style={inputStyle} /></label>
          <label>레버리지 (배)<input type='number' value={leverage} onChange={e => setLeverage(e.target.value)} min='1' max='20' style={inputStyle} /></label>
        </div>
        {valid && sideOk ? <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(145px,1fr))', gap: 10, marginTop: 14 }}>
          {[['손절 시 계획 손실', '$' + riskAmount.toFixed(2)], ['BTC 수량', qty.toFixed(6) + ' BTC'], ['포지션 명목 금액', '$' + notional.toFixed(2)], ['예상 필요 증거금', '$' + margin.toFixed(2)], ['손절 폭', (Math.abs(ep-sp)/ep*100).toFixed(3) + '%']].map(([label,value]) => <div key={label} style={{ padding: 12, borderRadius: 9, background: '#1e293b' }}><div style={{ color: '#94a3b8', fontSize: 12 }}>{label}</div><b style={{ display: 'block', marginTop: 6 }}>{value}</b></div>)}
        </div> : <p style={{ color: '#fbbf24', marginTop: 14, fontSize: 13 }}>계정 잔고·진입가·손절가를 입력하세요. LONG은 손절가가 진입가 아래, SHORT는 위여야 합니다. 허용 손실은 0 초과 2% 이하, 레버리지는 1~20배 범위입니다.</p>}
        {valid && sideOk && margin > eq && <p style={{ color: '#f87171' }}>필요 증거금이 계정 잔고보다 큽니다. 수량을 줄이거나 입력값을 확인하세요.</p>}
        <p style={{ color: '#94a3b8', fontSize: 12, marginTop: 12 }}>실제 손실은 급변·미끄러짐·수수료로 더 커질 수 있습니다. 계산 결과는 주문 권유가 아닙니다.</p>
      </section>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(240px,1fr))', gap: 14, marginTop: 16 }}>
        <section style={{ padding: 18, borderRadius: 14, background: '#111827', border: '1px solid #263244' }}><h2 style={{ fontSize: 17 }}>시장 판단 근거</h2>{signal.reasons.map((x,i)=><p key={i} style={{ color: '#cbd5e1', lineHeight: 1.6 }}>• {x}</p>)}</section>
        <section style={{ padding: 18, borderRadius: 14, background: '#111827', border: '1px solid #263244' }}><h2 style={{ fontSize: 17 }}>주의 사항</h2>{signal.warnings.length ? signal.warnings.map((x,i)=><p key={i} style={{ color: '#fbbf24', lineHeight: 1.6 }}>• {x}</p>) : <p style={{ color: '#94a3b8' }}>현재 특별한 데이터 충돌 경고 없음</p>}</section>
      </div>
      <section style={{ marginTop: 16, padding: 18, borderRadius: 14, background: '#111827', border: '1px solid #263244' }}><h2 style={{ fontSize: 17 }}>세부 지표 기여도</h2><div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(250px,1fr))', gap: 12 }}>{signal.components.map((c,i)=><div key={i} style={{ padding: 13, background: '#1e293b', borderRadius: 10 }}><div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}><b>{c.label}</b><b style={{ color: c.score >= 0 ? '#4ade80' : '#f87171' }}>{c.score > 0 ? '+' : ''}{c.score}</b></div><p style={{ margin: '8px 0 0', color: '#94a3b8', fontSize: 13 }}>{c.detail}</p></div>)}</div></section>
      <p style={{ color: '#64748b', fontSize: 12, marginTop: 14 }}>데이터: OKX 공개 API · 분석 갱신: {new Date(signal.updatedAt).toLocaleTimeString('ko-KR')} · 방향성 판단과 진입 확인은 별도 기준입니다.</p>
    </>}
    {!signal && !error && <p style={{ color: '#94a3b8', marginTop: 24 }}>시장 데이터를 수집하고 있습니다...</p>}
  </main>;
}
