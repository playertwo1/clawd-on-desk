# Clawd on Desk: integração seletiva de melhorias do projeto original

**Status:** especificação para implementação; não muda o app.  
**Base do fork:** [`fc35f53e`](https://github.com/playertwo1/clawd-on-desk/commit/fc35f53eb0e5e6d41f903735567ad5744e6fa582).  
**Original de referência:** [`e2895e63`](https://github.com/rullerzhou-afk/clawd-on-desk/commit/e2895e63c58632e8f1ced28bc0fe6bc0ad739c43).  
**Origem:** `rullerzhou-afk/clawd-on-desk`, distribuição AGPL-3.0. Preservar avisos, atribuições e proveniência dos arquivos e assets portados.

## Objetivo e limites

Trazer três melhorias para o fork Windows sem sincronizar a branch inteira. Na análise, o original tinha 61 commits exclusivos e o fork 21. Os dois lados mudaram arquivos centrais de foco, preferências, estado e aplicação. Fazer as frentes na ordem A → B → C, com mudanças revisáveis e reversíveis; C pode ser revisado independentemente. Usar a revisão fixada como referência, atualizar a base do fork antes de implementar e registrar os PRs/SHAs de origem no PR de código.

Preservar cartões de fim de turno e de tarefa concluída, fechamento automático, foco por PID e handle, integração do hook Antigravity do fork, feed de atualização, metadados de release e identidade WinGet do fork. Não adicionar suporte a múltiplas contas Claude nem detecção de Antigravity/T3 no Windows neste escopo. Não importar mudanças de SSH, cotas DeepSeek/Kimi, Qoder, KDE ou pipelines de publicação. Deixar o [PR #3 do fork](https://github.com/playertwo1/clawd-on-desk/pull/3) das bordas separado; não duplicar o upstream #1429.

## A. Hooks Windows: consulta enxuta e recuperação após falhas

Fontes: [#1440, consulta de ancestrais](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1440); [#1438, backoff](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1438); [#1442, concorrência e limites](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1442); [#1446, corridas remanescentes](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1446). Revisar o estado final de `hooks/shared-process.js` e `hooks/pid-cache.js` na revisão fixada; levar os ajustes do pacote, não só os commits iniciais.

- Trocar a enumeração WMI de toda a máquina por uma consulta limitada à cadeia de processos relevante, preservando a resolução da janela em primeiro plano quando aplicável. Isso reduz o trabalho da consulta, não elimina toda chamada ao PowerShell.
- Manter o cache positivo e os guardas offline/remoto. Em falhas reais no caminho de eventos, aplicar espera curta por faixa de timeout antes de repetir; não confundir a espera com sessão encerrada. Preservar o caminho de inicialização e a recuperação após sucesso. Uma resposta antiga não deve apagar uma falha mais recente; gravações e limpeza concorrentes não podem prolongar a espera indefinidamente. Não incluir dados de sessão nem linha de comando nos arquivos temporários de backoff.
- Manter os contratos de PID/handle, estados e payload do fork. Não misturar sessões nem roubar foco quando não houver alvo resolvido.

**Aceite:** rodar os testes direcionados de `shared-process`, `pid-cache`, `win-native-ancestry-walk`, `win-snapshot-backoff` e foco existentes. Cobrir cache ativo, timeout repetido, retomada, concorrência, saída inválida, PID reutilizado e modos offline/remoto com fixtures. No Windows 11, validar Electron com Codex e Claude (incluindo Claude Desktop) e **duas janelas**: cartão certo, janela certa, fechamento normal e sem regressão no Antigravity configurado. Comparar consultas e latência de uma mesma sequência antes/depois, sem registrar comandos ou dados pessoais e sem prometer ganho percentual até medir.

## B. Doctor: diagnóstico no mesmo CODEX_HOME dos hooks

Fonte: [#1422](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1422), sobre o suporte a múltiplos perfis [#1196](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1196) já presente no fork. Pontos principais: `src/doctor-hook-activity.js` e `test/doctor-hook-activity.test.js`.

- Reusar o resolvedor do instalador para escanear `sessions/` no home em que ele instala os hooks. Usar o home padrão se a configuração estiver vazia/ausente; preservar a resolução do instalador para caminho absoluto, relativo, com espaços ou iniciado por til.
- Não escanear perfis extras como se recebessem hooks; eles continuam com o monitoramento próprio já existente. Atualizar as instruções de diagnóstico. Não ler credenciais nem expor o conteúdo dos logs de sessão.
- Em teste com homes fictícios: sem eventos de hook, uma sessão recente no home de instalação deve indicar atividade sem entrega; atividade apenas no home padrão quando há um home customizado, ou apenas em perfil extra, não deve indicar hook bloqueado. Cobrir também ‘sem atividade’ genuíno e evento realmente recebido. Rodar a suíte do Doctor e a regressão de múltiplos perfis; fazer uma checagem do Doctor em Windows com caminhos sintéticos.

## C. Mascote: gravidade, arremesso e malabarismo

### C1. Gravidade e arremesso, opcionais

Fontes: [#1427, gravidade](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1427), [#1428, correções de gravidade](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1428) e [#1430, arremesso](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1430). Mapear as integrações em `src/gravity.js`, `src/pet-interaction-ipc.js`, `src/hit-renderer.js`, `src/roam.js` e preferências/renderer. Não substituir `main.js` inteiro.

- Preferência em Pet → Movimento e posição, desligada por padrão inclusive ao migrar uma configuração existente. Desligada, o mascote mantém o comportamento atual. Ligada, soltar devagar deixa cair; soltar rapidamente de propósito arremessa, gira, quica nos limites do monitor e volta ao piso. Cancelamentos de arrasto não arremessam.
- Respeitar área útil, fixação nas bordas, modo compacto e DPI. Desligar a opção, redimensionar, iniciar novo arrasto ou trocar/desconectar monitor durante o movimento não pode deixar mascote/área de clique invisíveis ou presos, nem sobrescrever a posição corrigida. O passeio automático pausa na queda e, com gravidade ligada, move-se lateralmente.
- Cartões sobre o mascote continuam legíveis, ancorados e clicáveis durante e depois da movimentação. Preservar a semântica dos controles de borda, com ou sem o PR #3.

### C2. Camada frontal do malabarismo

Fontes: [#1424, correção visual](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1424) e [#1425, ajuste de desempenho](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1425). Trazer ambos. No tema Clawd embutido, com acessório de cabeça durante o malabarismo, desenhar as bolinhas acima do chapéu sem alterar chapéu ou corpo. Não aplicar a cópia a temas externos ou animações não relacionadas. Pausar atualizações quando oculto ou em economia de energia e retomar corretamente.

**Aceite de C:** rodar suítes de gravidade, arrasto/IPC, configurações, preferências, passeio, assets e renderer em economia. Em Electron/Windows, conferir gravidade off/on, queda, arremesso, cancelamento, troca de tamanho/monitor, escala de tela, bordas e cartões de conclusão com o mascote em movimento. Para o malabarismo: dois eventos de sessão fictícios, com e sem chapéu; alternar tema, esconder e reexibir; verificar alinhamento e ausência de atualização da camada enquanto oculta.

## Entrega da implementação

1. Rodar as suítes direcionadas e o `npm test` do fork em configuração isolada, além de `git diff --check`. Anotar comandos, plataforma, contagem de testes e pendências; não tratar aprovação no Linux como teste da UI ou dos hooks Windows.
2. Validar a experiência em Windows sem mexer nas contas, hooks instalados ou configuração cotidiana do usuário: começar por fixtures e um perfil de teste isolado.
3. Entregar um PR de código por frente (visual pode ser dividido em C1/C2). Manter os blocos de Windows juntos quando o backoff exigir seus follow-ups. Não mesclar automaticamente, publicar release, mudar feed ou distribuir instalador.
