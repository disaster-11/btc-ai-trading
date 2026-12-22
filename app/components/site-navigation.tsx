
'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';

const navigation = [
  {
    href: '/signal',
    label: '종합 시장 판단',
    description: '규칙 기반 LONG·SHORT·WAIT',
  },
  {
    href: '/market',
    label: '실시간 시장 분석',
    description: '호가창·실시간 체결 흐름',
  },
  {
    href: '/',
    label: '지표 계산',
    description: '기술적 지표 계산',
  },
  {
    href: '/history',
    label: '과거 데이터',
    description: 'BTC 캔들 데이터 수집',
  },
  {
    href: '/indicators',
    label: '지표 계산 (기본)',
    description: '기본 계산 화면',
  },
  {
    href: '/regimes',
    label: '시장 국면',
    description: '상승·하락·횡보 분석',
  },
  {
    href: '/backtest',
    label: '백테스트',
    description: '전략 성능 검증',
  },
  {
    href: '/ai-research',
    label: 'AI 전략 연구소',
    description: '자동 연구·검증·최종 선정',
  },
  {
    href: '/ai-research/test',
    label: 'AI 연구 사이클',
    description: '새로운 연구 시작',
  },
  {
    href: '/ai-research/generate-test',
    label: 'AI 전략 생성',
    description: 'AI 전략 후보 생성',
  },
  {
    href: '/ai-research/evaluate-test',
    label: 'AI 전략 평가',
    description: '전략 백테스트 및 검증',
  },
  {
    href: '/ai-research/comparison',
    label: '전략 성과 비교',
    description: 'AI 전략 후보 성과 비교',
  },
];

export default function SiteNavigation() {
  const pathname = usePathname();
  const [mobileOpen, setMobileOpen] = useState(false);

  return (
    <>
      <aside className="site-sidebar">
        <Link
          href="/"
          className="site-brand"
          onClick={() => setMobileOpen(false)}
        >
          <span className="site-brand-mark">₿</span>
          <span>
            <strong>BTC AI TRADING</strong>
            <small>RESEARCH WORKSPACE</small>
          </span>
        </Link>

        <div className="site-nav-heading">WORKSPACE</div>

        <nav className="site-nav" aria-label="주요 메뉴">
          {navigation.map((item) => {
            const active =
              item.href === '/' || item.href === '/ai-research'
                ? pathname === item.href
                : pathname === item.href ||
                  pathname.startsWith(`${item.href}/`);

            return (
              <Link
                key={item.href}
                href={item.href}
                className={`site-nav-link${active ? ' active' : ''}`}
                onClick={() => setMobileOpen(false)}
              >
                <span className="site-nav-indicator" />

                <span className="site-nav-copy">
                  <strong>{item.label}</strong>
                  <small>{item.description}</small>
                </span>

                {active && (
                  <span className="site-nav-current">현재</span>
                )}
              </Link>
            );
          })}
        </nav>

        <div className="site-sidebar-bottom">
          <span className="site-status-dot" />
          <span>연구 환경</span>
          <small>실거래 비활성화</small>
        </div>
      </aside>

      <div className="mobile-site-header">
        <Link href="/" className="mobile-site-brand">
          ₿ BTC AI TRADING
        </Link>

        <button
          type="button"
          className="mobile-menu-button"
          onClick={() => setMobileOpen((value) => !value)}
          aria-expanded={mobileOpen}
          aria-label="메뉴 열기 또는 닫기"
        >
          {mobileOpen ? '닫기' : '메뉴'}
        </button>
      </div>

      {mobileOpen && (
        <nav
          className="mobile-site-menu"
          aria-label="모바일 주요 메뉴"
        >
          {navigation.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className={
                ((item.href === '/' || item.href === '/ai-research')
                  ? pathname === item.href
                  : pathname === item.href || pathname.startsWith(`${item.href}/`))
                  ? 'active'
                  : ''
              }
              onClick={() => setMobileOpen(false)}
            >
              {item.label}
              <small>{item.description}</small>
            </Link>
          ))}
        </nav>
      )}
    </>
  );
}
