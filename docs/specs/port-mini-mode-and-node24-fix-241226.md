# fix(upstream): portar Mini Mode ao remover monitor (#1531), fix Node 24 Sparkplug (#1530) e perf/accessory-follow (#1532)

**B2 · clawd-on-desk · 24/12/2026**

## Fonte e escopo
- Comparar o fork com a [v1.8.1 upstream](https://github.com/rullerzhou-afk/clawd-on-desk/releases/tag/v1.8.1), sem substituir customizações do fork. Portar em commits separados: conservar Mini Mode na remoção do monitor ([#1531](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1531)); desativar Sparkplug exclusivamente no test runner Node 24 ([#1530](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1530)); portar o ajuste de frames dos acessórios ([ea7fc6e](https://github.com/rullerzhou-afk/clawd-on-desk/commit/ea7fc6e)) junto do teste de pausa/retomada ([#1532](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1532)).
## Fora de escopo
- Sem sincronização integral, alteração de flags V8 da app em produção, ou porte de CodeBuddy Remote SSH [#1454](https://github.com/rullerzhou-afk/clawd-on-desk/pull/1454): citado no levantamento, mas fora do título solicitado.
## Aceite
- Reproduzir Mini Mode após desconectar monitor secundário e validar limites no monitor remanescente. Executar testes em Node 24 sem crash e verificar que a flag não vaza para produção. Validar pause/resume e frames dos acessórios com fixture.
- EXE Windows superior a v1.8.0 e à última versão publicada, com changelog.

## Entrega
- Antes de editar, verificar o estado atual na branch principal e ler a orientação existente no repo. Mapear arquivos, evitar duplicar mudanças já presentes e executar testes, lint e build pertinentes.
- Documentar comandos, SHA, versões e PASS / FAIL / NOT RUN. Para mudança funcional com APK/EXE, manter identidade/assinatura existentes, incrementar a versão e documentar o changelog; não publicar binário sem as validações requeridas.

Esta PR contém somente a especificação. Implementação, testes, build e release: NOT RUN nesta etapa.
