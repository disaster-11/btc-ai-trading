
export interface MarketIntegrityPayload {
  algorithm: 'HMAC-SHA256';
  issuedAt: string;
  expiresAt: string;
  signature: string;
}

export const MARKET_SIGNATURE_TTL_MS = 15 * 60 * 1000;
export const MARKET_SIGNATURE_CLOCK_SKEW_MS = 60 * 1000;

/**
 * 객체의 키 순서를 정렬하여 동일한 데이터가
 * 항상 동일한 문자열로 변환되도록 처리한다.
 */
export function canonicalize(
  value: unknown,
  seen = new WeakSet<object>(),
): string {
  if (value === null) {
    return 'null';
  }

  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Non-finite number cannot be signed.');
    }

    return JSON.stringify(value);
  }

  if (typeof value === 'string') {
    return JSON.stringify(value);
  }

  if (typeof value !== 'object') {
    throw new Error('Unsupported value in canonicalization.');
  }

  if (seen.has(value)) {
    throw new Error('Circular reference detected.');
  }

  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const items = value.map((item) => canonicalize(item, seen));
      return `[${items.join(',')}]`;
    }

    const prototype = Object.getPrototypeOf(value);

    if (
      prototype !== Object.prototype &&
      prototype !== null
    ) {
      throw new Error('Only plain objects can be canonicalized.');
    }

    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const entries: string[] = [];

    for (const key of keys) {
      const prop = obj[key];

      if (prop === undefined) {
        continue;
      }

      entries.push(
        `${JSON.stringify(key)}:${canonicalize(prop, seen)}`,
      );
    }

    return `{${entries.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * 서버 서명 생성 및 검증에 공통으로 사용하는 입력값.
 */
export function buildMarketSignaturePayload(
  marketData: Record<string, unknown>,
  issuedAt: string,
  expiresAt: string,
): string {
  return canonicalize({
    issuedAt,
    expiresAt,
    market: marketData,
  });
}

/**
 * 서명 발급 및 만료 시각 검증.
 */
export function validateIntegrityTimestamps(
  issuedAt: string,
  expiresAt: string,
  nowMs = Date.now(),
): { ok: true } | { ok: false; error: string } {
  const issuedMs = Date.parse(issuedAt);
  const expiresMs = Date.parse(expiresAt);

  if (
    !Number.isFinite(issuedMs) ||
    !Number.isFinite(expiresMs)
  ) {
    return {
      ok: false,
      error: 'Invalid signature timestamp.',
    };
  }

  if (issuedMs > nowMs + MARKET_SIGNATURE_CLOCK_SKEW_MS) {
    return {
      ok: false,
      error: 'Signature issue time is in the future.',
    };
  }

  if (expiresMs <= nowMs) {
    return {
      ok: false,
      error: 'Signature has expired.',
    };
  }

  if (expiresMs <= issuedMs) {
    return {
      ok: false,
      error: 'Invalid signature expiration time.',
    };
  }

  if (
    expiresMs - issuedMs >
    MARKET_SIGNATURE_TTL_MS
  ) {
    return {
      ok: false,
      error: 'Signature validity period is too long.',
    };
  }

  if (
    nowMs - issuedMs >
    MARKET_SIGNATURE_TTL_MS +
      MARKET_SIGNATURE_CLOCK_SKEW_MS
  ) {
    return {
      ok: false,
      error: 'Signature issue time is too old.',
    };
  }

  return { ok: true };
}
