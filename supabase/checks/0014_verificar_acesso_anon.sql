-- Verificação SÓ LEITURA do achado C1 — rodar no SQL Editor ANTES e DEPOIS da 0014.
-- Não altera nada (só SELECT). Cada bloco é uma consulta: rodar um por vez e guardar o
-- resultado (print ou "Export CSV") do antes para comparar com o depois.

-- 1. Resumo. Esperado DEPOIS: tudo 0 nas colunas anon_* / sem_rls e service_role_ok = true.
SELECT
  count(*) FILTER (WHERE c.relkind IN ('r','p') AND NOT c.relrowsecurity)                         AS tabelas_sem_rls,
  count(*) FILTER (WHERE has_table_privilege('anon', c.oid, 'SELECT'))                             AS anon_select,
  count(*) FILTER (WHERE has_table_privilege('anon', c.oid, 'INSERT,UPDATE,DELETE'))               AS anon_grava,
  count(*) FILTER (WHERE has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE')) AS authenticated_algum,
  bool_and(has_table_privilege('service_role', c.oid, 'SELECT,INSERT,UPDATE,DELETE'))
    FILTER (WHERE c.relkind IN ('r','p'))                                                           AS service_role_ok,
  (SELECT rolbypassrls FROM pg_roles WHERE rolname = 'service_role')                                 AS service_role_ignora_rls
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f');

-- 2. Tabela por tabela (r = tabela, v = view, m = view materializada).
SELECT c.relname AS tabela, c.relkind AS tipo, c.relrowsecurity AS rls,
       has_table_privilege('anon', c.oid, 'SELECT')                       AS anon_le,
       has_table_privilege('anon', c.oid, 'INSERT,UPDATE,DELETE')         AS anon_grava,
       has_table_privilege('authenticated', c.oid, 'SELECT')              AS auth_le,
       has_table_privilege('service_role', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS service_role,
       c.relacl::text AS acl
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')
ORDER BY anon_le DESC, c.relname;

-- 3. Policies em public. Esperado DEPOIS: nenhuma "anon_select". Outras policies para
--    anon/authenticated/public: anotar (alguém fora do app pode depender delas).
SELECT schemaname, tablename, policyname, roles, cmd, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;

-- 4. Views: rodam com o dono (ignoram RLS) se não forem security_invoker. Esperado DEPOIS:
--    anon_le = false em todas (a consulta 2 também mostra).
SELECT c.relname AS view, c.reloptions, has_table_privilege('anon', c.oid, 'SELECT') AS anon_le
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('v','m');

-- 5. Sequences. Esperado DEPOIS: anon_usa = false.
SELECT c.relname AS sequence,
       has_sequence_privilege('anon', c.oid, 'USAGE,SELECT,UPDATE') AS anon_usa,
       has_sequence_privilege('service_role', c.oid, 'USAGE')        AS service_role_usa
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'S';

-- 6. Functions de public (chamáveis por /rest/v1/rpc/<nome>). Esperado DEPOIS:
--    anon_executa = false em todas. ATENÇÃO ANTES: se existir exec_sql ou outra
--    SECURITY DEFINER com anon_executa = true, era acesso total ao banco.
SELECT p.proname AS function, pg_get_function_identity_arguments(p.oid) AS args,
       p.prosecdef AS security_definer,
       has_function_privilege('anon', p.oid, 'EXECUTE')          AS anon_executa,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_executa,
       has_function_privilege('service_role', p.oid, 'EXECUTE')  AS service_role_executa
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
ORDER BY anon_executa DESC, p.proname;

-- 7. Default privileges (o que objeto novo ganha ao nascer). Esperado DEPOIS: nenhuma
--    linha de public com anon= ou authenticated= no acl.
SELECT pg_get_userbyid(d.defaclrole) AS criado_por, n.nspname AS schema,
       d.defaclobjtype AS tipo, d.defaclacl::text AS acl
FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
ORDER BY criado_por, schema, tipo;

-- 8. Outros schemas que anon consegue usar (se o PostgREST expuser algum além de
--    public/graphql_public, conferir em Settings > API > Exposed schemas).
SELECT n.nspname AS schema, has_schema_privilege('anon', n.oid, 'USAGE') AS anon_usage
FROM pg_namespace n
WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
ORDER BY anon_usage DESC, schema;

-- 9. Realtime: tabelas publicadas. Depois da 0014 o navegador não assina mais nada e,
--    sem GRANT, anon não recebe eventos. A lista fica igual (a 0014 não mexe nela).
SELECT pubname, schemaname, tablename FROM pg_publication_tables
WHERE pubname = 'supabase_realtime' ORDER BY tablename;

-- 10. Storage: buckets. "public = true" = qualquer um baixa o arquivo pela URL (esperado
--     para campaign-media e logos: a Meta e o navegador precisam). O app grava só com a
--     service_role.
SELECT id, name, public, file_size_limit, allowed_mime_types, created_at
FROM storage.buckets ORDER BY name;

-- 11. Storage: policies. Esperado: nenhuma policy para anon/authenticated/public com
--     INSERT/UPDATE/DELETE/ALL (o app não precisa). Uma policy SELECT para anon permite
--     LISTAR os arquivos do bucket (não só baixar pela URL): anotar se existir.
SELECT tablename, policyname, roles, cmd, qual, with_check
FROM pg_policies WHERE schemaname = 'storage' ORDER BY tablename, policyname;

-- 12. Storage: privilégios diretos de anon nas tabelas do storage (padrão do Supabase é
--     ter GRANT + RLS; quem decide é a policy da consulta 11).
SELECT c.relname, c.relrowsecurity AS rls,
       has_table_privilege('anon', c.oid, 'SELECT') AS anon_le,
       has_table_privilege('anon', c.oid, 'INSERT,UPDATE,DELETE') AS anon_grava
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'storage' AND c.relkind = 'r' ORDER BY c.relname;

-- 13. Foto gravada pela 0014 (só existe depois de aplicar).
SELECT to_regclass('public.seg_c1_estado_anterior') IS NOT NULL AS foto_existe;
-- Se true: SELECT relname, relkind, rls_ligado, acl, gravado_em FROM public.seg_c1_estado_anterior ORDER BY relname;
