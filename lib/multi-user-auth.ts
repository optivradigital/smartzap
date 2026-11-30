/**
 * Usuários do SmartZap: tipo e operações de senha em smartzap_users.
 * O login e a sessão são do Clerk (lib/clerk-auth.ts).
 */

import { supabase } from './supabase'
import { pbkdf2Sync, randomBytes } from 'crypto'

// ============================================================================
// CONSTANTS
// ============================================================================

const PBKDF2_ITERATIONS = 100_000
const PBKDF2_KEYLEN = 64
const PBKDF2_DIGEST = 'sha512'

// ============================================================================
// TYPES
// ============================================================================

export interface SmartZapUser {
  id: string
  email: string
  name: string
  role: 'admin' | 'user'
  createdAt: string
  organizationId?: string
  isSuperAdmin?: boolean
}

// ============================================================================
// PASSWORD HASHING
// ============================================================================

/**
 * Hash a password using PBKDF2. Returns salt:hash as hex string.
 */
export function hashPassword(password: string): string {
  const salt = randomBytes(32).toString('hex')
  const hash = pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, PBKDF2_DIGEST).toString('hex')
  return salt + ':' + hash
}

// ============================================================================
// USER MANAGEMENT
// ============================================================================

/**
 * Delete a user
 */
export async function deleteUser(userId: string): Promise<boolean> {
  const { error } = await supabase
    .from('smartzap_users')
    .delete()
    .eq('id', userId)

  return !error
}

/**
 * Update user password
 */
export async function updateUserPassword(userId: string, newPassword: string): Promise<boolean> {
  if (!newPassword || newPassword.length < 6) return false

  const passwordHash = hashPassword(newPassword)
  const { error } = await supabase
    .from('smartzap_users')
    .update({ password_hash: passwordHash })
    .eq('id', userId)

  return !error
}
