import { NextResponse } from 'next/server'
import { contactDb } from '@/lib/supabase-db'
import { getRequestOrgId } from '@/lib/org-context'

/**
 * GET /api/contacts/stats
 * Get contact statistics
 */
export async function GET() {
  const orgId = await getRequestOrgId()
  if (!orgId) return NextResponse.json({ error: 'Não autenticado' }, { status: 401 })
  try {
    const stats = await contactDb.getStats(orgId)
    return NextResponse.json(stats, {
      headers: {
        'Cache-Control': 'private, max-age=30'
      }
    })
  } catch (error) {
    console.error('Failed to fetch contact stats:', error)
    return NextResponse.json(
      { error: 'Falha ao buscar estatísticas', details: (error as Error).message },
      { status: 500 }
    )
  }
}
