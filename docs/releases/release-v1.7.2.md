# Clawd on Desk v1.7.2

Versão do fork com melhorias portadas seletivamente do [projeto original](https://github.com/rullerzhou-afk/clawd-on-desk) (AGPL-3.0). Os cartões de fim de turno e de tarefa concluída, o fechamento automático, o foco por PID e o atualizador apontando para [playertwo1/clawd-on-desk](https://github.com/playertwo1/clawd-on-desk/releases) continuam iguais.

## Novidades

- **Gravidade opcional:** com a opção ligada em **Configurações**, o mascote solto no ar cai até o chão e, enquanto ela estiver ativa, passeia pelo chão. Ela vem desligada (PR #6).
- **Arremesso:** solte o mascote em movimento e ele é lançado com a velocidade do gesto, girando uma vez no ar. Um arrasto interrompido só o deixa cair (PR #6).
- **Malabarismo:** as bolinhas agora aparecem na frente dos acessórios de cabeça (PR #6).
- **Bordas:** a opção agora se chama "Recolher automaticamente ao arrastar para as laterais". Os valores salvos não mudam (PR #3).
- **Windows:** os hooks consultam os processos de forma mais enxuta e esperam antes de repetir uma consulta que falhou. O Doctor procura as sessões do Codex no `CODEX_HOME` correto (PR #5).
- **Remote SSH:** uma resposta atrasada da listagem não apaga mais o aviso de armazenamento fraco exibido depois da implantação (PR #7).
- **Testes:** a suíte completa termina e passa no Windows mesmo com o Clawd aberto (PR #8).

## Validação

- Instaladores x64 e ARM64 gerados neste PC com `electron-builder`, porque o GitHub Actions do repositório não roda desde 25/11/2026.
- Teste com o app instalado (atualização a partir da v1.7.1, gravidade, arremesso e cartões): `NOT_RUN`.

Projeto original criado por [rullerzhou-afk](https://github.com/rullerzhou-afk/clawd-on-desk), com código sob [AGPL-3.0](../../LICENSE) e avisos em [NOTICE.md](../../NOTICE.md).
