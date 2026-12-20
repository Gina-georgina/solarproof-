import { NextRequest, NextResponse } from 'next/server'
import { GET as verifyGET } from '@/app/api/verify/route'
import { authenticatePublicApiKey, enforcePublicApiKeyRateLimit } from '@/lib/api-keys'

export async function GET(request: NextRequest) {
  const auth = await authenticatePublicApiKey(request)

  if (auth) {
    if (!auth.scopes.includes('read:verify')) {
      return NextResponse.json(
        { error: 'Forbidden: API key lacks read:verify scope' },
        { status: 403 }
      )
    }

    const rateLimit = await enforcePublicApiKeyRateLimit(auth.keyId, 100)
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Rate limit exceeded' },
        {
          status: 429,
          headers: {
            'Retry-After': String(rateLimit.retryAfterSeconds),
            'X-RateLimit-Limit': '100',
            'X-RateLimit-Remaining': '0',
          },
        }
      )
    }

    const response = await verifyGET(request)
    response.headers.set('X-RateLimit-Limit', '100')
    response.headers.set('X-RateLimit-Remaining', String(rateLimit.remaining))
    return response
  }

  return verifyGET(request)
}