# Spec: contador de agentes esperando na bandeja e cronômetro por estado

**Status:** especificação para implementação; este PR não muda o app.
**Repositório:** `playertwo1/clawd-on-desk` (fork de `rullerzhou-afk/clawd-on-desk`).
**Base do fork:** [`a920f2bc`](https://github.com/playertwo1/clawd-on-desk/commit/a920f2bc) (main do fork, release v1.7.2).
**Origem do pedido:** auditoria do Revisor de PR de 09/12/2026, achado 3 (ideia). Aprovado pelo Rafael com: "Sim, abrir PR com spec no clawd-on-desk para o contador de agentes esperando na bandeja".
**Licença do fork:** AGPL-3.0.

## 1. Contexto e fonte

A ideia vem do [ntd4996/agentpet](https://github.com/ntd4996/agentpet) (410 estrelas, ativo em 08/12/2026), seção "Monitor your agents" do README. Lá estão descritos dois comportamentos:

- **Ícone de relance:** mostra quantos agentes estão rodando e fica **laranja com um número** quando algum precisa da sua resposta.
- **Monitor de vários agentes na barra de menus:** uma lista ao vivo de cada agente com um ponto de status colorido, o projeto, o que ele está fazendo (ferramenta em execução ou motivo da espera) e um **cronômetro por estado** que conta em tempo real.

**Licença da fonte:** o agentpet é MIT (arquivo `LICENSE`, "Copyright (c) 2026 Dat NT"). Esta spec usa só a descrição de comportamento do README. **Não copiar código, assets nem ícones do agentpet.** Qualquer desenho de ícone novo deve ser feito no estilo dos assets de bandeja do próprio fork.

## 2. Problema e valor

Hoje o Clawd mostra o estado dos agentes pelo mascote, pelo HUD de sessões e pelo Dashboard. Quem trabalha com vários agentes ao mesmo tempo (Claude Code, Codex, Antigravity) precisa olhar para o mascote ou abrir o HUD/Dashboard para saber se algum agente está parado esperando uma resposta. Um número no ícone da bandeja responde isso de relance, sem abrir nada.

O tempo também é pouco claro. O HUD e o Dashboard já mostram um tempo decorrido, mas ele é calculado a partir de `updatedAt` (`src/session-hud-renderer.js:436-441`, `src/dashboard-renderer.js:1320`), que é a última atualização da sessão. Heartbeats e eventos de metadados mexem nesse valor. Assim, ele não diz há quanto tempo a sessão está **no estado atual** (pensando, trabalhando ou esperando).

## 3. Como está hoje no fork (âncoras de código)

- **Bandeja:** criada em `createTray()` (`src/menu.js:223-235`) com `loadTrayNormalIcon` de `src/tray-flash-icon.js`. O tooltip é ajustado por `syncTrayToolTip()` (`src/menu.js:276-282`).
- **Piscada de conclusão na bandeja:** `flashTaskbar()` (`src/main.js`, a partir da linha 1968) alterna o ícone normal e o ícone de destaque (`src/tray-flash-icon.js`) quando uma tarefa termina, conforme `flashTaskbarOnComplete`. No Windows/Linux o destaque é a bolinha laranja de 32 px; no macOS são pares Template de 18 pt.
- **Estados:** `STATE_PRIORITY` em `src/state-priority.js:11-23` lista `error`, `notification`, `sweeping`, `attention`, `carrying`, `juggling`, `executing`, `working`, `thinking`, `idle`, `roam`, `sleeping`. O mapeamento de eventos está em `docs/guides/state-mapping.md` (por exemplo, `PermissionRequest` → `notification`, `UserPromptSubmit` → `thinking`, `Stop` → `attention`).
- **Espera por atenção do usuário:** `getPendingAttentionIds()` e `getHudPendingAttentionIds()` (`src/state.js:4492-4552`) reúnem aprovações e perguntas pendentes (Codex, Kiro, Copilot e o cartão de pergunta de fim de turno `isClaudeTurnAskNotify`). O snapshot expõe isso como `pendingAttention` e `effectiveState` (`src/state-session-snapshot.js:458-511`).
- **Fim de turno com pergunta (Codex/Antigravity):** `src/server-route-state.js:1332-1350` mostra o cartão de pergunta quando a última mensagem termina com pergunta.
- **Snapshot de sessões:** distribuído por `broadcastSessionSnapshot` (`src/main.js:2630`), que alimenta Dashboard, HUD e os notificadores.
- **Tempo decorrido no HUD:** `sessionHudShowElapsed` (`src/prefs.js:200`, padrão `false` em instalações novas; instalações antigas mantêm `true` pela migração v9 → v10 em `src/prefs.js:935-944`).

## 4. Comportamento esperado

### 4.1 Contador na bandeja

1. Nova preferência, por exemplo `trayWaitingCounterEnabled`, **desligada por padrão**, inclusive para quem atualiza. Desligada, a bandeja fica exatamente como hoje.
2. Ligada, o ícone da bandeja mostra quantas **sessões visíveis estão esperando uma resposta do usuário**. Uma sessão conta como "esperando" quando:
   - tem `pendingAttention === true` no snapshot do HUD (aprovações e perguntas pendentes); ou
   - está no estado `notification` por um pedido de permissão ou pergunta pendente; ou
   - tem um cartão de pergunta de fim de turno aberto (Codex/Antigravity, `isClaudeTurnAskNotify`).
   Sessões `headless` (subagentes internos) não contam. Sessões que só terminaram o turno, sem pergunta nem permissão pendente, **não** contam como esperando. A lista exata de sinais deve ser fechada na implementação a partir desses três, com teste para cada um.
3. Com contagem maior que zero, o ícone fica **laranja com o número**. Com zero, volta ao ícone normal.
4. Números acima de 9 aparecem como `9+`.
5. O tooltip da bandeja informa a contagem em texto, por exemplo "2 agentes esperando sua resposta", traduzido nos idiomas suportados (`en`, `zh`, `zh-TW`, `ko`, `ja`, `pt-BR`, `es`, `src/i18n.js:3810`). Assim, quem não distingue a cor também recebe a informação.
6. **Convivência com a piscada de conclusão:** a piscada de conclusão não pode apagar o contador. Enquanto houver sessões esperando, o ícone do contador tem prioridade; quando a contagem volta a zero, a piscada volta a funcionar como hoje. Com a preferência desligada, a piscada não muda.
7. Com a bandeja oculta (`showTray = false`), nada é desenhado e nenhum erro ocorre.
8. Clicar no ícone mantém o comportamento atual (menu ou parar a piscada).

### 4.2 Cronômetro por estado em cada sessão

1. Cada sessão ganha um instante de início do estado atual, por exemplo `stateEnteredAt`, gravado quando o **estado efetivo da sessão** (`effectiveState` quando existir, senão `state`) muda. Atualizações que não mudam o estado não reiniciam o cronômetro.
2. O cronômetro aparece em cada linha do HUD de sessões e do Dashboard, ao lado do chip de estado, no formato "pensando 1m20s" ou "esperando 45s", usando os rótulos de estado já traduzidos.
3. Nova preferência para mostrar ou esconder esse cronômetro, desligada por padrão em instalações novas, sem mudar a preferência `sessionHudShowElapsed` existente. A implementação decide se o cronômetro por estado substitui ou acompanha o tempo decorrido atual; se acompanhar, os dois precisam ser distinguíveis pelo rótulo.
4. Sessões restauradas na inicialização começam a contar a partir da restauração, e não de um horário desconhecido.
5. O cronômetro é só apresentação: não altera o estado, os badges nem a limpeza de sessões antigas.

## 5. Arquivos prováveis a mudar

- `src/tray-flash-icon.js`: gerar o ícone com o número (composição via `nativeImage`) e cuidar dos tamanhos por plataforma (32 px no Windows/Linux, 18 pt/@2x Template no macOS).
- `src/menu.js` (`createTray`, `syncTrayToolTip`, `buildTrayMenu`): aplicar o ícone do contador e o tooltip.
- `src/main.js`: coordenar contador e piscada de conclusão (`flashTaskbar`, `stopTrayFlash`) e ligar ao fanout de `broadcastSessionSnapshot`.
- `src/state.js` e `src/state-session-snapshot.js`: calcular a contagem de sessões esperando e expor `stateEnteredAt` no snapshot.
- `src/session-hud-renderer.js`, `src/dashboard-renderer.js`: mostrar o cronômetro por estado.
- `src/prefs.js`: novas preferências com padrão e migração.
- `src/settings-tab-notifications.js` (contador) e a aba de sessões `src/settings-tab-sessions.js` (cronômetro): controles na interface.
- `src/i18n.js`: textos nos idiomas suportados.
- `assets/`: só se for preciso um novo asset de ícone, feito no estilo do fork.

## 6. Critérios de aceite

1. Com as novas preferências desligadas, a bandeja, o HUD e o Dashboard ficam iguais aos de `a920f2bc`.
2. Com o contador ligado: 0 sessões esperando mostra o ícone normal; 1, 2 e 9 mostram laranja com o número; 10 ou mais mostram `9+`.
3. Sessões `headless` não entram na contagem.
4. Uma sessão que só terminou o turno, sem pergunta nem permissão pendente, não entra na contagem.
5. Responder a permissão ou a pergunta zera ou reduz a contagem e o ícone volta ao normal quando chega a zero.
6. A piscada de conclusão não apaga o contador enquanto houver sessões esperando.
7. O tooltip traz a contagem em texto no idioma configurado.
8. O cronômetro por estado conta a partir da última mudança de estado da sessão e não reinicia com heartbeats ou metadados.
9. Nenhuma mudança em `.github/workflows`.

## 7. Testes a criar

- Unidade para a função que conta sessões esperando: zero, uma, várias, `headless`, turno concluído sem pergunta, pergunta de fim de turno aberta e permissão resolvida.
- Unidade para `stateEnteredAt`: muda só quando o estado efetivo muda; sessões restauradas.
- Teste do gerador de ícone do contador: número, `9+`, tamanhos por plataforma e volta ao ícone normal.
- Teste da convivência entre contador e piscada de conclusão (`test/tray-flash-icon.test.js` como base).
- Testes de preferências e migração (`test/prefs.test.js` como base) garantindo padrão desligado.
- Testes de renderização do HUD e do Dashboard com o cronômetro por estado.
- Checagem manual em Windows (bandeja), macOS (barra de menus, ícone Template) e Linux (AppIndicator, quando houver).

## 8. Riscos

- **Definição de "esperando":** se for ampla demais, o contador fica laranja quase sempre e perde valor; se for estreita, perde pedidos pendentes de alguns agentes.
- **Plataformas:** no macOS os ícones Template são monocromáticos e seguem o contraste do sistema; "laranja" pode não aparecer. Nesse caso, usar o número via `tray.setTitle` (disponível no macOS) ou um glifo, e registrar a decisão. No Linux, alguns ambientes escondem o ícone da bandeja.
- **Conflito com a piscada de conclusão**, que já usa o ícone laranja.
- **Custo:** gerar ícones a cada snapshot pode pesar; recalcular só quando a contagem muda.
- **CI:** o GitHub Actions do repositório **não registra execuções desde 25/11/2026** (última execução em 25/11/2026 às 09:50, horário de Brasília). Os testes da implementação precisam rodar localmente (`npm test`) e o resultado deve ser registrado no PR de código.

## 9. Fora de escopo

- Lista completa de agentes no menu da bandeja, como no agentpet.
- Sons, notificações nativas e histórico de sessões do agentpet.
- Qualquer cópia de código ou asset do agentpet.
- Mudanças em workflows do GitHub Actions.

## 10. Implementação

A implementação **fica para outro agente**, em um PR de código separado, depois que o Rafael aprovar esta spec. Este PR contém só este documento: é rascunho, não deve ser mesclado e não implementa nada. Testes: **NOT_RUN**.
