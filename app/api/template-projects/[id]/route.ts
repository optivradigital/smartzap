import { NextResponse } from 'next/server'
import { templateProjectDb } from '@/lib/supabase-db'
import { requireOrgRecord } from '@/lib/org-context'
import { requireManager } from '@/lib/role-guard'

export const dynamic = 'force-dynamic'

export async function GET(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const { id } = await params
        const guard = await requireOrgRecord('template_projects', id)
        if (guard.error) return guard.error
        const project = await templateProjectDb.getById(id)
        return NextResponse.json(project)
    } catch (error) {
        console.error('Failed to fetch template project details:', error)
        return NextResponse.json(
            { error: 'Failed to fetch template project details' },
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
        const guard = await requireOrgRecord('template_projects', id)
        if (guard.error) return guard.error
        await templateProjectDb.delete(id)
        return NextResponse.json({ success: true })
    } catch (error) {
        console.error('Failed to delete template project:', error)
        return NextResponse.json(
            { error: 'Failed to delete template project' },
            { status: 500 }
        )
    }
}
