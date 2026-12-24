import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { z } from 'zod';
import { requireAuth } from '@/lib/auth';
import { getSupabaseServerClient } from '@/lib/supabase/server';

export const runtime = 'nodejs';

const checkoutSchema = z.object({
  interval: z.enum(['monthly', 'annual']),
});

function getStripe(): Stripe {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    throw new Error('STRIPE_SECRET_KEY is not configured');
  }
  return new Stripe(secretKey, {
    apiVersion: '2024-06-20',
  });
}

function getPriceId(interval: 'monthly' | 'annual'): string {
  const priceId =
    interval === 'monthly'
      ? process.env.STRIPE_PRICE_MONTHLY
      : process.env.STRIPE_PRICE_ANNUAL;
  if (!priceId) {
    throw new Error(`Stripe price ID for ${interval} plan is not configured`);
  }
  return priceId;
}

function getAppUrl(req: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL;
  if (configured) {
    return configured.replace(/\/$/, '');
  }
  const origin = req.headers.get('origin');
  if (origin) {
    return origin.replace(/\/$/, '');
  }
  return new URL(req.url).origin;
}

export async function POST(req: NextRequest) {
  try {
    const auth = await requireAuth(req);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const parsed = checkoutSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: 'Invalid request',
          details: parsed.error.flatten().fieldErrors,
        },
        { status: 400 },
      );
    }

    const { interval } = parsed.data;

    const supabase = getSupabaseServerClient();

    const { data: cooperative, error: coopError } = await supabase
      .from('cooperatives')
      .select('id, name, stripe_customer_id')
      .eq('id', auth.cooperativeId)
      .single();

    if (coopError || !cooperative) {
      return NextResponse.json(
        { error: 'Cooperative not found' },
        { status: 404 },
      );
    }

    const stripe = getStripe();
    const priceId = getPriceId(interval);
    const appUrl = getAppUrl(req);

    let customerId: string | null = cooperative.stripe_customer_id ?? null;

    if (!customerId) {
      const customer = await stripe.customers.create({
        name: cooperative.name ?? undefined,
        email: auth.email ?? undefined,
        metadata: {
          cooperative_id: cooperative.id,
        },
      });
      customerId = customer.id;

      const { error: updateError } = await supabase
        .from('cooperatives')
        .update({ stripe_customer_id: customerId })
        .eq('id', cooperative.id);

      if (updateError) {
        return NextResponse.json(
          { error: 'Failed to save Stripe customer' },
          { status: 500 },
        );
      }
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${appUrl}/settings/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appUrl}/settings/billing?checkout=cancelled`,
      client_reference_id: cooperative.id,
      metadata: {
        cooperative_id: cooperative.id,
        interval,
      },
      subscription_data: {
        metadata: {
          cooperative_id: cooperative.id,
          interval,
        },
      },
      allow_promotion_codes: true,
    });

    if (!session.url) {
      return NextResponse.json(
        { error: 'Failed to create checkout session' },
        { status: 500 },
      );
    }

    return NextResponse.json({ url: session.url }, { status: 200 });
  } catch (err) {
    console.error('Billing checkout error:', err);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 },
    );
  }
}