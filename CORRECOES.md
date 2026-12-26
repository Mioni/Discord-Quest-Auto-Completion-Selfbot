# Correções aplicadas (26/12/2026)

Este diretório é a cópia do repositório `Mioni/Discord-Quest-Auto-Completion-Selfbot`
(que é um fork do `aiko-chan-ai/Discord-Quest-Auto-Completion-Selfbot`, arquivado em 07/11/2026)
com correções para as mudanças que a Discord fez na API de Quests depois de junho/2026.

## O que estava quebrado

1. **ID do aplicativo mudou de lugar (julho/2026)**
   A Discord tirou o ID do jogo de `config.application.id` e passou para cada tarefa:
   `config.task_config_v2.tasks.<TIPO>.applications[0].id`.
   O script enviava `application_id` vazio/antigo no heartbeat, então a Discord aceitava a
   requisição mas **não creditava progresso nenhum** (a quest ficava parada em 0%).
   Corrigido em `resolveTask()` (`src/questManager.ts`), com fallback para o campo antigo.

2. **Tipo de tarefa `PLAY_ON_DESKTOP_V2` não era reconhecido**
   O script pegava `taskConfig.tasks[undefined].target` e quebrava. Agora há uma
   seleção de tarefa por prioridade (atividade/achievement → vídeo → desktop), ignorando
   tarefas só de console (`PLAY_ON_XBOX`, `PLAY_ON_PLAYSTATION`), e ele informa
   claramente quando pula uma quest incompatível.

3. **`PLAY_ACTIVITY` sem `application_id` e com stream key inválido**
   O heartbeat agora envia `application_id` e `stream_key` no formato
   `call:<channelId>:<ownerId>` usando o ID real do usuário logado.

4. **`ACHIEVEMENT_IN_ACTIVITY` (Discord Says)**
   - Usa o ID do aplicativo da tarefa (com fallback para o antigo).
   - O corpo de `/quest/progress` agora inclui `quest_id` (desde o final de 2026 a
     Discord Says rejeita com `quest_id missing in request body` sem ele).
   - Só revoga o token OAuth que o próprio script criou; autorizações que já existiam
     na conta são preservadas.
   - Confere no `/quests/@me` se a quest realmente ficou `completed_at`.

5. **Envio de campos que o cliente atual não envia**
   `/enroll` e `/claim-reward` agora mandam apenas `location`, `metadata_sealed` e
   `traffic_metadata_sealed` (como o cliente oficial e o Orion/Questify).

6. **Identidade do cliente atualizada**
   User-Agent e `x-super-properties` atualizados para o Discord estável atual
   (1.0.9275, Electron 44.13.2, build 700817, capabilities 1767421). O build number
   continua sendo buscado dinamicamente em `discord.com/app`.
   Testado no GitHub Actions em 26/12/2026: com a identidade antiga (1.0.9236)
   o gateway recusa o login com `Authentication failed`; a identidade nova é
   necessária para o gateway aceitar o identify.

7. **Logs e travamentos**
   - `quest_access_suspended_until` e `quest_enrollment_blocked_until` agora são
     verificados com mensagem clara (se a conta foi sinalizada/suspensa pela Discord,
     nenhuma correção de código contorna isso).
   - Erros de rede/HTTP dentro do handler `Ready` não deixam mais o processo pendurado
     para sempre: o erro é exibido (com `rawError`) e o cliente desconecta.
   - No final é feito um resumo do que foi concluído e do progresso do que ficou pendente.
   - `traffic_metadata_raw` removido das requisições; `accept-language`/headers alinhados.

## Arquivos alterados

- `bot.ts`
- `src/client.ts`
- `src/constants.ts`
- `src/interface.ts`
- `src/quest.ts`
- `src/questManager.ts`
- `src/utils.ts`

## Como rodar

Requer **Node.js 24+**.

```bash
npm install
npm run start
```

Coloque seu token em `.env` (`TOKEN=...`). O `node_modules` já foi instalado aqui com
Node 24.24.0, então em uma máquina com Node 24 basta `npm run start`.

## Status do TOKEN (26/12/2026)

Nos testes feitos pelo GitHub Actions (runs #108 a #112):

- Run #109, com a identidade nova: o gateway aceitou o login (`Logged in!`), mas
  `GET /quests/@me` respondeu `401: Unauthorized` e o job falhou.
- Run #112, sonda direta em `/users/@me` (sem expor o token): **todas** as variações
  retornaram `401`, inclusive token puro, com `Bot `, com/sem `x-super-properties`
  e com build 698700/700817.
- Runs #110/#111: o gateway também passou a responder `Authentication failed`.

Conclusão: o `TOKEN` salvo no secret do repositório está inválido/revogado (ou não é
um token de usuário utilizável). É preciso atualizar o secret `TOKEN` em
Settings → Secrets and variables → Actions com um token novo de usuário.

## Aviso importante

- A Discord **está aplicando punições** (suspensão/bloqueio de quests e até da conta)
  contra automação de quests desde abril/2026. O próprio README original avisa isso e o
  repositório original foi arquivado recomendando o plugin Questify do Equicord.
- O script só completa quests; **resgatar a recompensa continua manual** (há captcha).
- `STREAM_ON_DESKTOP` e `ACHIEVEMENT_IN_GAME` não são completáveis por este método.
