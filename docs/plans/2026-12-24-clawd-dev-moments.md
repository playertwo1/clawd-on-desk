# Clawd: momentos dev (novas animações)

Status: cenas 1 a 14 **aprovadas em 24/12/2026** e ligadas ao tema Clawd. A cena 15 (subagentes) foi pedida na aprovação e está ligada, aguardando o ok visual.

## Origem e licença

A ideia veio de [clawd-stickers](https://github.com/alwinecor/clawd-stickers). A arte de lá é CC BY-NC-SA 4.0, então nenhum arquivo, quadro ou código dela entra no tema embutido. As 15 cenas são desenhos originais na grade do nosso Clawd (`-15 -25 45 45`), sem texto dentro da arte, para servir a todos os idiomas.

O tema completo do autor, Clawd Dev Life, já pode ser baixado em Configurações → Tema e continua separado.

Fonte dos protótipos: `assets/source/clawd-dev-moments/generate.js` (`node generate.js`, grava em `assets/svg/`).

## Fatias

As quatro fatias foram implementadas juntas, porque compartilham o mesmo `theme.json` e os mesmos testes.

### Fatia 1: trabalhando

| # | Cena | Arquivo | Quando toca |
|---|---|---|---|
| 1 | Loop infinito na esteira | `clawd-dev-treadmill.svg` | Usando ferramentas, 1 sessão (sorteio com digitação) |
| 2 | Riscando a lista | `clawd-dev-checklist.svg` | Usando ferramentas, 1 sessão (sorteio com digitação) |
| 3 | Cabo de guerra do merge | `clawd-dev-tug.svg` | Usando ferramentas, 2 sessões (sorteio com fones) |
| 4 | Pato de borracha | `clawd-dev-duck.svg` | Pensando (sorteio com o balão atual) |
| 15 | Chamando os subagentes | `clawd-dev-subagents.svg` | 1 subagente: sempre. 2 ou mais: sorteio com o malabarismo |

### Fatia 2: resultado e contexto

| # | Cena | Arquivo | Quando toca |
|---|---|---|---|
| 5 | Testes verdes | `clawd-dev-confetti.svg` | Tarefa concluída (sorteio) |
| 6 | Deploy no ar | `clawd-dev-rocket.svg` | Tarefa concluída (sorteio) |
| 7 | Está tudo sob controle | `clawd-dev-fire.svg` | Erro (sorteio) |
| 8 | Compactando o contexto | `clawd-dev-press.svg` | Compactação (sorteio com a vassoura) |

### Fatia 3: descanso

| # | Cena | Arquivo | Quando toca |
|---|---|---|---|
| 9 | Pescando na pausa | `clawd-dev-fishing.svg` | Ocioso, aleatório |
| 10 | Vazamento de memória | `clawd-dev-umbrella.svg` | Ocioso, aleatório |
| 11 | Cuidando da plantinha | `clawd-dev-plant.svg` | Ocioso, aleatório |
| 12 | Fim de expediente | `clawd-dev-clockout.svg` | Ocioso, aleatório |

### Fatia 4: surpresas

| # | Cena | Arquivo | Quando toca |
|---|---|---|---|
| 13 | Cabeça desconectada | `clawd-dev-headless.svg` | Quatro cliques rápidos (sorteio) |
| 14 | Escondido na caixa | `clawd-dev-box.svg` | Ocioso, aleatório |

## Aceite de cada fatia

- SVGs aprovados em `assets/svg/` e ligados em `themes/clawd/theme.json`; as animações atuais continuam no sorteio.
- Cenas de disparo único cabem nos tempos atuais: conclusão 4 s, erro 5 s, reação 3,5 s.
- Área de clique conferida nas cenas largas; o chapéu acompanha o corpo nas 15 cenas e o cigarro em 12. Ele fica oculto no cabo de guerra, no fogo e no fim de expediente, onde a corda, a caneca e a maleta ocupam o mesmo lugar.
- Tingimento, espelhamento na borda e modo de baixo consumo conferidos.
- Prévia GIF e linha em `docs/guides/state-mapping.md` (e na versão zh-CN).
- `npm test`, `npm run audit:assets` e conferência visual no Electron/Windows.

Fora do escopo: modo mini, sons e os temas Calico e Cloudling.
