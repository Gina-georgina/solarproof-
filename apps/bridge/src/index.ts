import 'dotenv/config'
import pino from 'pino'
import { createClient } from '@supabase/supabase-js'
import { loadConfig, ConfigError } from './config'
import { createEthersIssuer } from './issuer'
import { createSupabaseStore } from './store'
import { createProcessor } from './processor'
import { createBridge } from './bridge'

const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  ...(process.env.NODE_ENV !== 'production' ? { transport: { target: 'pino-pretty' } } : {}),
})

async function main(): Promise<void> {
  const config = loadConfig()

  const client = createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const issuer = createEthersIssuer(config)
  const store = createSupabaseStore(client)
  const processor = createProcessor({
    store,
    issuer,
    logger,
    beneficiary: config.beneficiary ?? issuer.address,
    topic: config.certificateTopic,
    maxRetries: config.maxRetries,
    retryBaseMs: config.retryBaseMs,
  })
  const bridge = createBridge({
    client,
    store,
    processor,
    logger,
    reconcileIntervalMs: config.reconcileIntervalMs,
  })

  await bridge.start()

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'bridge.shutdown')
    void bridge.stop().finally(() => process.exit(0))
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError) {
    logger.error({ error: err.message }, 'bridge.invalid_configuration')
  } else {
    logger.error({ error: err instanceof Error ? err.message : String(err) }, 'bridge.fatal')
  }
  process.exit(1)
})
