'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { getDialogA11yProps } from '@/lib/a11y';

const STORAGE_KEY = 'coop-onboarding-wizard-dismissed';

export type OnboardingStepId = 'register-meter' | 'send-reading' | 'view-certificate';

export interface OnboardingWizardProps {
  /** Whether the wizard is currently open. */
  open: boolean;
  /** Called when the wizard should close (dismiss, finish, or Escape). */
  onClose: () => void;
  /** Optional callback fired when the user completes the final step. */
  onComplete?: () => void;
  /** Optional: whether the cooperative already has a meter registered. */
  hasMeter?: boolean;
  /** Optional: whether a test reading has been sent. */
  hasReading?: boolean;
  /** Optional: whether a certificate has been issued. */
  hasCertificate?: boolean;
  /** Optional: the generated API key to display in step 2. */
  apiKey?: string;
  /** Optional: base URL for docs links. */
  docsBaseUrl?: string;
}

interface StepDefinition {
  id: OnboardingStepId;
  title: string;
  description: string;
  docsHref: string;
  docsLabel: string;
}

const STEPS: StepDefinition[] = [
  {
    id: 'register-meter',
    title: 'Register your first meter',
    description:
      'Add a meter to your cooperative so readings can be attributed to it. You can register additional meters later from the Meters page.',
    docsHref: '/docs/meters/register',
    docsLabel: 'Read the meter registration guide',
  },
  {
    id: 'send-reading',
    title: 'Send a test reading',
    description:
      'Run send-reading.mjs with the generated API key to send your first reading. This confirms your meter is connected and reporting.',
    docsHref: '/docs/readings/send-reading',
    docsLabel: 'Read the send-reading.mjs guide',
  },
  {
    id: 'view-certificate',
    title: 'View your first certificate',
    description:
      'Once a reading is received, a certificate is issued. Open the Certificates page to verify it and share it with your members.',
    docsHref: '/docs/certificates/verify',
    docsLabel: 'Read the certificate verification guide',
  },
];

function readDismissed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeDismissed(value: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (value) {
      window.localStorage.setItem(STORAGE_KEY, 'true');
    } else {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors (e.g. private mode / quota).
  }
}

/**
 * Returns whether the onboarding wizard has been dismissed for this browser.
 * Useful for deciding whether to auto-open the wizard on first login.
 */
export function isOnboardingWizardDismissed(): boolean {
  return readDismissed();
}

/**
 * Clears the dismissed flag so the wizard will be shown again on next login.
 */
export function resetOnboardingWizardDismissed(): void {
  writeDismissed(false);
}

/**
 * Multi-step cooperative onboarding wizard modal.
 *
 * Steps:
 *  1. Register meter
 *  2. Run send-reading.mjs with the generated key
 *  3. View certificate
 *
 * Focus is trapped while open, Escape closes the modal, and all controls are
 * labelled for screen readers.
 */
export function OnboardingWizard({
  open,
  onClose,
  onComplete,
  hasMeter = false,
  hasReading = false,
  hasCertificate = false,
  apiKey,
  docsBaseUrl = '',
}: OnboardingWizardProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useFocusTrap(dialogRef, open);

  const completionById = useMemo<Record<OnboardingStepId, boolean>>(
    () => ({
      'register-meter': hasMeter,
      'send-reading': hasReading,
      'view-certificate': hasCertificate,
    }),
    [hasMeter, hasReading, hasCertificate],
  );

  const completedCount = useMemo(
    () => STEPS.filter((step) => completionById[step.id]).length,
    [completionById],
  );

  const activeStep = STEPS[activeIndex];

  // Reset to the first step whenever the wizard is opened.
  useEffect(() => {
    if (open) {
      setActiveIndex(0);
    }
  }, [open]);

  // Move focus to the heading when opened for screen-reader context.
  useEffect(() => {
    if (open) {
      headingRef.current?.focus();
    }
  }, [open]);

  const handleDismiss = useCallback(() => {
    writeDismissed(true);
    onClose();
  }, [onClose]);

  const handleFinish = useCallback(() => {
    writeDismissed(true);
    onComplete?.();
    onClose();
  }, [onClose, onComplete]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        handleDismiss();
      }
    },
    [handleDismiss],
  );

  const goToStep = useCallback((index: number) => {
    setActiveIndex(Math.max(0, Math.min(STEPS.length - 1, index)));
  }, []);

  const handleNext = useCallback(() => {
    if (activeIndex < STEPS.length - 1) {
      goToStep(activeIndex + 1);
    } else {
      handleFinish();
    }
  }, [activeIndex, goToStep, handleFinish]);

  const handleBack = useCallback(() => {
    if (activeIndex > 0) {
      goToStep(activeIndex - 1);
    }
  }, [activeIndex, goToStep]);

  if (!open) {
    return null;
  }

  const dialogA11yProps = getDialogA11yProps({
    titleId: 'onboarding-wizard-title',
    descriptionId: 'onboarding-wizard-description',
  });

  const isLastStep = activeIndex === STEPS.length - 1;
  const docsHref = `${docsBaseUrl}${activeStep.docsHref}`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onKeyDown={handleKeyDown}
    >
      <div
        ref={dialogRef}
        {...dialogA11yProps}
        className="w-full max-w-lg rounded-lg bg-white p-6 shadow-xl outline-none"
      >
        <div className="mb-4 flex items-start justify-between gap-4">
          <div>
            <h2
              id="onboarding-wizard-title"
              ref={headingRef}
              tabIndex={-1}
              className="text-lg font-semibold text-gray-900 outline-none"
            >
              Get started with your cooperative
            </h2>
            <p
              id="onboarding-wizard-description"
              className="mt-1 text-sm text-gray-600"
            >
              Step {activeIndex + 1} of {STEPS.length} &middot;{' '}
              {completedCount} of {STEPS.length} completed
            </p>
          </div>
          <button
            type="button"
            onClick={handleDismiss}
            aria-label="Close onboarding wizard"
            className="rounded p-1 text-gray-500 hover:bg-gray-100 hover:text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            <span aria-hidden="true">&times;</span>
          </button>
        </div>

        {/* Step progress list */}
        <ol
          className="mb-6 flex items-center gap-2"
          aria-label="Onboarding steps"
        >
          {STEPS.map((step, index) => {
            const isComplete = completionById[step.id];
            const isActive = index === activeIndex;
            return (
              <li key={step.id} className="flex flex-1 items-center gap-2">
                <button
                  type="button"
                  onClick={() => goToStep(index)}
                  aria-current={isActive ? 'step' : undefined}
                  aria-label={`Step ${index + 1}: ${step.title}${
                    isComplete ? ' (completed)' : ''
                  }`}
                  className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full border text-sm font-medium focus:outline-none focus:ring-2 focus:ring-blue-500 ${
                    isComplete
                      ? 'border-green-600 bg-green-600 text-white'
                      : isActive
                        ? 'border-blue-600 bg-blue-50 text-blue-700'
                        : 'border-gray-300 bg-white text-gray-500'
                  }`}
                >
                  {isComplete ? (
                    <span aria-hidden="true">&#10003;</span>
                  ) : (
                    <span aria-hidden="true">{index + 1}</span>
                  )}
                </button>
                {index < STEPS.length - 1 && (
                  <span
                    aria-hidden="true"
                    className={`h-px flex-1 ${
                      isComplete ? 'bg-green-600' : 'bg-gray-300'
                    }`}
                  />
                )}
              </li>
            );
          })}
        </ol>

        {/* Active step content */}
        <section
          aria-labelledby="onboarding-step-title"
          className="mb-6 rounded-md border border-gray-200 p-4"
        >
          <div className="mb-2 flex items-center gap-2">
            <h3
              id="onboarding-step-title"
              className="text-base font-semibold text-gray-900"
            >
              {activeStep.title}
            </h3>
            {completionById[activeStep.id] && (
              <span
                className="inline-flex items-center rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-800"
                aria-label="Step completed"
              >
                Completed
              </span>
            )}
          </div>
          <p className="text-sm text-gray-700">{activeStep.description}</p>

          {activeStep.id === 'send-reading' && (
            <div className="mt-3 rounded bg-gray-50 p-3">
              <p className="mb-1 text-xs font-medium text-gray-600">
                Your generated API key
              </p>
              <code className="block break-all rounded bg-white px-2 py-1 font-mono text-xs text-gray-900">
                {apiKey ?? 'Generate a key on the API keys page'}
              </code>
              <p className="mt-2 text-xs text-gray-600">
                Run:{' '}
                <code className="font-mono">
                  node send-reading.mjs --key &lt;your-key&gt;
                </code>
              </p>
            </div>
          )}

          <a
            href={docsHref}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-3 inline-block text-sm font-medium text-blue-600 underline hover:text-blue-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            {activeStep.docsLabel}
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        </section>

        {/* Footer actions */}
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={handleDismiss}
            className="text-sm text-gray-600 underline hover:text-gray-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            Skip for now
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleBack}
              disabled={activeIndex === 0}
              className="rounded border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Back
            </button>
            <button
              type="button"
              onClick={handleNext}
              className="rounded bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              {isLastStep ? 'Finish' : 'Next'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default OnboardingWizard;