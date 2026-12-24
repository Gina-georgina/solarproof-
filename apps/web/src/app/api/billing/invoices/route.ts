import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';

export const dynamic = 'force-dynamic';

function getStripe(): Stripe {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    throw new Error('STRIPE_SECRET_KEY is not configured');
  }
  return new Stripe(secretKey, { apiVersion: '2024-06-20' });
}

function getSupabaseAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) {
    throw new Error('Supabase admin credentials are not configured');
  }
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export interface NormalizedInvoice {
  id: string;
  amount: number;
  currency: string;
  status: string | null;
  created: number;
  invoice_pdf: string | null;
}

export async function GET(request: NextRequest) {
  try {
    const authHeader = request.headers.get('authorization');
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : null;

    if (!token) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const supabase = getSupabaseAdmin();

    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData?.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const userId = userData.user.id;

    const { data: membership, error: membershipError } = await supabase
      .from('cooperative_members')
      .select('cooperative_id, cooperatives(id, stripe_customer_id)')
      .eq('user_id', userId)
      .limit(1)
      .maybeSingle();

    if (membershipError) {
      return NextResponse.json(
        { error: 'Failed to load cooperative membership' },
        { status: 500 }
      );
    }

    if (!membership) {
      return NextResponse.json({ error: 'No cooperative found for user' }, { status: 404 });
    }

    const cooperative = Array.isArray(membership.cooperatives)
      ? membership.cooperatives[0]
      : membership.cooperatives;

    const stripeCustomerId: string | null = cooperative?.stripe_customer_id ?? null;

    if (!stripeCustomerId) {
      return NextResponse.json({ invoices: [] as NormalizedInvoice[] });
    }

    const stripe = getStripe();
    const limitParam = Number(request.nextUrl.searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 100) : 50;

    const invoices = await stripe.invoices.list({
      customer: stripeCustomerId,
      limit,
    });

    const normalized: NormalizedInvoice[] = invoices.data.map((invoice) => ({
      id: invoice.id,
      amount: invoice.amount_paid ?? invoice.amount_due ?? invoice.total ?? 0,
      currency: invoice.currency,
      status: invoice.status ?? null,
      created: invoice.created,
      invoice_pdf: invoice.invoice_pdf ?? null,
    }));

    return NextResponse.json({ invoices: normalized });
  } catch (error) {
    console.error('Error listing billing invoices:', error);
    return NextResponse.json({ error: 'Failed to list invoices' }, { status: 500 });
  }
}