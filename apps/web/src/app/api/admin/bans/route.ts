import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { listBannedIps, unbanIp } from '@/lib/ip-ban';

const unbanSchema = z.object({
  ip: z.string().min(1, 'IP address is required'),
});

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const bans = await listBannedIps();
    return NextResponse.json({ bans });
  } catch (error) {
    console.error('Failed to list banned IPs:', error);
    return NextResponse.json(
      { error: 'Failed to list banned IPs' },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await requireAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = unbanSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const { ip } = parsed.data;

  try {
    await unbanIp(ip);

    const supabase = createServiceClient();
    const { error: auditError } = await supabase.from('audit_logs').insert({
      action: 'ip.unban',
      actor_id: auth.user?.id ?? null,
      actor_email: auth.user?.email ?? null,
      target: ip,
      metadata: { ip },
    });

    if (auditError) {
      console.error('Failed to write audit log for ip.unban:', auditError);
    }

    return NextResponse.json({ success: true, ip });
  } catch (error) {
    console.error('Failed to unban IP:', error);
    return NextResponse.json(
      { error: 'Failed to unban IP' },
      { status: 500 }
    );
  }
}