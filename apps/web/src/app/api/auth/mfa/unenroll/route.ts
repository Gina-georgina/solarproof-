import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireAal2 } from '@/lib/auth';

export const dynamic = 'force-dynamic';

interface UnenrollBody {
  code?: string;
  factorId?: string;
}

function getSupabaseClient(accessToken: string) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!url || !anonKey) {
    throw new Error('Supabase environment variables are not configured');
  }

  return createClient(url, anonKey, {
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

export async function POST(request: NextRequest) {
  // Require an AAL2 session before allowing MFA unenrollment.
  const guard = await requireAal2(request);
  if (!guard.ok) {
    return NextResponse.json(
      {
        error: guard.error ?? 'mfa_required',
        message: 'AAL2 session required to unenroll MFA.',
      },
      { status: 403 },
    );
  }

  let body: UnenrollBody;
  try {
    body = (await request.json()) as UnenrollBody;
  } catch {
    return NextResponse.json(
      { error: 'invalid_request', message: 'Request body must be valid JSON.' },
      { status: 400 },
    );
  }

  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!/^\d{6}$/.test(code)) {
    return NextResponse.json(
      {
        error: 'invalid_totp',
        message: 'A valid 6-digit TOTP confirmation code is required.',
      },
      { status: 400 },
    );
  }

  const accessToken = guard.accessToken;
  if (!accessToken) {
    return NextResponse.json(
      { error: 'mfa_required', message: 'Missing access token.' },
      { status: 403 },
    );
  }

  const supabase = getSupabaseClient(accessToken);

  // Resolve the caller's factor. Prefer an explicit factorId if provided,
  // otherwise look up the user's verified TOTP factor.
  let factorId = typeof body.factorId === 'string' ? body.factorId.trim() : '';

  if (!factorId) {
    const { data: factorsData, error: factorsError } =
      await supabase.auth.mfa.listFactors();

    if (factorsError) {
      return NextResponse.json(
        {
          error: 'mfa_lookup_failed',
          message: factorsError.message ?? 'Unable to list MFA factors.',
        },
        { status: 500 },
      );
    }

    const totpFactors = (factorsData?.totp ?? []).filter(
      (factor) => factor.status === 'verified',
    );

    if (totpFactors.length === 0) {
      return NextResponse.json(
        {
          error: 'no_mfa_factor',
          message: 'No verified TOTP factor found for this account.',
        },
        { status: 400 },
      );
    }

    factorId = totpFactors[0].id;
  }

  // Confirm the TOTP code against the factor before unenrolling.
  const { data: challengeData, error: challengeError } =
    await supabase.auth.mfa.challenge({ factorId });

  if (challengeError || !challengeData?.id) {
    return NextResponse.json(
      {
        error: 'mfa_challenge_failed',
        message:
          challengeError?.message ?? 'Unable to create MFA challenge.',
      },
      { status: 400 },
    );
  }

  const { error: verifyError } = await supabase.auth.mfa.verify({
    factorId,
    challengeId: challengeData.id,
    code,
  });

  if (verifyError) {
    return NextResponse.json(
      {
        error: 'invalid_totp',
        message: verifyError.message ?? 'Invalid TOTP confirmation code.',
      },
      { status: 400 },
    );
  }

  const { error: unenrollError } = await supabase.auth.mfa.unenroll({
    factorId,
  });

  if (unenrollError) {
    return NextResponse.json(
      {
        error: 'mfa_unenroll_failed',
        message: unenrollError.message ?? 'Unable to unenroll MFA factor.',
      },
      { status: 500 },
    );
  }

  return NextResponse.json(
    {
      success: true,
      factorId,
      message: 'MFA factor unenrolled successfully.',
    },
    { status: 200 },
  );
}