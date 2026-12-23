import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

type OkxResponse = {
  code?: string;
  msg?: string;
  data?: Array<Record<string, unknown>>;
};

async function getOkx(path: string): Promise<OkxResponse> {
  const response = await fetch(`https://www.okx.com${path}`, {
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`OKX HTTP ${response.status}`);
  const body = (await response.json()) as OkxResponse;
  if (body.code !== '0' || !Array.isArray(body.data)) {
    throw new Error(body.msg || 'OKX 응답 형식이 올바르지 않습니다.');
  }
  return body;
}

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export async function GET() {
  try {
    const [bookResponse, tradeResponse, tickerResponse] = await Promise.all([
      getOkx('/api/v5/market/books?instId=BTC-USDT&sz=50'),
      getOkx('/api/v5/market/trades?instId=BTC-USDT&limit=500'),
      getOkx('/api/v5/market/ticker?instId=BTC-USDT'),
    ]);

    const book = bookResponse.data?.[0];
    const ticker = tickerResponse.data?.[0];
    if (!book || !ticker) throw new Error('호가 또는 시세 데이터가 비어 있습니다.');

    const bids = Array.isArray(book.bids) ? book.bids as unknown[][] : [];
    const asks = Array.isArray(book.asks) ? book.asks as unknown[][] : [];
    const bidNotional = bids.slice(0, 20).reduce((sum, row) => sum + num(row[0]) * num(row[1]), 0);
    const askNotional = asks.slice(0, 20).reduce((sum, row) => sum + num(row[0]) * num(row[1]), 0);
    const totalDepth = bidNotional + askNotional;
    const bidSharePct = totalDepth > 0 ? bidNotional / totalDepth * 100 : null;

    const trades = (tradeResponse.data || []).map((trade) => ({
      side: trade.side === 'buy' ? 'buy' : 'sell',
      price: num(trade.px),
      size: num(trade.sz),
      notional: num(trade.px) * num(trade.sz),
      timestamp: num(trade.ts),
      tradeId: String(trade.tradeId ?? ''),
    }));
    const buyNotional = trades.filter((trade) => trade.side === 'buy').reduce((sum, trade) => sum + trade.notional, 0);
    const sellNotional = trades.filter((trade) => trade.side === 'sell').reduce((sum, trade) => sum + trade.notional, 0);
    const tradeTotal = buyNotional + sellNotional;
    const now = Date.now();
    const windows = [1, 5, 15].map((minutes) => {
      const cutoff = now - minutes * 60 * 1000;
      const recent = trades.filter((trade) => trade.timestamp >= cutoff && trade.timestamp <= now);
      const buy = recent.filter((trade) => trade.side === 'buy').reduce((sum, trade) => sum + trade.notional, 0);
      const sell = recent.filter((trade) => trade.side === 'sell').reduce((sum, trade) => sum + trade.notional, 0);
      const total = buy + sell;
      const oldestTimestamp = recent.reduce((oldest, trade) => Math.min(oldest, trade.timestamp), now);
      const coverageMs = recent.length ? Math.max(0, now - oldestTimestamp) : 0;
      return {
        minutes,
        count: recent.length,
        coverageMs,
        complete: recent.length > 0 && coverageMs >= minutes * 60 * 1000,
        buyNotional: buy,
        sellNotional: sell,
        buySharePct: total > 0 ? buy / total * 100 : null,
        sellSharePct: total > 0 ? sell / total * 100 : null,
        netTakerNotional: buy - sell,
      };
    });

    const bookTimestamp = num(book.ts);
    const latestTradeTimestamp = trades.reduce((latest, trade) => Math.max(latest, trade.timestamp), 0);
    return NextResponse.json({
      instrument: 'BTC-USDT',
      price: num(ticker.last),
      change24hPct: num(ticker.sodUtc8) > 0 ? (num(ticker.last) / num(ticker.sodUtc8) - 1) * 100 : null,
      orderBook: {
        bidNotional,
        askNotional,
        bidSharePct,
        imbalancePct: totalDepth > 0 ? (bidNotional - askNotional) / totalDepth * 100 : null,
        bestBid: bids[0] ? num(bids[0][0]) : null,
        bestAsk: asks[0] ? num(asks[0][0]) : null,
        timestamp: bookTimestamp,
        ageMs: bookTimestamp > 0 ? Math.max(0, now - bookTimestamp) : null,
        levels: 20,
      },
      trades: {
        count: trades.length,
        windows,
        buyNotional,
        sellNotional,
        buySharePct: tradeTotal > 0 ? buyNotional / tradeTotal * 100 : null,
        sellSharePct: tradeTotal > 0 ? sellNotional / tradeTotal * 100 : null,
        netTakerNotional: buyNotional - sellNotional,
        latestTimestamp: latestTradeTimestamp || null,
        ageMs: latestTradeTimestamp > 0 ? Math.max(0, now - latestTradeTimestamp) : null,
      },
      updatedAt: new Date(now).toISOString(),
      source: 'OKX public market API',
      note: '호가 잔량은 취소될 수 있는 순간 스냅샷입니다. REST 체결은 최근 최대 500건 범위이며, 각 시간대의 수집 범위 충족 여부를 별도 표시합니다. 실시간 WebSocket 연결 시 브라우저에서 체결을 누적합니다.',
    }, { headers: { 'Cache-Control': 'no-store, max-age=0' } });
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : '시장 흐름 데이터를 가져오지 못했습니다.',
    }, { status: 502 });
  }
}
