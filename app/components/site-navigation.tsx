
'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';

type NavItem = { href: string; label: string; description: string; external?: boolean };
type NavGroup = { id: string; label: string; items: NavItem[] };

const groups: NavGroup[] = [
  {
    id: 'chart',
    label: 'TradingView 차트',
    items: [
      { href: 'https://www.tradingview.com/chart/?symbol=BINANCE%3ABTCUSDT', label: 'BTC 차트 열기', description: 'TradingView 계정에 작도와 차트 레이아웃 저장', external: true },
    ],
  },
  {
    id: 'dashboard',
    label: '대시보드',
    items: [
      { href: '/market', label: '실시간 대시보드', description: 'BTC 가격과 시장 흐름' },
    ],
  },
  {
    id: 'analysis',
    label: '시장 분석',
    items: [
      { href: '/signal', label: '종합 시장 판단', description: '규칙 기반 LONG · SHORT · WAIT' },
      { href: '/regimes', label: '시장 국면', description: '상승 · 하락 · 횡보 분석' },
    ],
  },
  {
    id: 'backtest',
    label: '전략 백테스트',
    items: [
      { href: '/strategy-comparison', label: 'V7 · V4 전략 비교', description: '롱 전용과 롱·숏 성과 비교' },
      { href: '/backtest', label: '기존 백테스트', description: '기존 전략 성능 검증' },
      { href: '/', label: '엔진 테스트', description: '기존 AI 전략 엔진 테스트' },
      { href: '/ai-research', label: 'AI 전략 연구소', description: '전략 연구 및 검증' },
      { href: '/ai-research/test', label: 'AI 연구 사이클', description: '새 연구 시작' },
      { href: '/ai-research/generate-test', label: 'AI 전략 생성', description: '전략 후보 생성' },
      { href: '/ai-research/evaluate-test', label: 'AI 전략 평가', description: '전략 백테스트 및 검증' },
      { href: '/ai-research/comparison', label: 'AI 연구 성과 비교', description: '연구 후보 성과 비교' },
    ],
  },
  {
    id: 'data',
    label: '데이터 관리',
    items: [
      { href: '/history', label: '과거 데이터 수집', description: 'BTC 과거 캔들 데이터' },
      { href: '/indicators', label: '기술적 지표 계산', description: '과거 데이터 지표 계산' },
    ],
  },
  {
    id: 'alerts',
    label: '알림 설정',
    items: [
      { href: '/alerts', label: '푸시 · 텔레그램 알림', description: '원격 알림 설정' },
    ],
  },
];

function isActive(pathname: string, href: string) {
  if (href === '/') return pathname === '/';
  return pathname === href || pathname.startsWith(`${href}/`);
}

export default function SiteNavigation() {
  const pathname = usePathname();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [expanded, setExpanded] = useState<string[]>(() => {
    const active = groups.find((group) => group.items.some((item) => isActive(pathname, item.href)));
    return active ? [active.id] : ['chart', 'dashboard', 'analysis', 'backtest', 'data', 'alerts'];
  });

  function toggleGroup(id: string) {
    setExpanded((current) => current.includes(id)
      ? current.filter((value) => value !== id)
      : [...current, id]);
  }

  function renderGroups(mobile = false) {
    return groups.map((group) => {
      const open = expanded.includes(group.id);
      const activeGroup = group.items.some((item) => isActive(pathname, item.href));
      return (
        <section className={mobile ? 'site-nav-group mobile' : 'site-nav-group'} key={group.id}>
          <button
            type="button"
            className={`site-nav-group-toggle${activeGroup ? ' active' : ''}`}
            onClick={() => toggleGroup(group.id)}
            aria-expanded={open}
          >
            <span>{group.label}</span>
            <span className="site-nav-chevron">{open ? '−' : '+'}</span>
          </button>
          {open && (
            <div className="site-nav-group-items">
              {group.items.map((item) => {
                const active = isActive(pathname, item.href);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    className={`site-nav-link${active ? ' active' : ''}`}
                    target={item.external ? '_blank' : undefined}
                    rel={item.external ? 'noopener noreferrer' : undefined}
                    onClick={() => setMobileOpen(false)}
                  >
                    <span className="site-nav-indicator" />
                    <span className="site-nav-copy">
                      <strong>{item.label}</strong>
                      <small>{item.description}</small>
                    </span>
                    {active && <span className="site-nav-current">현재</span>}
                  </Link>
                );
              })}
            </div>
          )}
        </section>
      );
    });
  }

  return (
    <>
      <aside className="site-sidebar">
        <Link href="/market" className="site-brand">
          <span className="site-brand-mark">₿</span>
          <span><strong>BTC AI TRADING</strong><small>RESEARCH WORKSPACE</small></span>
        </Link>
        <div className="site-nav-heading">WORKSPACE</div>
        <nav className="site-nav" aria-label="주요 메뉴">{renderGroups()}</nav>
        <div className="site-sidebar-bottom">
          <span className="site-status-dot" />
          <span>연구 환경</span>
          <small>실거래 비활성화</small>
        </div>
      </aside>

      <div className="mobile-site-header">
        <Link href="/market" className="mobile-site-brand">₿ BTC AI TRADING</Link>
        <button type="button" className="mobile-menu-button" onClick={() => setMobileOpen((value) => !value)} aria-expanded={mobileOpen} aria-label="메뉴 열기 또는 닫기">
          {mobileOpen ? '닫기' : '메뉴'}
        </button>
      </div>
      {mobileOpen && <nav className="mobile-site-menu" aria-label="모바일 주요 메뉴">{renderGroups(true)}</nav>}
    </>
  );
}
