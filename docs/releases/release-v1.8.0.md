# Clawd on Desk v1.8.0

Versão do fork [playertwo1/clawd-on-desk](https://github.com/playertwo1/clawd-on-desk), com melhorias portadas seletivamente do [projeto original](https://github.com/rullerzhou-afk/clawd-on-desk) (AGPL-3.0). O atualizador continua apontando para o fork.

## Novidades

- **Aviso por ntfy no fim de turno:** notificação opcional enviada ao ntfy quando um agente termina o turno, configurada em **Configurações**. Vem desligada (PR #10).
- **Contador de agentes esperando na bandeja:** a bandeja passa a mostrar quantos agentes aguardam uma resposta ou permissão (PR #9).

## Validação

- Suíte automatizada (`npm test`): 16717 testes aprovados, 0 falhas.
- Instaladores x64 e ARM64 gerados neste PC com `electron-builder`.
- Teste com o app instalado (atualização a partir da v1.7.2, ntfy e contador da bandeja): `NOT_RUN`. Não testado em hardware.

Projeto original criado por [rullerzhou-afk](https://github.com/rullerzhou-afk/clawd-on-desk), com código sob [AGPL-3.0](../../LICENSE) e avisos em [NOTICE.md](../../NOTICE.md).
