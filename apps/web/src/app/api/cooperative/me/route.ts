import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase'
import { requireAuth, isAuthError } from '@/lib/auth'

/** Canonical onboarding checklist steps, in display order. */
export const ONBOARDING_STEPS = [
  'profile',
  'meter',
  'reading',
  'certificate',
  'team',
] as const

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number]

function isOnboardingStep(value: unknown): value is OnboardingStep {
  return (
    typeof value === 'string' &&
    (ONBOARDING_STEPS as readonly string[]).includes(value)
  )
}

/** Normalise a stored onboarding state into a de-duplicated, ordered list. */
function normaliseSteps(value: unknown): OnboardingStep[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<OnboardingStep>()
  for (const item of value) {
    if (isOnboardingStep(item)) seen.add(item)
  }
  return ONBOARDING_STEPS.filter((step) => seen.has(step))
}

/** GET /api/cooperative/me — get current user's cooperative details */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (isAuthError(auth)) return auth

  // Service role required (justified): cooperative membership lookup needs to
  // resolve the cooperative row from app_metadata.cooperative_id without a
  // user-scoped RLS read policy on the cooperatives table. No user-scoped
  // alternative is feasible because createUserClient() would be subject to RLS
  // and there is no policy granting members read access to their cooperative.
  // See docs/adr/007-supabase-service-role-usage.md
  const db = createServiceClient()
  const { data, error } = await db
    .from('cooperatives')
    .select(
      'id, name, account_type, admin_address, suspended, created_at, plan, stripe_subscription_status, current_period_end',
    )
    .eq('id', auth.cooperativeId)
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // Branding and reporting settings live in cooperative_settings. A missing row
  // is not an error: the UI falls back to the default SolarProof logo, colour
  // and CO2 conversion factor.
  const { data: settings, error: settingsError } = await db
    .from('cooperative_settings')
    .select('logo_url, primary_color, co2_conversion_factor')
    .eq('cooperative_id', auth.cooperativeId)
    .maybeSingle()

  if (settingsError) {
    return NextResponse.json({ error: settingsError.message }, { status: 500 })
  }

  // Resolve the list of cooperatives the authenticated user can switch to.
  // Membership is derived from the user's roles in app_metadata; an operator
  // account may manage multiple cooperatives.
  const cooperativeIds = Array.from(
    new Set(
      (auth.roles ?? [])
        .map((role) => role.cooperative_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  )

  let availableCooperatives: { id: string; name: string }[] = []
  if (cooperativeIds.length > 0) {
    const { data: cooperatives, error: cooperativesError } = await db
      .from('cooperatives')
      .select('id, name')
      .in('id', cooperativeIds)
      .order('name', { ascending: true })

    if (cooperativesError) {
      return NextResponse.json({ error: cooperativesError.message }, { status: 500 })
    }
    availableCooperatives = cooperatives ?? []
  }

  const onboardingSteps = normaliseSteps(data?.onboarding_steps)

  return NextResponse.json({
    ...data,
    logo_url: settings?.logo_url ?? null,
    primary_color: settings?.primary_color ?? null,
    co2_conversion_factor: settings?.co2_conversion_factor ?? 0.233,
    available_cooperatives: availableCooperatives,
  })
}

/**
 * PATCH /api/cooperative/me — mark an onboarding checklist step complete for
 * the authenticated cooperative. Completion state is persisted server-side on
 * the cooperative row so it is shared across devices and users.
 *
 * Body: { step: OnboardingStep }
 */
export async function PATCH(req: NextRequest) {
  const auth = await requireAuth(req)
  if (isAuthError(auth)) return auth

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const step = (body as { step?: unknown } | null)?.step
  if (!isOnboardingStep(step)) {
    return NextResponse.json(
      { error: `step must be one of: ${ONBOARDING_STEPS.join(', ')}` },
      { status: 400 },
    )
  }

  // Service role required (justified): onboarding state is written to the
  // cooperatives table, which has no member-scoped write RLS policy. The
  // cooperative id is taken from the authenticated session, never the body.
  // See docs/adr/007-supabase-service-role-usage.md
  const db = createServiceClient()

  const { data: current, error: readError } = await db
    .from('cooperatives')
    .select('id, onboarding_steps')
    .eq('id', auth.cooperativeId)
    .single()

  if (readError) {
    return NextResponse.json({ error: readError.message }, { status: 500 })
  }

  const existing = normaliseSteps(current?.onboarding_steps)
  const nextSteps = normaliseSteps([...existing, step])

  if (nextSteps.length !== existing.length) {
    const { error: updateError } = await db
      .from('cooperatives')
      .update({ onboarding_steps: nextSteps })
      .eq('id', auth.cooperativeId)

    if (updateError) {
      return NextResponse.json({ error: updateError.message }, { status: 500 })
    }
  }

  return NextResponse.json({
    onboarding_steps: nextSteps,
    onboarding_completed: nextSteps.length === ONBOARDING_STEPS.length,
  })
}