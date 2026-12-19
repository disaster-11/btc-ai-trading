'use client';
import { useEffect, useState } from 'react';
type Market = { price: string; change: string; candles: Record<string, { close: number; rsi: number; ema20: number; ema50: number }> };
export default function Home() {
 const [market,setMarket]=useState<Market|null>(null); const [loading,setLoading]=useState(true); const [error,setError]=useState('');
 const [analysis,setAnalysis]=useState(false);
 async function load(){ try { setLoading(true); setError(''); const r=await fetch('/api/market'); if(!r.ok) throw new Error('시장 데이터를 가져오지 못했습니다. 잠시 후 다시 시도해 주세요.'); setMarket(await r.json()); } catch(e){setError(e instanceof Error?e.message:'알 수 없는 오류');} finally{setLoading(false);} }
 useEffect(()=>{load();},[]);
 const periods=[['주봉','1w'],['일봉','1d'],['4시간봉','4h'],['1시간봉','1h']] as const;
 return <main className="shell"><header><div><div className="eyebrow">MARKET INTELLIGENCE</div><h1>BTC <span>AI TRADING</span></h1><p className="muted">비트코인 시장 분석 대시보드</p></div><div className="live"><i/> MARKET DATA</div></header>
 <section className="hero"><div><div className="muted">BITCOIN / USDT</div><div className="price">{loading?'불러오는 중…':market?`$${Number(market.price).toLocaleString('en-US',{maximumFractionDigits:2})}`:'—'}</div><div className={market&&Number(market.change)>=0?'positive':'negative'}>{market?`${Number(market.change)>=0?'+':''}${market.change}% (24시간)`:'가격 데이터 대기 중'}</div></div><button onClick={load} disabled={loading}>{loading?'불러오는 중':'새로고침'}</button></section>
 {error&&<div className="error">{error}</div>}
 <div className="sectionTitle"><h2>멀티 타임프레임 분석</h2><span className="muted">마지막 마감 캔들 기준</span></div>
 <section className="grid">{periods.map(([label,key])=><article className="panel" key={key}><div className="panelHead"><h3>{label}</h3><span>BTC/USDT</span></div>{market?.candles[key]?<><div className="metric">${market.candles[key].close.toLocaleString('en-US',{maximumFractionDigits:2})}</div><div className="stats"><div><small>RSI (14)</small><b>{market.candles[key].rsi.toFixed(1)}</b></div><div><small>EMA 20</small><b>{market.candles[key].ema20.toLocaleString('en-US',{maximumFractionDigits:1})}</b></div><div><small>EMA 50</small><b>{market.candles[key].ema50.toLocaleString('en-US',{maximumFractionDigits:1})}</b></div></div></>:<p className="muted">데이터를 불러오는 중입니다.</p>}</article>)}</section>
 <section className="decision"><div><div className="eyebrow">AI MARKET OUTLOOK</div><h2>오늘의 시장 분석</h2><p className="muted">현재 버전은 공개 시장 데이터와 기술지표를 표시합니다. AI 매매 판단은 아직 연결되지 않았습니다.</p></div><button className="primary" onClick={()=>setAnalysis(true)}>분석 안내 보기</button></section>
 {analysis&&<div className="notice"><b>분석 기능 준비 중</b><p>다음 단계에서 AI 분석 API를 연결할 예정입니다. 현재 화면의 지표만으로 매매를 결정하지 마세요.</p><button className="textButton" onClick={()=>setAnalysis(false)}>닫기</button></div>}
 <footer>BTC AI TRADING · 데이터는 Binance 공개 API 기반 · 투자 판단의 최종 책임은 사용자에게 있습니다.</footer></main>;
}
