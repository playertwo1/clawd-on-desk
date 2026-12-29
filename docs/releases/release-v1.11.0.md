# Clawd on Desk v1.11.0

Versão do fork [playertwo1/clawd-on-desk](https://github.com/playertwo1/clawd-on-desk), com código do [projeto original](https://github.com/rullerzhou-afk/clawd-on-desk) (AGPL-3.0). O atualizador continua apontando para o fork. Esta versão é só para Windows (x64 e ARM64).

## Novidades

- **Animação e som:** dá para editar cada animação de um grupo sorteado, com prévia, e escolher entre alternar o grupo ou fixar uma só (#90).
- **Movimento reduzido:** as animações do Clawd agora param quando a opção **Reduzir movimento** ou a do sistema está ligada (#90).
- **Área de passeio:** a área do Clawd pode ser marcada com dois cliques ou pelos botões da tela, sem arrastar (#90).
- **Contraste:** textos de erro, aviso e sucesso nas Configurações, barras de cota do Painel no tema claro e o diálogo de retomar sessão ficaram mais legíveis (#90, #92, #100, #101).
- **Celular:** o pareamento mostra o erro no próprio campo (#90), e parear de novo desiste após 10 segundos sem resposta (#101).
- **Desempenho:** a sincronização de agentes ao abrir e a leitura do histórico do Codex não seguram mais o Clawd (#96, #100). O Painel oculto e o anel de cota trabalham menos (#93, #98), e temas externos já em cache carregam mais rápido (#98).

## Mudança de comportamento

- Passam a pedir confirmação: restaurar os padrões do tema (#84), remover pastas do Claude, caminhos de busca e aplicativos personalizados (#100) e ativar o envio da resposta completa ao Slack ou ao ntfy (#101).
- No Doctor, a confirmação de reparo começa com o foco em cancelar (#101).

## Correções

- **ntfy:** o endereço e o tópico digitados nas Configurações voltam a ser salvos corretamente, e ligar ou desligar o canal não descarta o que ainda não foi salvo (#101).
- **Painel e HUD:** quando a janela da sessão não abre, a mensagem diz o motivo, e cliques repetidos não disparam a ação duas vezes (#82).
- **Doctor:** fechar a janela no meio da verificação não a faz reabrir. Se a nova verificação falhar depois de um reparo, um aviso separado explica isso (#101).
- **Temas e Remote SSH:** os botões ficam bloqueados enquanto a ação está em andamento, e as falhas aparecem na tela (#90).
- **PWA:** avisos longos cabem em telas estreitas (#77) e não se acumulam ao reconectar (#101).

## Interno

- Plugin do Hermes, Doctor, canais, aba Agentes e implantação por SSH divididos em módulos menores (#90, #100, #101), e código repetido unificado (#91, #94, #95, #98).
- GitHub Actions fixadas por commit, com Dependabot (#97). O envio automático ao WinGet fica desligado até o pacote existir no catálogo (#99).

## Validação

- CI verde no Windows e no Linux, incluindo a geração dos pacotes para Windows x64 e ARM64 (PR #102). macOS não executado.
- Suíte local no Windows x64: 13 testes ainda falham neste PC, com sinais de causa no ambiente (permissão para criar links, `tar` do Git Bash e módulos ausentes). O CI do Windows passou.
- Instalação e atualização a partir da 1.10.0, execução em ARM64 fora do CI, uso com agentes reais e atualização automática ao vivo: não testados.
