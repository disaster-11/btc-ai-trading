export const metadata = {
  title: '차트 | BTC AI TRADING',
  description: 'BTC와 주요 자산의 차트 조회 및 작도 작업실',
};

export default function ChartPage() {
  return (
    <main className="chart-page" aria-label="통합 차트 작업실">
      <iframe
        src="https://chart-desk-blue.vercel.app/"
        title="BTC AI TRADING 통합 차트"
        allow="fullscreen; clipboard-read; clipboard-write"
        allowFullScreen
        referrerPolicy="strict-origin-when-cross-origin"
      />
    </main>
  );
}
