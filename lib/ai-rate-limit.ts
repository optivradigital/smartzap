/**
 * Limite de uso das rotas de IA por empresa (achado B5): a chave de IA é global.
 * Janela fixa de 1 h no Redis. Redis fora do ar = libera (falha aberta).
 */

import { NextResponse } from 'next/server'
import { redis } from './redis'

// shortcut: limite único e fixo para todas as empresas; virar configuração por plano se alguém bater nele
export const AI_REQUESTS_PER_HOUR = 30

async function countRequest(key: string): Promise<number> {
  const count = await redis.incr(key)
  if (count === 1) await redis.expire(key, 3600)
  return count
}

/** Conta a chamada e devolve a resposta 429 se a empresa passou do limite; senão null. */
export async function aiRateLimit(user: { id: string; organizationId?: string }): Promise<NextResponse | null> {
  const hour = Math.floor(Date.now() / 3_600_000)
  const key = `ratelimit:ai:${user.organizationId || user.id}:${hour}`
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // ioredis segura o comando enquanto reconecta: não deixar a rota esperando
    const count = await Promise.race([
      countRequest(key),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 1000) }),
    ])
    if (count <= AI_REQUESTS_PER_HOUR) return null
  } catch (e) {
    console.warn('[seg][B5] limite de IA não aplicado (Redis):', e instanceof Error ? e.message : e)
    return null
  } finally {
    clearTimeout(timer)
  }
  const retryAfter = Math.ceil(((hour + 1) * 3_600_000 - Date.now()) / 1000)
  console.warn(`[seg][B5] limite de IA atingido (${key})`)
  return NextResponse.json(
    { error: `Limite de ${AI_REQUESTS_PER_HOUR} gerações por IA por hora atingido. Tente novamente em ${Math.ceil(retryAfter / 60)} min.` },
    { status: 429, headers: { 'Retry-After': String(retryAfter) } }
  )
}
