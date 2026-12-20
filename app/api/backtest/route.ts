
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

type Side = 'LONG' | 'SHORT';

type Candle = {
  candle_time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  ema_20: number | null;
  ema_50: number | null;
  ema_200: number | null;
  rsi_14: number | null;
};

type Position = {
  side: Side;
  entryTime: number;
  entryPrice: number;
  quantity: number;
  entryFee: number;
  entrySlippage: number;
  stopPrice: number;
  targetPrice: number;
  entryReason: string;
};

type Trade = {
  tradeNumber: number;
  side: Side;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  grossPnl: number;
  netPnl: number;
  pnlPct: number;
  fees: number;
  slippage: number;
  entryReason: string;
