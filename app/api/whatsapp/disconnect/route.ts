/**
 * POST /api/whatsapp/disconnect
 * Desconecta a instância Evolution API (logout real).
 */

import { NextResponse } from 'next/server'
import { requireManager } from '@/lib/role-guard'
import { getCurrentUser } from '@/lib/clerk-auth'
import { loadProviderConfig, isOrgScoped } from '@/lib/whatsapp-provider/factory'
import { evolutionFetch } from '@/lib/whatsapp-provider/evolution-url'

export async function POST() {
  const { error } = await requireManager()
  if (error) return error

  const user = await getCurrentUser()
  const orgId = user?.organizationId

  const config = await loadProviderConfig(orgId)
  // Sem config própria: nada a desconectar (antes derrubava a instância global "SmartZap")
  if (isOrgScoped(orgId) && !config) {
    return NextResponse.json({ error: 'WhatsApp não configurado para esta organização' }, { status: 400 })
  }

  const isEvolution = config?.type === 'evolution' || (!config && !!process.env.EVOLUTION_API_URL)
  if (!isEvolution) {
    return NextResponse.json({ error: 'Apenas Evolution API suporta disconnect via QR' }, { status: 400 })
  }

  const evolutionUrl = config?.evolutionUrl || process.env.EVOLUTION_API_URL || ''
  const evolutionApiKey = config?.evolutionApiKey || process.env.EVOLUTION_API_KEY || ''
  const evolutionInstance = isOrgScoped(orgId)
    ? config?.evolutionInstance || ''
    : config?.evolutionInstance || process.env.EVOLUTION_INSTANCE || 'SmartZap'

  if (!evolutionUrl || !evolutionApiKey || !evolutionInstance) {
    return NextResponse.json({ error: 'Configuração Evolution incompleta' }, { status: 400 })
  }

  const res = await evolutionFetch(
    evolutionUrl,
    `${evolutionUrl.replace(/\/$/, '')}/instance/logout/${evolutionInstance}`,
    {
      method: 'DELETE',
      headers: { apikey: evolutionApiKey },
    }
  ).catch((e: Error) => e)

  if (res instanceof Error || !res.ok) {
    const status = res instanceof Error ? undefined : res.status
    const text = res instanceof Error ? res.message : await res.text().catch(() => '')
    console.error('[Disconnect] Evolution logout error:', status, text.slice(0, 200))
    return NextResponse.json({ error: 'Erro ao desconectar na Evolution API', status }, { status: 502 })
  }

  return NextResponse.json({ ok: true })
}
