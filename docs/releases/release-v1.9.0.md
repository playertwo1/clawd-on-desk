# Clawd on Desk v1.9.0

Versão do fork [playertwo1/clawd-on-desk](https://github.com/playertwo1/clawd-on-desk), com código do [projeto original](https://github.com/rullerzhou-afk/clawd-on-desk) (AGPL-3.0). O atualizador continua apontando para o fork. Esta versão é só para Windows (x64 e ARM64).

## Novidades

- **Configurações:** confirmações em janela própria (a revogação de acesso SSH exige marcar a caixa), Slack e ntfy passaram para **Notificações → Canais push**, a tela móvel somente leitura agora se chama **Pré-visualização na rede local**, e os controles deslizantes e atalhos ficaram acessíveis pelo teclado.
- **Texto em até 200%:** o limite subiu de 160% para 200%, com as janelas de Configurações e Painel limitadas à área da tela.
- **Acessibilidade:** foco visível, contraste, nomes acessíveis, anúncios para leitor de tela e opção de reduzir movimento.
- **PWA no celular:** estados de pareamento, carregamento, sem conexão e lista vazia, com reconexão e preservação do foco.
- **Janelas e primeiros passos:** tela de carregamento com recuperação de erro e fluxo "Conectar e continuar" no passo 2; o Doctor mostra selos e resumos traduzidos.
- **Desempenho:** menos leituras síncronas e menos processos auxiliares nos hooks e monitores (Codex, Kiro, WorkBuddy, histórico, resumo e WSL).

## Correções

- ntfy com endereço inválido agora recusa o envio, sem cair no servidor público `ntfy.sh`.
- A rota de permissão rejeita corpos que não sejam um objeto JSON.

## Validação

- Suíte automatizada local no Windows x64 (17.142 testes). Na execução completa, 13 falharam com a máquina sobrecarregada e com o `tar` do Git Bash; os arquivos afetados passaram quando rodados de novo.
- CI verde no Windows e no Ubuntu (PR #71). macOS não executado.
- Instaladores gerados em build local, sem assinatura digital.
- App x64 desempacotado aberto em perfil isolado; as preferências gravadas pela 1.8.0 continuaram na 1.9.0. Instalação e atualização pelo instalador, execução em ARM64, uso com agentes reais e atualização automática ao vivo: não testados.
