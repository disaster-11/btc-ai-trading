import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import {
  isResearchAuthorized,
  unauthorizedResearchResponse,
} from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();

  const cycleId = request.nextUrl.searchParams.get('cycleId') ?? '1';
  if (!/^[1-9]\\d*$/.test(cycleId)) {
    return NextResponse.json(
      { success: false, error: '올바른 연구 번호가 필요합니다.' },
      { status: 400 },
    );
  }

  try {
    const sql = getDatabase();

    const cycles = await sql`
      SELECT id, instrument, timeframe, status
      FROM ai_research_cycles
      WHERE id = ${cycleId}
      LIMIT 1
    `;

    if (cycles.length === 0) {
      return NextResponse.json(
        { success: false, error: '해당 연구를 찾을 수 없습니다.' },
        { status: 404 },
      );
    }

    const candidates = await sql`
      SELECT
        c.id,
        c.strategy_name,
        c.generation,
        c.strategy_type,
        c.status,
        c.hypothesis,
        c.parameters,
        c.entry_rules,
        c.exit_rules,
        train.total_return_pct AS train_return_pct,
        train.max_drawdown_pct AS train_mdd_pct,
        train.profit_factor AS train_profit_factor,
        train.total_trades AS train_trades,
        validation.total_return_pct AS validation_return_pct,
        validation.max_drawdown_pct AS validation_mdd_pct,
        validation.profit_factor AS validation_profit_factor,
        validation.total_trades AS validation_trades
      FROM ai_strategy_candidates c
      LEFT JOIN LATERAL (
        SELECT total_return_pct, max_drawdown_pct, profit_factor, total_trades
        FROM ai_strategy_evaluations
        WHERE candidate_id = c.id
          AND evaluation_stage = 'TRAINING'
        ORDER BY created_at DESC
        LIMIT 1
      ) train ON TRUE
      LEFT JOIN LATERAL (
        SELECT total_return_pct, max_drawdown_pct, profit_factor, total_trades
        FROM ai_strategy_evaluations
        WHERE candidate_id = c.id
          AND evaluation_stage = 'VALIDATION'
        ORDER BY created_at DESC
        LIMIT 1
      ) validation ON TRUE
      WHERE c.cycle_id = ${cycleId}
      ORDER BY c.id ASC
    `;

    return NextResponse.json({
      success: true,
      cycle: cycles[0],
      candidates: candidates.map((row, index) => ({
        candidateNumber: index + 1,
        id: String(row.id),
        name: String(row.strategy_name),
        generation: Number(row.generation),
        strategyType: String(row.strategy_type),
        status: String(row.status),
        hypothesis: row.hypothesis === null ? null : String(row.hypothesis),
        parameters: row.parameters,
        entryRules: row.entry_rules,
        exitRules: row.exit_rules,
        original: {
          train: {
            returnPct: row.train_return_pct === null ? null : Number(row.train_return_pct),
            mddPct: row.train_mdd_pct === null ? null : Number(row.train_mdd_pct),
            profitFactor: row.train_profit_factor === null ? null : Number(row.train_profit_factor),
            trades: row.train_trades === null ? null : Number(row.train_trades),
          },
          validation: {
            returnPct: row.validation_return_pct === null ? null : Number(row.validation_return_pct),
            mddPct: row.validation_mdd_pct === null ? null : Number(row.validation_mdd_pct),
            profitFactor: row.validation_profit_factor === null ? null : Number(row.validation_profit_factor),
            trades: row.validation_trades === null ? null : Number(row.validation_trades),
          },
        },
      })),
      note: '읽기 전용 조회입니다. 후보, 평가, 시장 데이터는 변경하지 않았습니다.',
    });
  } catch (error) {
    console.error('B1 candidate listing error:', error);
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error
          ? error.message
          : '후보 목록을 불러오지 못했습니다.',
      },
      { status: 500 },
    );
  }
}
