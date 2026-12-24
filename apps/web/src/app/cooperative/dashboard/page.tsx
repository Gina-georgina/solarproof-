'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import CooperativeDashboard from '@/components/cooperative/CooperativeDashboard';
import OnboardingChecklist from '@/components/cooperative/OnboardingChecklist';
import { useAuth } from '@/hooks/useAuth';
import { getCooperativeOnboarding } from '@/lib/api/cooperative';

export interface OnboardingState {
  cooperativeId: string;
  steps: {
    id: string;
    title: string;
    description: string;
    href: string;
    completed: boolean;
  }[];
  allCompleted: boolean;
}

export default function CooperativeDashboardPage() {
  const router = useRouter();
  const { user, cooperativeId, role, isLoading: authLoading } = useAuth();
  const [onboarding, setOnboarding] = useState<OnboardingState | null>(null);
  const [onboardingLoading, setOnboardingLoading] = useState(true);
  const [onboardingError, setOnboardingError] = useState<string | null>(null);

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      router.replace('/login');
      return;
    }
    if (!cooperativeId) {
      setOnboardingLoading(false);
      return;
    }

    let cancelled = false;

    async function loadOnboarding() {
      try {
        setOnboardingLoading(true);
        setOnboardingError(null);
        const state = await getCooperativeOnboarding(cooperativeId as string);
        if (!cancelled) {
          setOnboarding(state);
        }
      } catch (err) {
        if (!cancelled) {
          setOnboardingError(
            err instanceof Error ? err.message : 'Failed to load onboarding checklist'
          );
        }
      } finally {
        if (!cancelled) {
          setOnboardingLoading(false);
        }
      }
    }

    loadOnboarding();

    return () => {
      cancelled = true;
    };
  }, [authLoading, user, cooperativeId, router]);

  if (authLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <p className="text-sm text-gray-500">Loading dashboard…</p>
      </div>
    );
  }

  if (!user) {
    return null;
  }

  return (
    <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
      <div className="space-y-6">
        {!onboardingLoading && !onboardingError && onboarding && !onboarding.allCompleted && (
          <OnboardingChecklist
            cooperativeId={onboarding.cooperativeId}
            steps={onboarding.steps}
            onStepCompleted={(stepId) => {
              setOnboarding((prev) => {
                if (!prev) return prev;
                const steps = prev.steps.map((step) =>
                  step.id === stepId ? { ...step, completed: true } : step
                );
                return {
                  ...prev,
                  steps,
                  allCompleted: steps.every((step) => step.completed),
                };
              });
            }}
          />
        )}

        {onboardingError && (
          <div
            role="alert"
            className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
          >
            {onboardingError}
          </div>
        )}

        <CooperativeDashboard cooperativeId={cooperativeId} role={role} />
      </div>
    </main>
  );
}