import { NextRequest, NextResponse } from 'next/server';
import { createServerClient, type CookieOptions } from '@supabase/ssr';

const PKCE_VERIFIER_COOKIE = 'sb-pkce-code-verifier';
const ACCESS_TOKEN_COOKIE = 'sb-access-token';
const REFRESH_TOKEN_COOKIE = 'sb-refresh-token';

const isProduction = process.env.NODE_ENV === 'production';

function buildCookieOptions(maxAge: number): CookieOptions {
  return {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    path: '/',
    maxAge,
  };
}

function getSafeRedirectPath(next: string | null): string {
  if (!next) {
    return '/';
  }
  // Only allow relative paths to prevent open redirects.
  if (!next.startsWith('/') || next.startsWith('//')) {
    return '/';
  }
  return next;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get('code');
  const next = getSafeRedirectPath(searchParams.get('next'));
  const error = searchParams.get('error');
  const errorDescription = searchParams.get('error_description');

  if (error) {
    const redirectUrl = new URL('/login', request.url);
    redirectUrl.searchParams.set('error', errorDescription ?? error);
    return NextResponse.redirect(redirectUrl);
  }

  if (!code) {
    const redirectUrl = new URL('/login', request.url);
    redirectUrl.searchParams.set('error', 'missing_code');
    return NextResponse.redirect(redirectUrl);
  }

  const codeVerifier = request.cookies.get(PKCE_VERIFIER_COOKIE)?.value;

  if (!codeVerifier) {
    const redirectUrl = new URL('/login', request.url);
    redirectUrl.searchParams.set('error', 'missing_code_verifier');
    return NextResponse.redirect(redirectUrl);
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseAnonKey) {
    const redirectUrl = new URL('/login', request.url);
    redirectUrl.searchParams.set('error', 'supabase_not_configured');
    return NextResponse.redirect(redirectUrl);
  }

  try {
    const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll() {
          // Cookies are set explicitly on the response below.
        },
      },
    });

    const { data, error: exchangeError } = await supabase.auth.exchangeCodeForSession(code);

    if (exchangeError || !data.session) {
      const redirectUrl = new URL('/login', request.url);
      redirectUrl.searchParams.set('error', 'code_exchange_failed');
      return NextResponse.redirect(redirectUrl);
    }

    const { session } = data;
    const response = NextResponse.redirect(new URL(next, request.url));

    response.cookies.set(
      ACCESS_TOKEN_COOKIE,
      session.access_token,
      buildCookieOptions(session.expires_in ?? 3600),
    );

    if (session.refresh_token) {
      response.cookies.set(
        REFRESH_TOKEN_COOKIE,
        session.refresh_token,
        buildCookieOptions(60 * 60 * 24 * 30),
      );
    }

    // Clear the PKCE verifier now that the exchange is complete.
    response.cookies.set(PKCE_VERIFIER_COOKIE, '', buildCookieOptions(0));

    return response;
  } catch {
    const redirectUrl = new URL('/login', request.url);
    redirectUrl.searchParams.set('error', 'code_exchange_failed');
    return NextResponse.redirect(redirectUrl);
  }
}