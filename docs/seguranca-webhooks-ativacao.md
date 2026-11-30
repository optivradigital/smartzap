# Segurança dos webhooks e do provider: o que vale no merge e como ativar o resto

Correções dos achados **C2, A1, A2, A3 e B1** da revisão de 30/11/2026
(`revisao-seguranca-api-2026-11-30.md`, na pasta-mãe do SmartZap).

Regra de projeto: **publicar sem configuração nova não derruba recebimento nem envio.** Onde a
proteção depende de um segredo que ainda não existe, ela fica **inativa** e o app loga uma linha
com `[seg]` dizendo isso. Para ver o estado no servidor:

```bash
docker logs smartzap 2>&1 | grep '\[seg\]'          # produção
docker logs smartzap-teste 2>&1 | grep '\[seg\]'    # teste
```

## 1. O que fica fechado só com o merge (sem configurar nada)

| Achado | O que muda |
|---|---|
| **C2** | A `EVOLUTION_API_KEY` (global) só vai para a Evolution compartilhada (`EVOLUTION_API_URL`, ou `EVOLUTION_PUBLIC_URL`, que vira a interna). Salvar URL própria sem chave própria → 400. Config antiga com URL de fora e sem chave passa a usar `EVOLUTION_API_URL` e loga `[seg][C2] org …`. Orgs com URL própria **e** chave própria continuam como estão. |
| **B1** | `GET /api/webhook/info` exige sessão de manager. O *verify token* da Meta só aparece para o super admin; para os outros vem vazio (o override de webhook por número continua usando o token salvo). |
| **A3 (parte)** | `POST /api/gptmaker/simulate` com org nunca usa o token/agente global. Manager sem token GPT Maker próprio não consegue trocar o *Agent ID* da org (só o super admin troca). |
| Extra | Salvar a tela de WhatsApp não apaga mais `agentRouting`, `chatwootTeamId` e `chatwootAssigneeId` (antes eram perdidos a cada salvamento). |

## 2. O que só fecha depois de configurar

### A1 — Webhook da Evolution (`messages.upsert` / `messages.update`)

Segredo por instância, na URL do webhook (`/api/webhook?secret=…`). **Ativa sozinho**, sem
derrubar nada:

1. Com o código novo em produção, alguém (manager da org ou super admin com a org selecionada)
   abre **Configurações → WhatsApp** com a instância **conectada**. A rota `whatsapp/status` gera o
   segredo, grava na config da org (`evolutionWebhookSecret`) e reconfigura o webhook da instância
   com `?secret=`.
2. A próxima mensagem que chega com o segredo certo liga a proteção (`evolutionWebhookSecretActive`)
   e loga `[seg][A1] segredo do webhook Evolution ATIVADO para a instância X`.
3. Daí em diante, chamada sem o segredo para essa instância → **401**.

Enquanto não ativar, o log mostra `[seg][A1] webhook Evolution da instância X sem segredo ativo`.
Status (`messages.update`) de instância que não é de nenhuma org passa a ser ignorado.

**Conferir depois do deploy em produção**, para cada instância (forma, Aurora, Demi…): a linha
`ATIVADO` no log. Se ela não aparecer depois de abrir a tela e chegar mensagem, a Evolution
provavelmente recusou o `webhook/set` (o app manda o corpo no formato v1; a v2 exige
`{"webhook": {...}}`). Nesse caso, configure à mão, com a chave global, a partir do Xango:

```bash
# SECRET = campo evolutionWebhookSecret da config da org no Redis (whatsapp:provider:config:<orgId>)
curl -X POST "$EVOLUTION_API_URL/webhook/set/<instancia>" -H "apikey: $EVOLUTION_API_KEY" \
  -H 'Content-Type: application/json' -d '{"webhook":{"enabled":true,
  "url":"https://<domínio de produção>/api/webhook?secret=SECRET","byEvents":false,"base64":false,
  "events":["MESSAGES_UPDATE","MESSAGES_UPSERT","CONNECTION_UPDATE"]}}'
```

Antes, confira com `GET /webhook/find/<instancia>` os eventos que já estão ligados e mantenha-os.

Cuidados:
- **O fluxo do Make não muda**: ele envia direto na Evolution (`sendText/forma`), não passa pelo
  `/api/webhook`. As respostas dos clientes chegam pelo webhook da instância normalmente.
- Se a Evolution tiver **webhook global** (`WEBHOOK_GLOBAL_*` no `.env` dela) apontando para o app,
  essas chamadas não levam o segredo e, depois da ativação, recebem 401 (são duplicadas; só geram
  log `[seg][A1] … recusado`). Se for o único caminho das mensagens, a ativação nunca acontece.
- **Rollback da imagem de produção depois da ativação:** o código antigo reconfigura o webhook sem
  `?secret=` quando alguém abre a tela. Ao voltar para o código novo, abra de novo
  **Configurações → WhatsApp** de cada org Evolution (o webhook volta com o segredo) ou desligue a
  proteção (abaixo).
- O segredo vai na query string: aparece em log de acesso (nginx/Cloudflare). Se vazar, apague
  `evolutionWebhookSecret` e `evolutionWebhookSecretActive` da config e abra a tela de novo.

### A1 — Webhook da Meta

Precisa do **App Secret** de cada app da Meta que manda webhook para o app
(developers.facebook.com → app → Configurações → Básico → Chave secreta do app).

1. No `.env` de produção e de teste no Xango: `META_APP_SECRET=<secret>` (vários apps: separar por
   vírgula).
2. Recriar o container (`docker compose up -d`) para ler o `.env`.
3. Conferir: não pode aparecer `[seg][A1] webhook Meta recusado`. Se aparecer, falta o secret de
   algum app; tire a variável para voltar ao modo inativo e descubra qual.

Sem a variável: log `[seg][A1] META_APP_SECRET não definida` e o webhook segue aceitando tudo.

### A2 — Chatwoot Agent Bot

Token por org na URL do bot (`/api/chatwoot-bot?orgId=…&token=…`). Também **ativa sozinho**:

1. Manager da org (que já tem a integração Chatwoot) abre **Configurações → WhatsApp**. O app gera
   o token e a tela passa a mostrar a URL nova, com `&token=`.
2. No Chatwoot do cliente: Settings → Integrations → Agent Bots → editar o bot → colar a URL nova.
3. A primeira mensagem com o token certo liga a proteção (`[seg][A2] token do chatwoot-bot ATIVADO`);
   depois disso, chamada sem token → 401.

Enquanto o cliente não trocar a URL, o bot continua funcionando (log `[seg][A2] … sem token ativo`).

### A3 — Token GPT Maker global

Orgs sem token GPT Maker próprio usam `GPTMAKER_JWT_TOKEN` (workspace da Optivra) e, sem *Agent
ID* próprio, o `GPTMAKER_AGENT_ID`. Para fechar de vez:

1. Levantar quais orgs usam isso de propósito: no Redis, configs `whatsapp:provider:config:*` com
   `gptmakerJwtToken` vazio e que respondem pelo agente (ex.: Demi, Aurora).
2. No `.env` de produção e de teste: `GPTMAKER_GLOBAL_ORGS=<orgId1>,<orgId2>` (vazio = nenhuma org
   usa o token global). Recriar o container.
3. Org fora da lista e sem token próprio deixa de chamar o GPT Maker (log
   `GPT Maker credentials not configured`).

Sem a variável: log `[seg][A3] GPTMAKER_GLOBAL_ORGS não definida` e o comportamento antigo continua
no webhook e no chatwoot-bot.

## 3. Verificações pós-merge (C2)

- Procurar no log `[seg][C2] org …`: cada linha é uma config com `evolutionUrl` de fora e sem chave
  própria. Se aparecer alguma que não seja conhecida, **trocar a `AUTHENTICATION_API_KEY` da
  Evolution** (e a `EVOLUTION_API_KEY` do app, nos dois `.env`), porque ela pode ter vazado.
- A org que usa a Evolution compartilhada salva a URL pública ou a interna sem chave: continua
  funcionando. Se o ambiente de teste não tiver `EVOLUTION_PUBLIC_URL` no `.env`, salvar a URL
  pública sem chave lá dá 400; nesse caso, adicionar a variável igual à de produção.

## 4. Desligar uma proteção (volta ao modo inativo)

- Evolution / Chatwoot de uma org: na config `whatsapp:provider:config:<orgId>` do Redis, apagar
  `evolutionWebhookSecretActive` (ou `chatwootBotTokenActive`).
- Meta: remover `META_APP_SECRET` do `.env` e recriar o container.
- A3: remover `GPTMAKER_GLOBAL_ORGS` do `.env` e recriar o container.
