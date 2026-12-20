import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth'
import { checkRateLimit } from '@/lib/rate-limit'
import { hashApiKey, extractApiKey } from '@/lib/api-keys'

export const dynamic = 'force-dynamic'

const PUBLIC_KEY_RATE_LIMIT = 100
const PUBLIC_KEY_RATE_WINDOW_MS = 60 * 1000
const REQUIRED_SCOPE = 'certificates:read'

export async function GET(request: NextRequest) {
  const apiKey = extractApiKey(request)

  if (apiKey) {
    const keyRecord = await prisma.apiKey.findUnique({
      where: { keyHash: hashApiKey(apiKey) },
    })

    if (!keyRecord) {
      return NextResponse.json({ error: 'Invalid API key' }, { status: 401 })
    }

    if (keyRecord.revokedAt) {
      return NextResponse.json({ error: 'API key has been revoked' }, { status: 401 })
    }

    if (keyRecord.type === 'PUBLIC') {
      const scopes: string[] = Array.isArray(keyRecord.scopes) ? keyRecord.scopes : []
      if (!scopes.includes(REQUIRED_SCOPE)) {
        return NextResponse.json(
          { error: 'API key does not have the required scope' },
          { status: 403 }
        )
      }

      const rateLimit = await checkRateLimit({
        key: `public-api-key:${keyRecord.id}`,
        limit: PUBLIC_KEY_RATE_LIMIT,
        windowMs: PUBLIC_KEY_RATE_WINDOW_MS,
      })

      if (!rateLimit.allowed) {
        const retryAfter = Math.max(1, Math.ceil((rateLimit.resetAt - Date.now()) / 1000))
        return NextResponse.json(
          { error: 'Rate limit exceeded' },
          {
            status: 429,
            headers: {
              'Retry-After': String(retryAfter),
              'X-RateLimit-Limit': String(PUBLIC_KEY_RATE_LIMIT),
              'X-RateLimit-Remaining': '0',
              'X-RateLimit-Reset': String(Math.ceil(rateLimit.resetAt / 1000)),
            },
          }
        )
      }

      const response = await handleCertificatesRequest(request, keyRecord.cooperativeId)
      response.headers.set('X-RateLimit-Limit', String(PUBLIC_KEY_RATE_LIMIT))
      response.headers.set('X-RateLimit-Remaining', String(rateLimit.remaining))
      response.headers.set('X-RateLimit-Reset', String(Math.ceil(rateLimit.resetAt / 1000)))
      return response
    }
  }

  const auth = await authenticateRequest(request)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  return handleCertificatesRequest(request, auth.cooperativeId)
}

async function handleCertificatesRequest(
  request: NextRequest,
  cooperativeId: string
): Promise<NextResponse> {
  const { searchParams } = new URL(request.url)
  const limit = Math.min(parseInt(searchParams.get('limit') || '50', 10) || 50, 100)
  const offset = Math.max(parseInt(searchParams.get('offset') || '0', 10) || 0, 0)

  const [certificates, total] = await Promise.all([
    prisma.certificate.findMany({
      where: { cooperativeId },
      orderBy: { issuedAt: 'desc' },
      take: limit,
      skip: offset,
    }),
    prisma.certificate.count({ where: { cooperativeId } }),
  ])

  return NextResponse.json({
    data: certificates,
    pagination: { limit, offset, total },
  })
}