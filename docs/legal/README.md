# Textos legais

`termos.md` e `privacidade.md` são renderizados pelo painel em `/termos` e `/privacidade`
(`apps/web/app/(legal)/`). O primeiro comentário `<!-- RASCUNHO -->` mostra um aviso na página — **apague-o só
depois da revisão jurídica**. Campos entre colchetes (`[RAZÃO SOCIAL]`, `[CNPJ]`...) precisam ser preenchidos;
o `scripts/check-launch.sh` falha enquanto houver rascunho ou colchetes.

Ao mudar o conteúdo de forma relevante: atualize a linha "Versão" **e** `TERMS_VERSION` no worker. Usuários com
`termsVersion` antiga podem ser convidados a aceitar de novo (ainda não implementado — ver smoke-test.md).
