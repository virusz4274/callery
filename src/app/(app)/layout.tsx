
import type { Metadata, Viewport } from 'next';
import { Inter } from 'next/font/google';
import { Suspense } from 'react';
import '../globals.css';
import { ThemeProvider } from '@/components/theme-provider';
import { AppLayout } from '@/components/app-layout';
import { ToastProvider } from '@/components/toast-provider';
import { PushServiceWorkerRegister } from '@/components/push-service-worker-register';
import { ServiceWorkerUnregister } from '@/components/service-worker-unregister';
import { AuthProvider } from '@/lib/auth/client';
import { serverEnv } from '@/lib/config';
import { createSiteMetadata, siteSeoConfig, siteViewport } from '@/lib/seo';

const inter = Inter({ subsets: ['latin'] });

export const viewport: Viewport = siteViewport;
export const metadata: Metadata = createSiteMetadata(siteSeoConfig);

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning data-scroll-behavior="smooth">
      <body className={inter.className}>
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
        >
          {serverEnv.NODE_ENV === 'development' && <ServiceWorkerUnregister />}
          {serverEnv.NODE_ENV === 'production' && <PushServiceWorkerRegister />}
          <AuthProvider>
            <Suspense>
              <ToastProvider>
                <AppLayout>{children}</AppLayout>
              </ToastProvider>
            </Suspense>
          </AuthProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
