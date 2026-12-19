import { NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';
const intervals = ['1w','1d','4h','1h'] as const;
function ema(values:number[], period:number){ const k=2/(period+1); let value=values[0]??0; for(let i=1;i<values.length;i++) value=values[i]*k+value*(1-k); return value; }
function rsi(values:number[], period=14){ if(values.length<=period) return 50; let gains=0,losses=0; for(let i=values.length-period;i<values.length;i++){const d=values[i]-values[i-1]; if(d>0) gains+=d; else losses-=d;} if(losses===0) return 100; const rs=(gains/period)/(losses/period); return 100-100/(1+rs); }
export async function GET(){ try {
 const [ticker,...sets]=await Promise.all([fetch('https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT',{cache:'no-store'}),...intervals.map(i=>fetch(`https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=${i}&limit=100`,{cache:'no-store'}))]);
 if(!ticker.ok||sets.some(s=>!s.ok)) throw new Error('Binance API error');
 const t=await ticker.json(); const candles:Record<string,{close:number;rsi:number;ema20:number;ema50:number}>={};
 for(let i=0;i<intervals.length;i++){ const rows=await sets[i].json(); const closes=rows.slice(0,-1).map((x:number[])=>Number(x[4])); candles[intervals[i]]={close:closes.at(-1)??0,rsi:rsi(closes),ema20:ema(closes,20),ema50:ema(closes,50)}; }
 return NextResponse.json({price:t.lastPrice,change:Number(t.priceChangePercent).toFixed(2),candles,updatedAt:new Date().toISOString()});
 } catch { return NextResponse.json({error:'시장 데이터 조회 실패'},{status:502}); } }
