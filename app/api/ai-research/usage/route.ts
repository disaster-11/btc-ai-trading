import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import {
  isResearchAuthorized,
  unauthorizedResearchResponse,
} from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DAILY_REQUEST_LIMIT = 12;

export async function GET(request: NextRequest) {
  if (!isResearchAuthorized(request)) {
    return unauthorizedResearchResponse();
  }

  try {
    const sql = getDatabase();

    await sql`
      CREATE TABLE IF NOT EXISTS gemini_api_usage (
        id BIGSERIAL PRIMARY KEY,
        model TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        http_status INTEGER,
        prompt_tokens BIGINT,
        output_tokens BIGINT,
        total_tokens BIGINT,
        error_message TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ
      )
    `;

    const rows = await sql`
      SELECT
        COUNT(*)::int AS total_requests,
        COUNT(*) FILTER (WHERE status = 'SUCCESS')::int AS successful_requests,
        COUNT(*) FILTER (WHERE status = 'ERROR')::int AS failed_requests,
        COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending_requests,
        COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
        COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
        COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
        COUNT(*) FILTER (WHERE http_status = 503)::int AS errors_503,
        MAX(created_at) AS last_request_at
      FROM gemini_api_usage
      WHERE created_at >= NOW() - INTERVAL '24 hours'
    `;

    const row = rows[0];
    const totalRequests = Number(row.total_requests ?? 0);

    return NextResponse.json({
      success: true,
      windowHours: 24,
      limit: DAILY_REQUEST_LIMIT,
      totalRequests,
      remainingRequests: Math.max(0, DAILY_REQUEST_LIMIT - totalRequests),
      successfulRequests: Number(row.successful_requests ?? 0),
      failedRequests: Number(row.failed_requests ?? 0),
      pendingRequests: Number(row.pending_requests ?? 0),
      promptTokens: Number(row.prompt_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      totalTokens: Number(row.total_tokens ?? 0),
      errors503: Number(row.errors_503 ?? 0),
      lastRequestAt: row.last_request_at ?? null,
    });
  } catch (error) {
    console.error('Gemini usage status error:', error);
    return NextResponse.json(
      { success: false, error: 'Gemini API 사용량을 불러오지 못했습니다.' },
      { status: 500 },
    );
  }
}
