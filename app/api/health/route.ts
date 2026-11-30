import { NextResponse } from 'next/server'
import { redis, isRedisAvailable } from '@/lib/redis'
import { getWhatsAppCredentials, getCredentialsSource } from '@/lib/whatsapp-credentials'
import { supabase, isSupabaseConfigured } from '@/lib/supabase'
import { getCurrentUser } from '@/lib/clerk-auth'

// Build Vercel dashboard URL dynamically from environment
function getVercelDashboardUrl(): string | null {
  const vercelUrl = process.env.VERCEL_URL
  if (!vercelUrl) return null

  const cleanUrl = vercelUrl.replace('.vercel.app', '')
  const scopeMatch = cleanUrl.match(/-([a-z0-9]+-projects)$/) || cleanUrl.match(/-([a-z0-9-]+)$/)
  if (!scopeMatch) return null

  const scope = scopeMatch[1]
  const beforeScope = cleanUrl.replace(`-${scope}`, '')
  const lastHyphen = beforeScope.lastIndexOf('-')
  if (lastHyphen === -1) return null

  const possibleHash = beforeScope.substring(lastHyphen + 1)
  const projectName = beforeScope.substring(0, lastHyphen)

  if (!/^[a-z0-9]{7,12}$/.test(possibleHash)) {
    return null
  }

  return `https://vercel.com/${scope}/${projectName}`
}

interface HealthCheckResult {
  overall: 'healthy' | 'degraded' | 'unhealthy'
  services: {
    database: {
      status: 'ok' | 'error' | 'not_configured'
      provider: 'supabase' | 'turso' | 'none'
      latency?: number
      message?: string
    }
    redis: {
      status: 'ok' | 'error' | 'not_configured'
      latency?: number
      message?: string
    }
    qstash: {
      status: 'ok' | 'error' | 'not_configured'
      message?: string
    }
    whatsapp: {
      status: 'ok' | 'error' | 'not_configured'
      source?: 'redis' | 'env' | 'none'
      phoneNumber?: string
      message?: string
    }
  }
  vercel?: {
    dashboardUrl: string | null
    storesUrl: string | null
    env: string
  }
  timestamp: string
}

export async function GET() {
  const dashboardUrl = getVercelDashboardUrl()

  const result: HealthCheckResult = {
    overall: 'healthy',
    services: {
      database: { status: 'not_configured', provider: 'none' },
      redis: { status: 'not_configured' },
      qstash: { status: 'not_configured' },
      whatsapp: { status: 'not_configured' },
    },
    vercel: {
      dashboardUrl,
      storesUrl: dashboardUrl ? `${dashboardUrl}/stores` : null,
      env: process.env.VERCEL_ENV || 'development',
    },
    timestamp: new Date().toISOString(),
  }

  // 1. Check Database (Supabase preferred)
  if (isSupabaseConfigured()) {
    try {
      const start = Date.now()
      const { error } = await supabase.from('settings').select('key').limit(1)
      const latency = Date.now() - start

      if (error && !error.message.includes('does not exist')) {
        throw error
      }

      result.services.database = {
        status: 'ok',
        provider: 'supabase',
        latency,
        message: `Supabase connected (${latency}ms)`,
      }
    } catch (error) {
      result.services.database = {
        status: 'error',
        provider: 'supabase',
        message: error instanceof Error ? error.message : 'Connection failed',
      }
      result.overall = 'unhealthy'
    }
  } else {
    result.services.database = {
      status: 'not_configured',
      provider: 'none',
      message: 'Supabase not configured',
    }
    result.overall = 'unhealthy'
  }

  // 2. Check Redis
  if (isRedisAvailable() && redis) {
    try {
      const start = Date.now()
      await redis.ping()
      const latency = Date.now() - start
      result.services.redis = {
        status: 'ok',
        latency,
        message: `Connected (${latency}ms)`,
      }
    } catch (error) {
      result.services.redis = {
        status: 'error',
        message: error instanceof Error ? error.message : 'Connection failed',
      }
      result.overall = 'degraded'
    }
  } else {
    const hasRedisUrl = !!(
      process.env.UPSTASH_REDIS_REST_URL ||
      process.env.UPSTASH_REDIS_REST_KV_REST_API_URL ||
      process.env.KV_REST_API_URL
    )
    result.services.redis = {
      status: 'not_configured',
      message: hasRedisUrl
        ? 'Redis URL found but token missing'
        : 'UPSTASH_REDIS_REST_URL not configured',
    }
    result.overall = 'degraded'
  }

  // 3. Check QStash
  if (process.env.QSTASH_TOKEN) {
    result.services.qstash = {
      status: 'ok',
      message: 'Token configured',
    }
  } else {
    result.services.qstash = {
      status: 'not_configured',
      message: 'QSTASH_TOKEN not configured',
    }
    result.overall = 'degraded'
  }

  // 4. Check WhatsApp credentials
  try {
    const source = await getCredentialsSource()
    const credentials = await getWhatsAppCredentials()

    if (credentials) {
      // Test connection to Meta API
      const testUrl = `https://graph.facebook.com/v24.0/${credentials.phoneNumberId}?fields=display_phone_number`
      const response = await fetch(testUrl, {
        headers: { 'Authorization': `Bearer ${credentials.accessToken}` },
      })

      if (response.ok) {
        const data = await response.json()
        result.services.whatsapp = {
          status: 'ok',
          source,
          phoneNumber: data.display_phone_number,
          message: `Connected: ${data.display_phone_number}`,
        }
      } else {
        const error = await response.json()
        result.services.whatsapp = {
          status: 'error',
          source,
          message: error.error?.message || 'Token invalid or expired',
        }
        result.overall = 'degraded'
      }
    } else {
      result.services.whatsapp = {
        status: 'not_configured',
        source: 'none',
        message: 'WhatsApp credentials not configured',
      }
      result.overall = 'unhealthy'
    }
  } catch (error) {
    result.services.whatsapp = {
      status: 'error',
      message: error instanceof Error ? error.message : 'Unknown error',
    }
    result.overall = 'degraded'
  }

  // Determine overall status
  const statuses = Object.values(result.services).map(s => s.status)
  if (statuses.every(s => s === 'ok')) {
    result.overall = 'healthy'
  } else if (statuses.some(s => s === 'error') || statuses.filter(s => s === 'not_configured').length > 1) {
    result.overall = 'unhealthy'
  } else {
    result.overall = 'degraded'
  }

  // Rota pública (checagem do deploy): número do WhatsApp global e erros internos só para o super admin
  const user = await getCurrentUser()
  if (!user?.isSuperAdmin) {
    for (const service of Object.values(result.services) as { message?: string; phoneNumber?: string }[]) {
      delete service.message
      delete service.phoneNumber
    }
  }

  return NextResponse.json(result, {
    headers: {
      // A resposta muda conforme quem chama: não pode ficar em cache compartilhado
      'Cache-Control': 'private, max-age=30',
    },
  })
}
