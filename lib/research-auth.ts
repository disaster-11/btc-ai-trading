import { createHmac, timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

const COOKIE_NAME = 'btc_research_session';
const SESSION_TTL_SECONDS = 8 * 60 * 60;

export function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function signature(timestamp: string, secret: string): string {
  return createHmac('sha256', secret).update(timestamp).digest('hex');
}

export function isResearchAuthorized(request: NextRequest): boolean {
  const signingSecret = process.env.MARKET_SIGNING_SECRET;
  if (!signingSecret) return false;

  const internalHeader = request.headers.get('x-research-internal');
  if (internalHeader && constantTimeEqual(internalHeader, signingSecret)) return true;

  const token = request.cookies.get(COOKIE_NAME)?.value;
  if (!token) return false;

  const [timestamp, suppliedSignature, extra] = token.split('.');
  if (!timestamp || !suppliedSignature || extra !== undefined || !/^\d+$/.test(timestamp)) return false;

  const issuedAt = Number(timestamp);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(issuedAt) || issuedAt > now + 60 || now - issuedAt > SESSION_TTL_SECONDS) return false;

  return constantTimeEqual(signature(timestamp, signingSecret), suppliedSignature);
}

export function unauthorizedResearchResponse() {
  return NextResponse.json(
    { success: false, error: 'AI 연구소 관리자 인증이 필요합니다. 관리자 비밀키로 로그인해 주세요.' },
    { status: 401 },
  );
}

export function createResearchSessionResponse() {
  const signingSecret = process.env.MARKET_SIGNING_SECRET;
  if (!signingSecret) {
    return NextResponse.json({ success: false, error: 'MARKET_SIGNING_SECRET 환경변수가 설정되지 않았습니다.' }, { status: 500 });
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const token = `${timestamp}.${signature(timestamp, signingSecret)}`;
  const response = NextResponse.json({ success: true, expiresIn: SESSION_TTL_SECONDS });
  response.cookies.set(COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
  return response;
}

export function clearResearchSessionResponse() {
  const response = NextResponse.json({ success: true });
  response.cookies.set(COOKIE_NAME, '', { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/', maxAge: 0 });
  return response;
}
