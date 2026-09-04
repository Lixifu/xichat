import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "XiChat · 即刻连接",
  description: "基于 C++ WebSocket 的实时聊天室",
};

const themeInitScript = `
  try {
    const preferences = JSON.parse(localStorage.getItem('xichat_preferences') || '{}');
    const themePreference = preferences.theme || 'system';
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const isDark = themePreference === 'dark' || (themePreference === 'system' && prefersDark);

    document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
    document.documentElement.dataset.accent = preferences.accent || 'blue';
  } catch {
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.dataset.theme = prefersDark ? 'dark' : 'light';
    document.documentElement.dataset.accent = 'blue';
  }
`;

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
