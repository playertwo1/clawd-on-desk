# Spec: aviso por ntfy no fim de turno

**Status:** especificação para implementação; este PR não muda o app.
**Repositório:** `playertwo1/clawd-on-desk` (fork de `rullerzhou-afk/clawd-on-desk`).
**Base do fork:** [`a920f2bc`](https://github.com/playertwo1/clawd-on-desk/commit/a920f2bc) (main do fork, release v1.7.2).
**Origem do pedido:** auditoria do Revisor de PR de 09/12/2026, achado 4 (ideia). Aprovado pelo Rafael com: "Sim, abrir PR com spec no clawd-on-desk para o aviso por ntfy".
**Licença do fork:** AGPL-3.0.

## 1. Contexto e fonte

A ideia vem do [cfngc4594/agent-notify](https://github.com/cfngc4594/agent-notify), seção "Features" do README: "ntfy push notifications (self-hosted or ntfy.sh)" e "Get notified when task completes". O README também mostra como subir um servidor ntfy próprio com Docker e informar a URL na configuração.

**Licença da fonte:** o README do agent-notify traz a seção "License: MIT", mas o repositório não tem arquivo `LICENSE`, e a API do GitHub não identifica licença. Por isso, **não copiar código, scripts nem assets do agent-notify**. Usar só a ideia de comportamento e a documentação pública do [ntfy](https://docs.ntfy.sh) para o formato de publicação (POST para `<servidor>/<tópico>`, cabeçalhos como `Title` e `Priority`, autenticação por `Authorization: Bearer <token>`).

## 2. Problema e valor

Hoje o Clawd avisa o fim de turno fora da tela por três caminhos: o companion do Telegram (`src/telegram-companion.js`), o Slack (`src/slack-notify-client.js`) e o preview móvel na LAN. O Telegram exige criar um bot e guardar o token dele. O preview móvel depende da rede local.

O ntfy é uma alternativa leve: um POST HTTP para um tópico, em `ntfy.sh` ou em servidor próprio, e o app do ntfy no celular recebe o push de qualquer lugar, sem bot nem token do Telegram.

## 3. Como está hoje no fork (âncoras de código)

- **Detecção de conclusão:** `isCompletion(entry)` e `dedupeKey(entry)` em `src/telegram-companion.js:103-117`. A conclusão exige sessão não `headless`, badge `done` ou `interrupted` e último evento em `COMPLETION_EVENTS` (`Stop`, `StopFailure`, `ApiError`, `event_msg:task_complete`, `src/telegram-companion.js:33-38`). O Slack usa a mesma regra (`src/slack-notify-client.js:29-30` e `:74-79`).
- **Redação de dados sensíveis:** `redactAssistantOutputText(value)` (`src/telegram-companion.js:146-160`) remove tokens do Telegram, `Bearer`, chaves `sk-`/`gh*`/`xox*`, chaves AWS, pares `password=`/`secret=` e sequências longas com cara de segredo. O cartão de tarefa concluída usa essa função antes de mostrar o texto (`src/completion-bubble.js:9` e `:20`).
- **Fanout de snapshots:** `broadcastSessionSnapshot` (`src/main.js:2630`) chama `telegramCompanion.onSnapshot`, `getSlackNotifyClient().onSnapshot` (`src/main.js:2658`) e `completionBubbleNotifier.onSnapshot` (`src/main.js:2659`). O ntfy entra nesse mesmo ponto.
- **Fila e repetição do Slack:** `src/slack-notify-client.js` tem fila limitada (`DEFAULT_MAX_QUEUE = 50`), timeout (`DEFAULT_TIMEOUT_MS = 10000`), repetição com espera crescente e classificação de erros HTTP (429, 401/403, 404). O primeiro snapshot só prepara a deduplicação, para não reenviar conclusões antigas.
- **Configuração do Slack:** `src/slack-notify-settings.js`, com `enabled: false` por padrão (`:11-12`), `notifyOnDone`, `notifyOnError` e `outputMode` (`off`/`full`). Os segredos ficam fora das preferências, em `userData/slack-notify.env` com modo `0600`. A interface fica na aba do Telegram/Slack (`src/settings-tab-telegram-approval.js:2569`), com botão de teste.
- **Armazenamento seguro:** `src/quota-credential-store.js` usa o `safeStorage` do Electron e recusa os backends `basic_text`/`plaintext` do Linux.
- **Pergunta de fim de turno (Codex/Antigravity):** `src/server-route-state.js:1332-1350` monta o cartão de pergunta com `ask: extractTurnEndQuestion(assistantLastOutput)`, sem redação. Esse é um achado de segurança separado da auditoria de 09/12 e **não** faz parte desta spec.

## 4. Comportamento esperado

### 4.1 Configuração

1. **Desligado por padrão**, inclusive para quem atualiza. Desligado, nada é enviado e nenhum arquivo de segredo é criado.
2. URL do servidor configurável, padrão `https://ntfy.sh`. Aceitar servidor próprio (`http`/`https`). Recusar caracteres de controle, como faz o Slack.
3. Tópico configurável e obrigatório quando ligado. Validar o formato aceito pelo ntfy (letras, números, `_` e `-`). Sugerir na interface que o tópico seja difícil de adivinhar, porque em `ntfy.sh` quem sabe o nome do tópico pode ler as mensagens.
4. Token **opcional** (para servidores com autenticação ou tópicos protegidos). Guardado com segurança: preferir o `safeStorage` do Electron, seguindo `src/quota-credential-store.js` (recusar backends inseguros). Se a implementação usar arquivo de segredos no padrão do Slack, o arquivo fica em `userData` com modo `0600`. O token nunca vai para `prefs`, logs, mensagens de erro ou a própria notificação. A interface mostra o token mascarado.
5. Opções por tipo de evento, como no Slack: avisar quando termina (`done`) e quando é interrompido (`interrupted`).
6. Modo de conteúdo: `off` (só título e metadados, como agente e pasta) ou `full` (acrescenta a última saída do assistente). Padrão `off`.
7. Botão "Enviar teste" que manda uma mensagem fixa, sem dados de sessão.

### 4.2 Envio

1. O envio acontece no fim de turno, usando o mesmo `isCompletion` e a mesma `dedupeKey` do Telegram/Slack, pelo fanout de `broadcastSessionSnapshot`. Cada conclusão gera no máximo um push.
2. O primeiro snapshot depois de iniciar só prepara a deduplicação. Ligar o recurso depois não reenvia conclusões antigas.
3. Sessões `headless` (subagentes internos) nunca geram push.
4. **Redação obrigatória:** todo texto vindo da sessão (última saída do assistente, pergunta de fim de turno, se incluída) passa por `redactAssistantOutputText` **antes** de ser enviado. Isso vale também para o título da notificação, se ele usar texto da sessão.
5. Formato: POST para `<servidor>/<tópico>`, corpo em texto simples, cabeçalho `Title` com agente e pasta, e `Authorization: Bearer <token>` só quando houver token.
6. O envio é assíncrono, nunca lança erro e nunca bloqueia o fanout de snapshots, como o Slack e o Telegram.

### 4.3 Limites de tamanho e de taxa

1. **Tamanho:** o corpo fica limitado a 600 caracteres (mesmo limite `TEXT_MAX` do cartão de conclusão, `src/completion-bubble.js:12`), cortando com reticências sem quebrar caracteres. O título fica limitado a 120 caracteres.
2. **Taxa:** no máximo 10 pushes por minuto no total, com fila limitada (por exemplo, 50 itens, como o Slack). Acima disso, os excedentes são agrupados em um único push de resumo ("mais N tarefas terminaram") ou descartados com registro no log, sem dados de sessão. A implementação escolhe uma das duas e documenta.
3. Em resposta 429 do servidor, respeitar a espera e não repetir em sequência. Em 401/403/404, não repetir e mostrar o erro na configuração.
4. Timeout por envio de até 10 s.

## 5. Arquivos prováveis a mudar

- Novo `src/ntfy-notify-client.js`: envio HTTP, fila, limites de taxa e tamanho, deduplicação.
- Novo `src/ntfy-notify-settings.js`: configuração, normalização e validação de URL e tópico; guarda do token.
- Novo `src/ntfy-message-format.js` (ou reaproveitar a formatação do Slack): montar título e corpo já redigidos.
- `src/main.js`: ligar o cliente ao fanout de `broadcastSessionSnapshot`.
- `src/prefs.js`: preferência `ntfyNotify` com `enabled: false`.
- `src/settings-tab-telegram-approval.js` ou `src/settings-tab-notifications.js`: interface de configuração e botão de teste.
- `src/preload-settings.js` e `src/settings-ipc.js`: IPC da configuração, sem devolver o token em claro.
- `src/i18n.js`: textos nos idiomas suportados.
- `docs/guides/`: guia curto de configuração, se o padrão do repositório pedir (como `docs/guides/slack-notifications.md`).

## 6. Critérios de aceite

1. Com o ntfy desligado (padrão), nenhuma requisição sai para o ntfy e nenhum arquivo de segredo é criado.
2. Ligado e configurado, cada fim de turno de uma sessão visível gera exatamente um push, sem duplicar quando o snapshot é reenviado.
3. Sessões `headless` não geram push.
4. Um texto com token, senha ou chave na última saída chega ao ntfy já redigido por `redactAssistantOutputText`.
5. O corpo nunca passa de 600 caracteres e o título nunca passa de 120.
6. Mais de 10 conclusões em um minuto não geram mais de 10 pushes (mais um resumo, se essa for a escolha).
7. O token não aparece em `prefs`, logs, erros, na notificação nem nas respostas de IPC.
8. Falha de rede, timeout, 401, 404 ou 429 não derruba o app nem trava o fanout.
9. O Telegram, o Slack e o cartão de conclusão continuam funcionando como antes.
10. Nenhuma mudança em `.github/workflows`.

## 7. Testes a criar

- `test/ntfy-notify-settings.test.js`: padrões (desligado, `https://ntfy.sh`), validação de URL e tópico, caracteres de controle, token mascarado.
- `test/ntfy-message-format.test.js`: redação de tokens e senhas, limites de 600 e 120 caracteres, modo `off`/`full`.
- `test/ntfy-notify-client.test.js` com servidor HTTP local falso: um push por conclusão, deduplicação, primeiro snapshot só prepara, `headless` ignorado, limite de taxa, 429/401/404/timeout, cabeçalho de autorização só com token.
- Teste de integração do fanout em `broadcastSessionSnapshot`, garantindo que uma exceção do ntfy não afeta os outros notificadores.
- Teste de armazenamento do token: `safeStorage` indisponível ou inseguro não grava em texto puro.
- Checagem manual com `ntfy.sh` e com um servidor próprio, recebendo no app do ntfy no celular.

## 8. Riscos

- **Privacidade:** em `ntfy.sh`, o tópico funciona como senha. Tópico fácil de adivinhar expõe o conteúdo das notificações. Por isso o padrão de conteúdo é `off` e a interface deve avisar sobre o tópico.
- **Vazamento de segredos:** se a redação for pulada em algum caminho (título, resumo agrupado, mensagem de teste), dados sensíveis podem sair da máquina. Todo caminho de texto precisa passar pela redação.
- **HTTP sem TLS:** servidor próprio em `http` envia o conteúdo e o token sem criptografia. Avisar na interface quando a URL for `http` e não for `localhost`.
- **Excesso de notificações** com vários agentes terminando juntos; os limites de taxa tratam isso.
- **CI:** o GitHub Actions do repositório **não registra execuções desde 25/11/2026** (última execução em 25/11/2026 às 09:50, horário de Brasília). Os testes da implementação precisam rodar localmente (`npm test`) e o resultado deve ser registrado no PR de código.

## 9. Fora de escopo

- Substituir ou remover o companion do Telegram, o Slack ou o preview móvel.
- Ações interativas na notificação (responder ou aprovar pelo ntfy).
- Corrigir a redação do cartão de pergunta de fim de turno em `src/server-route-state.js:1346` (achado separado).
- Qualquer cópia de código do agent-notify.
- Mudanças em workflows do GitHub Actions.

## 10. Implementação

A implementação **fica para outro agente**, em um PR de código separado, depois que o Rafael aprovar esta spec. Este PR contém só este documento: é rascunho, não deve ser mesclado e não implementa nada. Testes: **NOT_RUN**.
