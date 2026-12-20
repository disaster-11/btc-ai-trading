
import type { Metadata } from 'next';
import SiteNavigation from './components/site-navigation';
import './globals.css';

export const metadata: Metadata = {
  title: 'BTC AI TRADING',
  description: 'Bitcoin market analysis and quantitative research workspace',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ko">
      <body>
        <SiteNavigation />
        <div className="app-content">{children}</div>
      </body>
    </html>
  );
}
