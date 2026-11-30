/**
 * Autenticação dos webhooks públicos (/api/webhook e /api/chatwoot-bot).
 * Ver docs/seguranca-webhooks-ativacao.md para ativar cada proteção.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto'

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

export function newWebhookSecret(): string {
  return randomBytes(24).toString('hex')
}

const warned = new Set<string>()
/** Loga um aviso só uma vez por processo (evita encher o log a cada mensagem). */
export function warnOnce(key: string, msg: string): void {
  if (warned.has(key)) return
  warned.add(key)
  console.warn(msg)
}

/**
 * Assinatura X-Hub-Signature-256 da Meta. `secrets` = META_APP_SECRET (aceita vários,
 * separados por vírgula, um por app da Meta). Sem segredo configurado → null (inativa).
 */
export function verifyMetaSignature(
  rawBody: string,
  header: string | null,
  secrets = process.env.META_APP_SECRET
): boolean | null {
  const list = (secrets || '').split(',').map(s => s.trim()).filter(Boolean)
  if (!list.length) return null
  if (!header?.startsWith('sha256=')) return false
  const given = header.slice('sha256='.length)
  return list.some(s => safeEqual(createHmac('sha256', s).update(rawBody).digest('hex'), given))
}

/**
 * Teste e produção usam o mesmo Redis: a ativação é gravada por ambiente (host do app), para que
 * validar no teste não ligue a proteção na produção (nem o contrário).
 */
export function envId(): string {
  try { return new URL(process.env.NEXT_PUBLIC_APP_URL || '').host || 'local' } catch { return 'local' }
}

/**
 * Segredo compartilhado com ativação automática (por ambiente, ver envId):
 * - 'ok': segredo certo; 'activate': segredo certo e ainda não ativo (o chamador grava active=true);
 * - 'transitional': sem segredo certo, mas a proteção ainda não foi ativada (aceita e loga);
 * - 'reject': proteção ativa e segredo ausente/errado.
 * Só uma requisição com o segredo correto liga a proteção; ninguém consegue desligá-la de fora.
 */
export function checkSharedSecret(
  expected: string | undefined,
  given: string | null | undefined,
  activeIn: string[] | undefined
): 'ok' | 'activate' | 'transitional' | 'reject' {
  const active = !!activeIn?.includes(envId())
  if (expected && given && safeEqual(expected, given)) return active ? 'ok' : 'activate'
  return active ? 'reject' : 'transitional'
}
