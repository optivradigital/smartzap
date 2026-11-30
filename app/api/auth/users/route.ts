/**
 * User Management API
 * GET:    list users (super_admin: all; manager: own org only)
 * POST:   invite user (manager: own org / user role only; super_admin: any org & role)
 * DELETE: delete user (manager: own org users only; super_admin: any)
 * PATCH:  update password (manager: own org; super_admin: any)
 */

import { NextRequest, NextResponse } from 'next/server'
import { deleteUser, updateUserPassword } from '@/lib/multi-user-auth'
import { requireManager } from '@/lib/role-guard'
import { supabase } from '@/lib/supabase'
import { clerkClient } from '@clerk/nextjs/server'

export async function GET() {
  const { user, error } = await requireManager()
  if (error) return error

  if (user!.isSuperAdmin) {
    // super_admin: all users with org info
    const { data, error: dbError } = await supabase
      .from('smartzap_users')
      .select('id, email, name, role, organization_id, is_super_admin, created_at, last_login')
      .order('created_at', { ascending: true })
    if (dbError) return NextResponse.json({ error: 'Erro ao buscar usuários' }, { status: 500 })
    return NextResponse.json(data || [])
  }

  // Manager: only users in own org
  const { data, error: dbError } = await supabase
    .from('smartzap_users')
    .select('id, email, name, role, organization_id, created_at, last_login')
    .eq('organization_id', user!.organizationId!)
    .order('created_at', { ascending: true })

  if (dbError) return NextResponse.json({ error: 'Erro ao buscar usuários' }, { status: 500 })
  return NextResponse.json(data || [])
}

export async function POST(request: NextRequest) {
  const { user, error } = await requireManager()
  if (error) return error

  const body = await request.json()
  const { email, name, role, organizationId } = body

  if (!email || typeof email !== 'string') {
    return NextResponse.json({ error: 'email é obrigatório' }, { status: 400 })
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ error: 'E-mail inválido' }, { status: 400 })
  }

  // Determine target org
  const targetOrgId: string = user!.isSuperAdmin
    ? (organizationId || user!.organizationId || 'default')
    : user!.organizationId!

  // Role restriction: manager can only create 'user' role; super_admin can create any
  const targetRole: string = role || 'user'
  const allowedRoles = user!.isSuperAdmin
    ? ['super_admin', 'manager', 'user']
    : ['manager', 'user']

  if (!allowedRoles.includes(targetRole)) {
    return NextResponse.json(
      { error: `Sem permissão para criar usuário com role '${targetRole}'` },
      { status: 403 }
    )
  }

  // Check email uniqueness
  const { data: existing } = await supabase
    .from('smartzap_users')
    .select('id')
    .eq('email', email.toLowerCase())
    .single()

  if (existing) return NextResponse.json({ error: 'E-mail já cadastrado' }, { status: 400 })

  const now = new Date().toISOString()

  const { data: newUser, error: insertError } = await supabase
    .from('smartzap_users')
    .insert({
      email: email.toLowerCase().trim(),
      password_hash: '',
      name: (name || '').trim(),
      role: targetRole,
      organization_id: targetOrgId,
      is_super_admin: targetRole === 'super_admin',
      created_at: now,
    })
    .select('id, email, name, role, organization_id, created_at')
    .single()

  if (insertError || !newUser) {
    console.error('Create user error:', insertError)
    return NextResponse.json({ error: 'Erro ao criar usuário' }, { status: 500 })
  }

  // Convite do Clerk em vez de criar a conta com senha: só o dono do e-mail ativa o acesso. O Clerk
  // é compartilhado com o ExeQ, e uma conta criada aqui com senha conhecida valeria lá também.
  // A linha fica sem clerk_user_id; o webhook user.created (ou o 1º login) faz a ligação.
  const inviteEmail = email.toLowerCase().trim()
  const client = await clerkClient()
  try {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3002'
    await client.invitations.createInvitation({
      emailAddress: inviteEmail,
      redirectUrl: `${appUrl}/signup`,
      notify: true,
    })
  } catch (clerkError: unknown) {
    console.error('[users/POST] Erro ao convidar usuário no Clerk:', clerkError)
    // O Clerk recusa convite para e-mail que já tem conta na instância (ex.: usuário do ExeQ).
    // A linha fica: no 1º login, getCurrentUser liga pelo e-mail principal verificado.
    const existing = await client.users
      .getUserList({ emailAddress: [inviteEmail], limit: 1 })
      .catch(() => null)
    if (existing && existing.data.length > 0) {
      return NextResponse.json(
        {
          ...newUser,
          invited: false,
          message: 'Este e-mail já tem conta. O acesso é liberado no primeiro login com ele (e-mail verificado).',
        },
        { status: 201 }
      )
    }
    // Reverter insert no Supabase para manter consistência
    await supabase.from('smartzap_users').delete().eq('id', newUser.id)
    // Extrair mensagem do erro do Clerk
    const msg =
      (clerkError as { errors?: { message?: string }[] })?.errors?.[0]?.message ||
      'Erro ao criar usuário no sistema de autenticação'
    return NextResponse.json({ error: msg }, { status: 422 })
  }

  return NextResponse.json({ ...newUser, invited: true }, { status: 201 })
}

export async function DELETE(request: NextRequest) {
  const { user, error } = await requireManager()
  if (error) return error

  const { searchParams } = new URL(request.url)
  const id = searchParams.get('id')
  if (!id) return NextResponse.json({ error: 'id é obrigatório' }, { status: 400 })

  if (user!.id === id) {
    return NextResponse.json({ error: 'Não é possível remover seu próprio usuário' }, { status: 400 })
  }

  // Manager: only can delete users in own org with role 'user'
  if (!user!.isSuperAdmin) {
    const { data: target } = await supabase
      .from('smartzap_users')
      .select('organization_id, role')
      .eq('id', id)
      .single()

    if (!target) return NextResponse.json({ error: 'Usuário não encontrado' }, { status: 404 })
    if (target.organization_id !== user!.organizationId) {
      return NextResponse.json({ error: 'Sem permissão para remover este usuário' }, { status: 403 })
    }
    if (target.role === 'manager' || target.role === 'super_admin') {
      return NextResponse.json({ error: 'Apenas o super admin pode remover managers ou admins' }, { status: 403 })
    }
  }

  const ok = await deleteUser(id)
  if (!ok) return NextResponse.json({ error: 'Erro ao remover usuário' }, { status: 500 })
  return NextResponse.json({ success: true })
}

export async function PATCH(request: NextRequest) {
  const { user, error } = await requireManager()
  if (error) return error

  const body = await request.json()
  const { id, password } = body
  if (!id || !password) return NextResponse.json({ error: 'id e password são obrigatórios' }, { status: 400 })

  if (!user!.isSuperAdmin) {
    const { data: target } = await supabase
      .from('smartzap_users')
      .select('organization_id')
      .eq('id', id)
      .single()

    if (!target || target.organization_id !== user!.organizationId) {
      return NextResponse.json({ error: 'Sem permissão para atualizar este usuário' }, { status: 403 })
    }
  }

  const ok = await updateUserPassword(id, password)
  if (!ok) return NextResponse.json({ error: 'Erro ao atualizar senha' }, { status: 500 })
  return NextResponse.json({ success: true })
}
