import { NextRequest, NextResponse } from 'next/server';
import { createResearchSessionResponse, clearResearchSessionResponse, isResearchAuthorized, constantTimeEqual } from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return NextResponse.json({ authenticated: isResearchAuthorized(request) });
}

export async function POST(request: NextRequest) {
  try {
    const expected = process.env.HISTORY_IMPORT_SECRET;
    if (!expected) return NextResponse.json({ success: false, error: 'HISTORY_IMPORT_SECRET 환경변수가 설정되지 않았습니다.' }, { status: 500 });
    const body: unknown = await request.json();
    const supplied = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>).secret : null;
    if (typeof supplied !== 'string' || supplied.length === 0 || !constantTimeEqual(supplied, expected)) {
      return NextResponse.json({ success: false, error: '관리자 비밀키가 올바르지 않습니다.' }, { status: 401 });
    }
    return createResearchSessionResponse();
  } catch {
    return NextResponse.json({ success: false, error: '로그인 요청을 처리하지 못했습니다.' }, { status: 400 });
  }
}

export async function DELETE() {
  return clearResearchSessionResponse();
}
