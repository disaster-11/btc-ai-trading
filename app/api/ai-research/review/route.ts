import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import { recordGeminiResearchRequest } from '../../../../lib/gemini-usage';
import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

const MODEL = 'gemini-3.8-flash';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function compactOperand(value: unknown): unknown {
  if (!isRecord(value)) return value;
  return `${String(value.type ?? '')}:${String(value.value ?? '')}`;
}
function compactRule(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactRule);
  if (!isRecord(value)) return value ?? null;
  if (Array.isArray(value.conditions)) {
    return {
      logic: value.logic ?? 'ALL',
      conditions: value.conditions.map((condition) => {
        if (!isRecord(condition)) return condition;
        return [compactOperand(condition.left), condition.operator, compactOperand(condition.right)];
      }),
    };
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, compactRule(child)]));
}
function n(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : null;
}

export async function POST(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();
  try {
    const body: unknown = await request.json();
    const cycleId = body && typeof body === 'object' ? String((body as Record<string, unknown>).cycleId ?? '') : '';
    const generation = Number(body && typeof body === 'object' ? (body as Record<string, unknown>).generation : NaN);
    if (!/^[1-9]\d*$/.test(cycleId) || !Number.isInteger(generation) || generation < 1 || generation > 5) {
      return NextResponse.json({ success: false, error: '올바른 cycleId와 generation이 필요합니다.' }, { status: 400 });
    }
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error('Gemini API 키가 등록되지 않았습니다.');
    const sql = getDatabase();
    await sql`
      CREATE TABLE IF NOT EXISTS ai_research_generation_reviews (
        cycle_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        review JSONB NOT NULL,
        compact_input JSONB NOT NULL,
        model TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (cycle_id, generation)
      )
    `;
    const existing = await sql`
      SELECT review, created_at FROM ai_research_generation_reviews
      WHERE cycle_id = ${cycleId} AND generation = ${generation} LIMIT 1
    `;
    if (existing.length) {
      return NextResponse.json({ success: true, reused: true, review: existing[0].review });
    }
    const cycleRows = await sql`
      SELECT timeframe FROM ai_research_cycles WHERE id = ${cycleId} LIMIT 1
    `;
    if (!cycleRows.length) return NextResponse.json({ success: false, error: '연구 사이클을 찾을 수 없습니다.' }, { status: 404 });
    const rows = await sql`
      SELECT c.id, c.strategy_name, c.strategy_type, c.hypothesis, c.parameters,
        c.entry_rules, c.exit_rules, c.status, c.rejection_reason,
        tr.total_return_pct AS train_return, tr.max_drawdown_pct AS train_mdd,
        tr.win_rate AS train_win, tr.profit_factor AS train_pf, tr.total_trades AS train_trades,
        vr.total_return_pct AS val_return, vr.max_drawdown_pct AS val_mdd,
        vr.win_rate AS val_win, vr.profit_factor AS val_pf, vr.total_trades AS val_trades,
        COALESCE(tr.rejection_reason, c.rejection_reason) AS train_reason,
        vr.rejection_reason AS val_reason
      FROM ai_strategy_candidates c
      LEFT JOIN LATERAL (
        SELECT total_return_pct, max_drawdown_pct, win_rate, profit_factor, total_trades, rejection_reason
        FROM ai_strategy_evaluations
        WHERE candidate_id = c.id AND dataset_role = 'TRAIN' AND evaluation_stage = 'TRAINING'
        ORDER BY created_at DESC LIMIT 1
      ) tr ON TRUE
      LEFT JOIN LATERAL (
        SELECT total_return_pct, max_drawdown_pct, win_rate, profit_factor, total_trades, rejection_reason
        FROM ai_strategy_evaluations
        WHERE candidate_id = c.id AND dataset_role = 'VALIDATION'
        ORDER BY created_at DESC LIMIT 1
      ) vr ON TRUE
      WHERE c.cycle_id = ${cycleId} AND c.generation = ${generation}
      ORDER BY c.id ASC
    `;
    if (!rows.length) throw new Error('평가할 전략 후보가 없습니다.');
    const compact = rows.map((r, i) => ({
      id: String(r.id), rank: i + 1, name: String(r.strategy_name),
      type: String(r.strategy_type), status: String(r.status),
      direction: isRecord(r.parameters) ? r.parameters.direction : null,
      hypothesis: typeof r.hypothesis === 'string' ? r.hypothesis.slice(0, 180) : null,
      entry: compactRule(r.entry_rules), exit: JSON.stringify(r.exit_rules ?? {}),
      train: { ret: n(r.train_return), mdd: n(r.train_mdd), win: n(r.train_win), pf: n(r.train_pf), trades: n(r.train_trades) },
      validation: { ret: n(r.val_return), mdd: n(r.val_mdd), win: n(r.val_win), pf: n(r.val_pf), trades: n(r.val_trades) },
      failure: typeof r.val_reason === 'string' ? r.val_reason.slice(0, 180) : typeof r.train_reason === 'string' ? r.train_reason.slice(0, 180) : null,
    }));
    const prompt = [
      '너는 BTC-USDT 퀀트 전략 연구 평가자다. 제공된 후보만 근거로 간결하게 평가하라.',
      '수치가 null이면 미측정이다. TRAIN 성과만 좋은 과최적화와 표본 부족을 엄격히 지적하라.',
      'VALIDATION이 TRAIN보다 크게 악화되면 일반화 실패로 판단하라. 수익률만으로 순위를 정하지 말고 MDD, PF, 거래 수를 함께 보라.',
      '아직 검증되지 않은 시장 국면이나 미래 성과를 추측하지 마라. TEST 데이터는 절대 추정하지 마라.',
      'JSON만 출력: {"generation":정수,"overall":"한줄 요약","ranking":[{"id":"후보ID","score":0~100,"reason":"짧은 근거"}],"commonFailures":["실패 원인"],"nextGeneration":["개선 지시"],"keepPrinciples":["유지할 원칙"]}',
      '전략 규칙은 압축되어 있다. entry의 각 항목은 [좌변,연산자,우변]이다.',
      JSON.stringify({ generation, timeframe: cycleRows[0].timeframe, candidates: compact }),
    ].join('\n');
    // Reserve a research request before the outbound Gemini call; retries/replays count against the hard cap.
    await recordGeminiResearchRequest(cycleId);
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 1800, temperature: 0.2 },
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(70000),
    });
    const raw = await response.text();
    if (!response.ok) {
      let detail = raw.slice(0, 1200);
      try { detail = JSON.parse(raw)?.error?.message ?? detail; } catch {}
      throw new Error(`Gemini API 오류 (HTTP ${response.status}): ${detail}`);
    }
    const envelope = JSON.parse(raw);
    const text = envelope.candidates?.[0]?.content?.parts?.map((p: {text?:string}) => p.text ?? '').join('').trim();
    if (!text) throw new Error('Gemini 평가 응답이 비어 있습니다.');
    const cleaned = text.replace(/^```json/i, '').replace(/```$/i, '').trim();
    const review = JSON.parse(cleaned);
    await sql`
      INSERT INTO ai_research_generation_reviews (cycle_id, generation, review, compact_input, model)
      VALUES (${cycleId}, ${generation}, ${JSON.stringify(review)}::jsonb, ${JSON.stringify(compact)}::jsonb, ${MODEL})
      ON CONFLICT (cycle_id, generation) DO NOTHING
    `;
    return NextResponse.json({ success: true, reused: false, review, compactCandidateCount: compact.length });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Gemini 전략 평가에 실패했습니다.';
    console.error('Compact Gemini review failed:', message);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
