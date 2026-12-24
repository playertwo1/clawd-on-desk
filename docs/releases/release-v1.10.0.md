# Clawd on Desk v1.10.0

Versão do fork [playertwo1/clawd-on-desk](https://github.com/playertwo1/clawd-on-desk), com código do [projeto original](https://github.com/rullerzhou-afk/clawd-on-desk) (AGPL-3.0). O atualizador continua apontando para o fork. Esta versão é só para Windows (x64 e ARM64).

## Novidades

- **15 animações novas no tema Clawd**, sorteadas junto com as que já existiam:
  - **Trabalhando:** esteira, lista de tarefas e, com duas sessões, cabo de guerra.
  - **Pensando:** pato de borracha.
  - **Compactando o contexto:** prensa.
  - **Erro:** "está tudo sob controle", no meio do fogo.
  - **Fim de turno:** confete e foguete.
  - **Parado:** pescaria, guarda-chuva, plantinha, fim de expediente e caixa.
  - **Reação a cliques:** cabeça desconectada.
- **Subagentes:** com um subagente ativo, o Clawd chama quatro mini Clawds para trabalhar. Com dois ou mais, a cena divide o sorteio com o malabarismo.
- **Acessórios:** o chapéu acompanha o Clawd em todas as cenas novas, e o cigarro em 12 das 15.

## Mudança de comportamento

- Com um subagente ativo, o Clawd não mostra mais a animação dos fones de ouvido, que continua valendo para duas sessões.

## Validação

- Suíte automatizada local no Windows x64: 17.004 testes passaram e 10 falharam. Oito são de SSH e WSL e também falham no código anterior neste PC; os outros dois passaram quando rodados sozinhos.
- Instaladores gerados em build local, sem assinatura digital.
- Execução em ARM64, uso com agentes reais e atualização automática ao vivo: não testados.
