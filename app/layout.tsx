import type { Metadata } from 'next';
import './globals.css';
export const metadata: Metadata = { title: 'BTC AI TRADING', description: 'Bitcoin market analysis dashboard' };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="ko"><body>{children}</body></html>; }
