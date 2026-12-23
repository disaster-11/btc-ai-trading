'use client';

export default function AlertsPage() {
  return <main className="min-h-screen px-4 py-8 text-slate-100 sm:px-6">
    <div className="mx-auto max-w-3xl space-y-5">
      <header>
        <p className="text-xs font-bold tracking-widest text-cyan-400">REMOTE ALERTS</p>
        <h1 className="mt-2 text-3xl font-bold">푸시 · 텔레그램 알림</h1>
        <p className="mt-2 text-sm text-slate-400">휴대폰으로 BTC 전략 신호를 전달하는 알림 기능을 준비하는 공간입니다.</p>
      </header>
      <section className="rounded-2xl border border-slate-700 bg-slate-900 p-5">
        <h2 className="font-semibold">현재 상태</h2>
        <p className="mt-2 text-sm text-amber-200">알림 연결 기능은 아직 활성화되지 않았습니다.</p>
        <p className="mt-2 text-sm leading-6 text-slate-400">다음 개발 단계에서 iPhone 홈 화면 웹 푸시와 텔레그램 알림을 연결할 예정입니다. 이 페이지에는 연결 상태와 알림 조건을 추가합니다.</p>
      </section>
      <section className="rounded-2xl border border-slate-700 bg-slate-900 p-5">
        <h2 className="font-semibold">보안 안내</h2>
        <p className="mt-2 text-sm leading-6 text-slate-400">텔레그램 봇 토큰이나 서버 비밀키를 이 채팅이나 웹페이지 입력란에 붙여넣지 마세요. 실제 연결 단계에서는 GitHub Secrets와 Vercel 환경변수에 안전하게 등록하도록 안내하겠습니다.</p>
      </section>
    </div>
  </main>;
}
