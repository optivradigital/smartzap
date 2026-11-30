# C1 — Fechar o Supabase para a chave anon: ordem segura

Achado C1 da revisão de 30/11/2026: a `0001` deu `GRANT ALL` a `anon`/`authenticated` em todas
as tabelas, e o RLS só existia em 4. Quem copiasse a chave anon do JavaScript do site lia e
gravava campanhas, contatos, conversas e configurações de **todas** as empresas.

Arquivos:

| Arquivo | O que é |
|---|---|
| `supabase/checks/0014_verificar_acesso_anon.sql` | Só leitura. Rodar antes e depois. |
| `supabase/migrations/0014_fecha_anon_authenticated.sql` | A correção (idempotente). |
| `supabase/rollback/0014_fecha_anon_authenticated_rollback.sql` | Volta atrás (reabre o C1). |

## Quem usa a chave anon (levantamento no código, branch `fix/seg-rls-realtime`)

- **Navegador (antes desta branch):** só o Supabase Realtime: `RealtimeProvider` (canal de
  "heartbeat"), `useRealtimeQuery` (campanhas, dashboard, projetos de template),
  `useCampaignRealtime` (detalhe da campanha), `useRealtimeNotifications` (toasts de
  campanhas e contatos **de todas as empresas**, sem filtro) e `useExecutionRealtime` (sem uso).
  `utils/supabase/client.ts` era importado só por `templates/[id]/page.tsx`, sem uso.
  **Nesta branch tudo isso foi removido** e trocado por polling nas rotas `/api` (que filtram
  por empresa): campanhas 15 s, dashboard 30 s, projetos de template 15 s / 10 s, detalhe da
  campanha 5 s (até 1.000 contatos), 15 s (até 10.000) ou 60 s, só enquanto
  enviando/agendada ou até 5 min depois de concluída. Os toasts globais deixaram de existir.
- **Servidor:** tudo com a `SUPABASE_SERVICE_ROLE_KEY` (`lib/supabase.ts`, `lib/supabase-db.ts`,
  rotas, `scripts/scheduler.cjs`). A chave anon aparece no servidor só como checagem
  (`isSupabaseConfigured`, `/api/system`), sem consulta. `getSupabaseAdmin()` não cai para a anon.
- **Storage:** upload em `campaign-media` e `logos` só pela service_role
  (`api/campaign/media`, `api/settings/branding/logo`). Os arquivos são lidos pela URL pública
  do bucket (não depende de `anon` nas tabelas de `public`). A 0014 não mexe no Storage.
- **`services/`:** só chamam `/api` com `fetch`; não falam com o Supabase.
- **Build:** `NEXT_PUBLIC_SUPABASE_ANON_KEY` continua nos workflows e no `Dockerfile`. Pode
  ficar: depois da 0014 a chave não abre nada. Retirar é limpeza à parte.

**Não verificado (fora do repositório):** outros sistemas usando o mesmo projeto Supabase com a
chave anon ou `authenticated` (cenários do Make/n8n com módulo Supabase, outro app da Optivra,
Edge Functions, integrações do painel, GraphQL). Se existir, para de funcionar com a 0014 — é
o principal motivo do rollback.

## Ordem

1. **Antes de tudo:** rodar `supabase/checks/0014_verificar_acesso_anon.sql` no SQL Editor,
   uma consulta por vez, e guardar o resultado. Olhar com atenção:
   - consulta 1: quantas tabelas `anon` lê e grava hoje (confirma o C1 no banco real);
   - consulta 6: se houver function `SECURITY DEFINER` (ex.: `exec_sql`) com
     `anon_executa = true`, era acesso total — anotar e avisar;
   - consulta 3 e 11: policies para `anon`/`authenticated` além das `anon_select` (indicam
     outro consumidor);
   - consultas 10 e 11: buckets e policies do Storage. Policy de INSERT/UPDATE/DELETE para
     anon em `storage.objects` é outro furo (a 0014 não corrige; tratar à parte).
2. **Publicar o código primeiro:** merge desta branch em `develop`, testar no
   smartzap-teste, depois `develop` → `main`. O código novo funciona com o banco ainda
   aberto (não usa mais a anon), então esta etapa não quebra nada.
3. **Conferir no ar (teste e produção):** abrir dashboard, campanhas, uma campanha em envio e
   projetos de template; os números se atualizam sozinhos. Na aba Rede do navegador **não**
   pode aparecer `wss://…supabase.co/realtime`.
4. **Abas antigas:** quem ficou com o app aberto desde antes do deploy segue com o JavaScript
   velho, que tenta o Realtime. Depois da 0014 esse Realtime só falha (sem dados): o
   dashboard segue com o polling de 30 s que já existia, mas a lista de campanhas, os
   projetos de template e o detalhe da campanha em envio param de se atualizar sozinhos
   (botão "Atualizar" e F5 funcionam) até a pessoa recarregar a página.
   Não perde dado. Se quiser evitar, esperar algumas horas entre o deploy e a 0014.
5. **Aplicar a 0014** no SQL Editor (Supabase, único banco: vale para teste e produção na
   hora). Roda numa transação: se der erro (ex.: `must be owner of table …`), nada é
   aplicado — copiar a mensagem e parar. O aviso
   `default privileges de supabase_admin não alterados` é esperado em projeto novo.
6. **Depois:** rodar de novo o SQL de verificação. Esperado: consulta 1 com `tabelas_sem_rls`,
   `anon_select`, `anon_grava`, `authenticated_algum` = 0 e `service_role_ok` = true;
   consulta 6 com `anon_executa = false` em todas; sem `anon_select` na 3. Se alguma tabela
   continuar aberta, ela tem dono ou grantor diferente do `postgres` (o REVOKE só emite
   aviso): avisar.
7. **Conferir o app de novo:** login, dashboard, criar e disparar uma campanha pequena de
   teste, importar contato, abrir conversa. Logs do container sem `permission denied`.
   Ver também o Security Advisor do Supabase (deve parar de acusar RLS desligado).

## Como voltar

- **Código:** reverter o merge (o app velho volta a usar o Realtime; com a 0014 aplicada o
  Realtime só falha e o polling de reserva segura as telas).
- **Banco:** `supabase/rollback/0014_fecha_anon_authenticated_rollback.sql` no SQL Editor.
  Devolve os `GRANT`s da 0001, as policies `anon_select` da 0011 e desliga o RLS só onde ele
  estava desligado antes (foto gravada pela 0014 em `public.seg_c1_estado_anterior`).
  **Isso reabre o C1** — usar só se um consumidor de fora parar e não der para ajustar já.
  Depois, reaplicar a 0014 (idempotente).

## Cuidado daqui para frente

- Tabela nova em `public` já nasce fechada (default privileges), mas sem policy só a
  service_role enxerga — é o esperado: o app acessa tudo pelo servidor.
- Function nova em `public`: rodar `REVOKE ALL ON FUNCTION public.<nome>(…) FROM PUBLIC, anon, authenticated;`
  (o Postgres dá EXECUTE a todos por padrão e a 0014 não mexe nesse padrão global).
- Nunca usar a chave anon no navegador de novo sem policy amarrada ao usuário (JWT do Clerk).

## Validação feita

SQL testado em Postgres local (PGlite, sem Supabase) com as migrations 0001–0013, papéis
`anon`/`authenticated`/`service_role` e uma `exec_sql` SECURITY DEFINER simulada: antes 21
tabelas abertas; depois 0, `anon` recebe `permission denied` em tabela e em `/rpc`, a
service_role lê e grava (inclusive com `DEFAULT uuid_generate_v4()`), tabela criada depois
nasce fechada; rollback reabre e a 0014 reaplica. Não testado no Supabase real (donos dos
objetos, `supabase_admin`, Storage).
