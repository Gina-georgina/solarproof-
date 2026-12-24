import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireAuth } from '@/lib/auth';

export const dynamic = 'force-dynamic';

interface BackupCode {
  code: string;
}

function generateBackupCodes(count = 10): BackupCode[] {
  const codes: BackupCode[] = [];
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let i = 0; i < count; i++) {
    let code = '';
    for (let j = 0; j < 10; j++) {
      if (j === 5) code += '-';
      code += alphabet[Math.floor(Math.random() * alphabet.length)];
    }
    codes.push({ code });
  }
  return codes;
}

export async function POST(request: NextRequest) {
  const auth = await requireAuth(request);
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseAnonKey) {
    return NextResponse.json(
      { error: 'Supabase configuration is missing' },
      { status: 500 }
    );
  }

  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    global: {
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
      },
    },
  });

  // Check whether a TOTP factor is already enrolled for this user.
  const { data: factorsData, error: factorsError } = await supabase.auth.mfa.listFactors();
  if (factorsError) {
    return NextResponse.json(
      { error: 'Failed to list MFA factors', details: factorsError.message },
      { status: 500 }
    );
  }

  const existingTotp = (factorsData?.all ?? []).filter(
    (factor) => factor.factor_type === 'totp' && factor.status === 'verified'
  );
  if (existingTotp.length > 0) {
    return NextResponse.json(
      { error: 'A TOTP factor is already enrolled for this account' },
      { status: 409 }
    );
  }

  // Remove any unverified TOTP factors left over from previous attempts.
  const unverifiedTotp = (factorsData?.all ?? []).filter(
    (factor) => factor.factor_type === 'totp' && factor.status !== 'verified'
  );
  for (const factor of unverifiedTotp) {
    await supabase.auth.mfa.unenroll({ factorId: factor.id });
  }

  const { data: enrollData, error: enrollError } = await supabase.auth.mfa.enroll({
    factorType: 'totp',
    friendlyName: `operator-${auth.userId}`,
  });

  if (enrollError || !enrollData) {
    return NextResponse.json(
      { error: 'Failed to enroll TOTP factor', details: enrollError?.message },
      { status: 400 }
    );
  }

  const backupCodes = generateBackupCodes();

  return NextResponse.json(
    {
      factorId: enrollData.id,
      type: enrollData.type,
      totp: {
        qrCode: enrollData.totp.qr_code,
        uri: enrollData.totp.uri,
        secret: enrollData.totp.secret,
      },
      backupCodes: backupCodes.map((entry) => entry.code),
    },
    { status: 200 }
  );
}