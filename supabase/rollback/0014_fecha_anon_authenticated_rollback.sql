-- Rollback da 0014 — REABRE o banco para a chave anon (volta ao estado da 0001 + 0011).
-- Só usar em emergência (algum consumidor fora do app parou e não dá para corrigir já).
-- Enquanto isto estiver aplicado, o achado C1 volta a valer: qualquer pessoa com a chave
-- anon lê e grava tudo. O app novo NÃO precisa deste rollback para funcionar.
-- Idempotente. Aplicar à mão no SQL Editor (usuário postgres).

BEGIN;

-- 1. Privilégios como a 0001 deixou.
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT ALL ON ALL TABLES    IN SCHEMA public TO anon, authenticated;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO PUBLIC, anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated;
DO $$
BEGIN
  EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated';
  EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated';
  EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated';
EXCEPTION
  WHEN insufficient_privilege OR undefined_object THEN
    RAISE NOTICE 'default privileges de supabase_admin não alterados (%)', SQLERRM;
END $$;

-- 2. RLS desligado onde estava desligado antes da 0014 (foto gravada pela 0014).
DO $$
DECLARE r record;
BEGIN
  IF to_regclass('public.seg_c1_estado_anterior') IS NULL THEN
    -- Com RLS ligado e sem policy, anon continua sem ver linhas mesmo com o GRANT acima.
    RAISE NOTICE 'Sem a foto public.seg_c1_estado_anterior: RLS continua ligado. Desligar à mão só nas tabelas que o consumidor precisa.';
    RETURN;
  END IF;
  FOR r IN
    SELECT e.relname
    FROM public.seg_c1_estado_anterior e
    JOIN pg_class c ON c.relname = e.relname
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    WHERE e.relkind IN ('r', 'p') AND NOT e.rls_ligado
  LOOP
    EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', r.relname);
  END LOOP;
END $$;

-- 3. Policies da 0011.
DROP POLICY IF EXISTS "anon_select" ON public.template_projects;
CREATE POLICY "anon_select" ON public.template_projects FOR SELECT TO anon USING (true);
DROP POLICY IF EXISTS "anon_select" ON public.template_project_items;
CREATE POLICY "anon_select" ON public.template_project_items FOR SELECT TO anon USING (true);

-- A foto public.seg_c1_estado_anterior fica guardada (para reaplicar a 0014 depois).

COMMIT;
