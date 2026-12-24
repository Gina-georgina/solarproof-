import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Plan = 'free' | 'pro';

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
    throw new Error('Supabase service role credentials are not configured');
  }
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function resolvePlanFromSubscription(subscription: Stripe.Subscription): Plan {
  const activeStatuses: Stripe.Subscription.Status[] = ['active', 'trialing'];
  if (!activeStatuses.includes(subscription.status)) {
    return 'free';
  }
  const priceId = subscription.items.data[0]?.price?.id;
  const proPriceIds = [
    process.env.STRIPE_PRICE_MONTHLY,
    process.env.STRIPE_PRICE_ANNUAL,
  ].filter((value): value is string => Boolean(value));

  if (priceId && proPriceIds.length > 0) {
    return proPriceIds.includes(priceId) ? 'pro' : 'free';
  }
  return 'pro';
}

async function updateCooperative(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  filter: { cooperativeId?: string | null; customerId?: string | null },
  updates: Record<string, unknown>,
): Promise<{ error: string | null }> {
  if (filter.cooperativeId) {
    const { error } = await supabase
      .from('cooperatives')
      .update(updates)
      .eq('id', filter.cooperativeId);
    return { error: error ? error.message : null };
  }

  if (filter.customerId) {
    const { error } = await supabase
      .from('cooperatives')
      .update(updates)
      .eq('stripe_customer_id', filter.customerId);
    return { error: error ? error.message : null };
  }

  return { error: 'No cooperative identifier available for update' };
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error('[billing/webhook] STRIPE_WEBHOOK_SECRET is not configured');
    return NextResponse.json({ error: 'Webhook not configured' }, { status: 500 });
  }

  const signature = request.headers.get('stripe-signature');
  if (!signature) {
    return NextResponse.json({ error: 'Missing Stripe signature' }, { status: 400 });
  }

  const rawBody = await request.text();

  let stripe: Stripe;
  let supabase: ReturnType<typeof getSupabaseAdmin>;
  try {
    stripe = getStripe();
    supabase = getSupabaseAdmin();
  } catch (error) {
    console.error('[billing/webhook] Configuration error:', error);
    return NextResponse.json({ error: 'Server configuration error' }, { status: 500 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (error) {
    console.error('[billing/webhook] Signature verification failed:', error);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        const cooperativeId =
          session.client_reference_id ?? session.metadata?.cooperative_id ?? null;
        const customerId =
          typeof session.customer === 'string'
            ? session.customer
            : session.customer?.id ?? null;
        const subscriptionId =
          typeof session.subscription === 'string'
            ? session.subscription
            : session.subscription?.id ?? null;

        let plan: Plan = 'pro';
        let subscriptionStatus: string | null = 'active';

        if (subscriptionId) {
          const subscription = await stripe.subscriptions.retrieve(subscriptionId);
          plan = resolvePlanFromSubscription(subscription);
          subscriptionStatus = subscription.status;
        }

        const { error } = await updateCooperative(
          supabase,
          { cooperativeId, customerId },
          {
            plan,
            stripe_customer_id: customerId,
            stripe_subscription_id: subscriptionId,
            subscription_status: subscriptionStatus,
          },
        );

        if (error) {
          console.error('[billing/webhook] Failed to update cooperative:', error);
          return NextResponse.json({ error: 'Failed to update cooperative' }, { status: 500 });
        }
        break;
      }

      case 'customer.subscription.updated': {
        const subscription = event.data.object as Stripe.Subscription;
        const customerId =
          typeof subscription.customer === 'string'
            ? subscription.customer
            : subscription.customer.id;
        const cooperativeId = subscription.metadata?.cooperative_id ?? null;
        const plan = resolvePlanFromSubscription(subscription);

        const { error } = await updateCooperative(
          supabase,
          { cooperativeId, customerId },
          {
            plan,
            stripe_customer_id: customerId,
            stripe_subscription_id: subscription.id,
            subscription_status: subscription.status,
          },
        );

        if (error) {
          console.error('[billing/webhook] Failed to update cooperative:', error);
          return NextResponse.json({ error: 'Failed to update cooperative' }, { status: 500 });
        }
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;
        const customerId =
          typeof subscription.customer === 'string'
            ? subscription.customer
            : subscription.customer.id;
        const cooperativeId = subscription.metadata?.cooperative_id ?? null;

        const { error } = await updateCooperative(
          supabase,
          { cooperativeId, customerId },
          {
            plan: 'free',
            stripe_customer_id: customerId,
            stripe_subscription_id: null,
            subscription_status: subscription.status,
          },
        );

        if (error) {
          console.error('[billing/webhook] Failed to update cooperative:', error);
          return NextResponse.json({ error: 'Failed to update cooperative' }, { status: 500 });
        }
        break;
      }

      default:
        break;
    }
  } catch (error) {
    console.error(`[billing/webhook] Error handling event ${event.type}:`, error);
    return NextResponse.json({ error: 'Webhook handler error' }, { status: 500 });
  }

  return NextResponse.json({ received: true }, { status: 200 });
}