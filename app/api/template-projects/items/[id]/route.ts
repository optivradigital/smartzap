import { NextResponse } from 'next/server'
import { templateProjectDb } from '@/lib/supabase-db'
import { supabase } from '@/lib/supabase'
import { getRequestOrgId, isRecordInOrg } from '@/lib/org-context'
import { requireManager } from '@/lib/role-guard'
import type { TemplateProjectItem } from '@/types'

// Campos que o PATCH pode mudar (project_id, id e datas ficam de fora)
const EDITABLE_FIELDS = ['name', 'content', 'header', 'footer', 'buttons', 'category', 'language', 'meta_id', 'meta_status'] as const

/** 401 sem usuário; 404 quando o item não existe ou o projeto dele é de outra empresa. */
async function guardItem(id: string): Promise<NextResponse | null> {
    const orgId = await getRequestOrgId()
    if (!orgId) return NextResponse.json({ error: 'Não autenticado' }, { status: 401 })
    const { data } = await supabase.from('template_project_items').select('project_id').eq('id', id).maybeSingle()
    if (!data || !(await isRecordInOrg('template_projects', data.project_id, orgId))) {
        return NextResponse.json({ error: 'Não encontrado' }, { status: 404 })
    }
    return null
}

export const dynamic = 'force-dynamic'

export async function PATCH(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const { error: authError } = await requireManager()
        if (authError) return authError
        const { id } = await params
        const denied = await guardItem(id)
        if (denied) return denied
        const body = (await request.json()) as Record<string, unknown>
        const updates = Object.fromEntries(
            EDITABLE_FIELDS.filter(k => k in body).map(k => [k, body[k]])
        ) as Partial<TemplateProjectItem>
        const item = await templateProjectDb.updateItem(id, updates)
        return NextResponse.json(item)
    } catch (error) {
        console.error('Failed to update template project item:', error)
        return NextResponse.json(
            { error: 'Failed to update template project item' },
            { status: 500 }
        )
    }
}

export async function DELETE(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const { error: authError } = await requireManager()
        if (authError) return authError
        const { id } = await params
        const denied = await guardItem(id)
        if (denied) return denied
        await templateProjectDb.deleteItem(id)
        return NextResponse.json({ success: true })
    } catch (error) {
        console.error('Failed to delete template project item:', error)
        return NextResponse.json(
            { error: 'Failed to delete template project item' },
            { status: 500 }
        )
    }
}
