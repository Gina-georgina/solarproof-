import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const HEX_COLOR_REGEX = /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/;
const MAX_LOGO_URL_LENGTH = 2048;

function getSupabaseClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!url || !key) {
    throw new Error('Supabase environment variables are not configured');
  }

  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function getAuthenticatedUser(request: NextRequest) {
  const authHeader = request.headers.get('authorization');
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

  if (!token) {
    return { user: null, error: 'Missing authorization token' };
  }

  const supabase = getSupabaseClient();
  const { data, error } = await supabase.auth.getUser(token);

  if (error || !data?.user) {
    return { user: null, error: 'Invalid or expired authorization token' };
  }

  return { user: data.user, error: null };
}

async function getCooperativeIdForUser(userId: string) {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('cooperative_members')
    .select('cooperative_id')
    .eq('user_id', userId)
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to resolve cooperative: ${error.message}`);
  }

  return data?.cooperative_id ?? null;
}

function validateLogoUrl(value: unknown): { valid: boolean; value: string | null; error?: string } {
  if (value === null || value === undefined || value === '') {
    return { valid: true, value: null };
  }

  if (typeof value !== 'string') {
    return { valid: false, value: null, error: 'logo_url must be a string' };
  }

  const trimmed = value.trim();

  if (trimmed.length === 0) {
    return { valid: true, value: null };
  }

  if (trimmed.length > MAX_LOGO_URL_LENGTH) {
    return { valid: false, value: null, error: 'logo_url is too long' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, value: null, error: 'logo_url must be a valid URL' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, value: null, error: 'logo_url must use http or https' };
  }

  return { valid: true, value: trimmed };
}

function validatePrimaryColor(value: unknown): { valid: boolean; value: string | null; error?: string } {
  if (value === null || value === undefined || value === '') {
    return { valid: true, value: null };
  }

  if (typeof value !== 'string') {
    return { valid: false, value: null, error: 'primary_color must be a string' };
  }

  const trimmed = value.trim();

  if (trimmed.length === 0) {
    return { valid: true, value: null };
  }

  if (!HEX_COLOR_REGEX.test(trimmed)) {
    return { valid: false, value: null, error: 'primary_color must be a valid hex color (e.g. #1A2B3C)' };
  }

  return { valid: true, value: trimmed.toUpperCase() };
}

export async function GET(request: NextRequest) {
  try {
    const { user, error: authError } = await getAuthenticatedUser(request);

    if (!user) {
      return NextResponse.json({ error: authError ?? 'Unauthorized' }, { status: 401 });
    }

    const cooperativeId = await getCooperativeIdForUser(user.id);

    if (!cooperativeId) {
      return NextResponse.json({ error: 'No cooperative found for user' }, { status: 404 });
    }

    const supabase = getSupabaseClient();
    const { data, error } = await supabase
      .from('cooperative_settings')
      .select('cooperative_id, logo_url, primary_color, updated_at')
      .eq('cooperative_id', cooperativeId)
      .maybeSingle();

    if (error) {
      return NextResponse.json({ error: `Failed to load branding: ${error.message}` }, { status: 500 });
    }

    return NextResponse.json(
      {
        branding: {
          cooperative_id: cooperativeId,
          logo_url: data?.logo_url ?? null,
          primary_color: data?.primary_color ?? null,
          updated_at: data?.updated_at ?? null,
        },
      },
      { status: 200 },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function PUT(request: NextRequest) {
  try {
    const { user, error: authError } = await getAuthenticatedUser(request);

    if (!user) {
      return NextResponse.json({ error: authError ?? 'Unauthorized' }, { status: 401 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }

    const payload = body as Record<string, unknown>;

    const logoResult = validateLogoUrl(payload.logo_url);
    if (!logoResult.valid) {
      return NextResponse.json({ error: logoResult.error }, { status: 400 });
    }

    const colorResult = validatePrimaryColor(payload.primary_color);
    if (!colorResult.valid) {
      return NextResponse.json({ error: colorResult.error }, { status: 400 });
    }

    const cooperativeId = await getCooperativeIdForUser(user.id);

    if (!cooperativeId) {
      return NextResponse.json({ error: 'No cooperative found for user' }, { status: 404 });
    }

    const supabase = getSupabaseClient();
    const { data, error } = await supabase
      .from('cooperative_settings')
      .upsert(
        {
          cooperative_id: cooperativeId,
          logo_url: logoResult.value,
          primary_color: colorResult.value,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'cooperative_id' },
      )
      .select('cooperative_id, logo_url, primary_color, updated_at')
      .single();

    if (error) {
      return NextResponse.json({ error: `Failed to save branding: ${error.message}` }, { status: 500 });
    }

    return NextResponse.json(
      {
        branding: {
          cooperative_id: data.cooperative_id,
          logo_url: data.logo_url ?? null,
          primary_color: data.primary_color ?? null,
          updated_at: data.updated_at ?? null,
        },
      },
      { status: 200 },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}