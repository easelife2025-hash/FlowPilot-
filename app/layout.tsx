import type { Metadata, Viewport } from 'next';
import '@fontsource/manrope/400.css';
import '@fontsource/manrope/500.css';
import '@fontsource/manrope/600.css';
import '@fontsource/manrope/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import { AuthProvider } from '@/components/auth/AuthProvider';
import { AppMotionProvider } from '@/components/ui/MotionPrimitives';
import { PwaRuntime } from '@/components/pwa/PwaRuntime';
import './globals.css';

export const metadata: Metadata = {
  title: 'FlowPilot — Mobile-First Google Workspace Automation',
  description:
    'Mobile-first Google Workspace automation foundation and design system built with warm architectural surfaces, restrained signal orange, and muted sage.',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'FlowPilot',
  },
  icons: {
    icon: [
      { url: '/icon.svg', type: 'image/svg+xml' },
      { url: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
      { url: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
    ],
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
  openGraph: {
    title: 'FlowPilot — Mobile-First Google Workspace Automation',
    description:
      'Mobile-first Google Workspace automation foundation and design system.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'FlowPilot — Mobile-First Google Workspace Automation',
    description:
      'Mobile-first Google Workspace automation foundation and design system.',
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#FAF9F6',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body
        className="min-h-dvh bg-canvas text-ink font-sans antialiased selection:bg-accent-soft/20 selection:text-ink"
        suppressHydrationWarning
      >
        <AppMotionProvider>
          <AuthProvider>
            {children}
            <PwaRuntime />
          </AuthProvider>
        </AppMotionProvider>
      </body>
    </html>
  );
}
