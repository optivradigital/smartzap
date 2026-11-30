-- 0014 — Fecha o banco para as chaves anon/authenticated (achado C1, revisão de 30/11/2026)
--
-- Por quê: a 0001 deu GRANT ALL a anon/authenticated em todas as tabelas e o RLS só
-- existia em 4 tabelas. Com a chave anon (pública, vai no bundle JS) qualquer pessoa lia
-- e gravava dados de todas as empresas pela REST/Realtime do Supabase.
--
-- O app não precisa de anon/authenticated: o servidor usa a service_role (que ignora RLS)
-- e, desde a branch fix/seg-rls-realtime, o navegador não fala mais com o Supabase.
-- PUBLICAR O CÓDIGO NOVO ANTES DE RODAR ISTO (ver docs/seguranca-c1-rls.md).
--
-- Idempotente: pode rodar mais de uma vez. Aplicar à mão no SQL Editor (usuário postgres).
-- Rollback: supabase/rollback/0014_fecha_anon_authenticated_rollback.sql

BEGIN;

-- 0. Foto do estado anterior (só na 1ª execução), usada pelo rollback.
CREATE TABLE IF NOT EXISTS public.seg_c1_estado_anterior (
  relname     text PRIMARY KEY,
  relkind     "char" NOT NULL,
  rls_ligado  boolean NOT NULL,
  acl         text,
  gravado_em  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.seg_c1_estado_anterior (relname, relkind, rls_ligado, acl)
SELECT c.relname, c.relkind, c.relrowsecurity, c.relacl::text
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
  AND c.relname <> 'seg_c1_estado_anterior'
  AND NOT EXISTS (SELECT 1 FROM public.seg_c1_estado_anterior);

-- 1. RLS ligado em todas as tabelas de public, sem policy nova (= ninguém além da
--    service_role e do dono enxerga nada).
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.relname);
  END LOOP;
END $$;

-- 2. Policies abertas da 0011 (SELECT para anon com USING (true)).
DROP POLICY IF EXISTS "anon_select" ON public.template_projects;
DROP POLICY IF EXISTS "anon_select" ON public.template_project_items;

-- 3. Tira os privilégios existentes (tabelas, views, sequences, functions).
REVOKE ALL ON ALL TABLES    IN SCHEMA public FROM anon, authenticated, PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated, PUBLIC;
-- PUBLIC tem EXECUTE em toda function por padrão; sem isto anon continua chamando
-- get_dashboard_stats() (SECURITY DEFINER) e qualquer outra function de public via /rpc.
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated, PUBLIC;

-- 4. Garante a service_role (o app inteiro roda com ela) e o postgres.
GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL ON ALL TABLES    IN SCHEMA public TO service_role, postgres;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role, postgres;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO service_role, postgres;

-- 5. Objetos criados no futuro em public não voltam a nascer abertos.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES    TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO service_role;
-- Não mexo no default global "EXECUTE para PUBLIC" das functions (valeria para todos os
-- schemas). Function nova em public: rodar REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon, authenticated.

-- O mesmo para objetos criados pelo supabase_admin (painel/extensões). Em projetos novos o
-- postgres não é membro de supabase_admin: aí só avisa e segue.
DO $$
BEGIN
  EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated';
  EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated';
  EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated';
EXCEPTION
  WHEN insufficient_privilege OR undefined_object THEN
    RAISE NOTICE 'default privileges de supabase_admin não alterados (%). Conferir na verificação.', SQLERRM;
END $$;

-- A foto do estado anterior também fica fechada (o loop do passo 1 e o REVOKE já cobrem).

COMMIT;
