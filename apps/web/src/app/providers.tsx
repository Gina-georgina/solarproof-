'use client'

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ThemeProvider } from 'next-themes'
import { useState } from 'react'
import { ToastProvider, ToastContainer } from '@/components/toast'
import { NetworkStatusProvider } from '@/components/network-status'
import { OfflineBanner } from '@/components/offline-banner'

export function Providers({ children }: { children: React.ReactNode }) {
  const [qc] = useState(() => new QueryClient())
  return (
    <QueryClientProvider client={qc}>
      <ThemeProvider
        attribute="class"
        defaultTheme="system"
        enableSystem
        disableTransitionOnChange
        storageKey="solarproof-theme"
      >
        <NetworkStatusProvider>
          <ToastProvider>
            <OfflineBanner />
            {children}
            <ToastContainer />
          </ToastProvider>
        </NetworkStatusProvider>
      </ThemeProvider>
    </QueryClientProvider>
  )
}