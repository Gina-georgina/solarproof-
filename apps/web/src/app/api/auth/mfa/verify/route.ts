import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';

const ACCESS_COOKIE = 'sb-access-token';
const REFRESH_COOKIE = 'sb-refresh-token';

function isValidTotp(code: unknown): code is string {
  return typeof code === 'string' && /^\d{6}$/.test(code.trim());
}

export async function POST(request: NextRequest) {
  let body: { code?: unknown; factorId?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  }

  const code = typeof body.code === 'string' ? body.code.trim() : body.code;
  if (!isValidTotp(code)) {
    return NextResponse.json(
      { error: 'invalid_code', message: 'A 6-digit TOTP code is required.' },
      { status: 400 }
    );
  }

  const cookieStore = await cookies();

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) => {
              cookieStore.set(name, value, options);
            });
          } catch {
            // Called from a Server Component context; cookies are read-only.
          }
        },
      },
    }
  );

  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();

  if (userError || !user) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }

  // Resolve the factor to verify. Prefer an explicit factorId, otherwise
  // fall back to the user's first verified TOTP factor.
  let factorId = typeof body.factorId === 'string' ? body.factorId : undefined;

  if (!factorId) {
    const { data: factorsData, error: factorsError } =
      await supabase.auth.mfa.listFactors();

    if (factorsError) {
      return NextResponse.json(
        { error: 'mfa_list_failed', message: factorsError.message },
        { status: 500 }
      );
    }

    const totpFactors = (factorsData?.totp ?? []).filter(
      (factor) => factor.status === 'verified'
    );

    if (totpFactors.length === 0) {
      return NextResponse.json(
        { error: 'no_factor', message: 'No verified TOTP factor found.' },
        { status: 400 }
      );
    }

    factorId = totpFactors[0].id;
  }

  // Create a challenge for the factor.
  const { data: challengeData, error: challengeError } =
    await supabase.auth.mfa.challenge({ factorId });

  if (challengeError || !challengeData) {
    return NextResponse.json(
      {
        error: 'challenge_failed',
        message: challengeError?.message ?? 'Unable to create MFA challenge.',
      },
      { status: 400 }
    );
  }

  // Verify the submitted code against the challenge.
  const { data: verifyData, error: verifyError } =
    await supabase.auth.mfa.verify({
      factorId,
      challengeId: challengeData.id,
      code,
    });

  if (verifyError || !verifyData) {
    return NextResponse.json(
      {
        error: 'invalid_code',
        message: verifyError?.message ?? 'Invalid TOTP code.',
      },
      { status: 400 }
    );
  }

  // Refresh the session so the returned tokens carry the elevated aal2 claim.
  const { data: sessionData, error: sessionError } =
    await supabase.auth.getSession();

  if (sessionError || !sessionData.session) {
    return NextResponse.json(
      { error: 'session_refresh_failed' },
      { status: 500 }
    );
  }

  const session = sessionData.session;

  const response = NextResponse.json(
    {
      status: 'verified',
      factorId,
      aal: 'aal2',
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      expires_at: session.expires_at,
      expires_in: session.expires_in,
      token_type: session.token_type,
    },
    { status: 200 }
  );

  const secure = process.env.NODE_ENV === 'production';

  response.cookies.set(ACCESS_COOKIE, session.access_token, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: session.expires_in ?? 3600,
  });

  response.cookies.set(REFRESH_COOKIE, session.refresh_token, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 30,
  });

  return response;
}