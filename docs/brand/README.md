# Marca

Símbolo "conversa que rende": um balão de conversa (o produto é um assistente no WhatsApp) com uma linha de
crescimento (o dinheiro rendendo). Flat, uma cor, sem degradê: continua legível a partir de 16 px.

| Arquivo | Uso |
|---|---|
| `simbolo.svg` | Símbolo padrão: balão azul, linha branca. Sobre fundo claro ou escuro. |
| `simbolo-negativo.svg` | Balão branco, linha azul. Sobre o azul da marca ou fotos escuras. |
| `icone-app.svg` | Ícone quadrado (fundo azul cheio), igual ao do app instalado. Para perfil do WhatsApp Business, redes sociais e lojas. |
| `logo-horizontal-claro.svg` | Símbolo + nome, para fundo claro. |
| `logo-horizontal-escuro.svg` | Símbolo + nome, para fundo escuro. |

O desenho vive em `apps/web/lib/brand.ts`: os ícones do app e o componente `<Logo>` usam esses valores. Mudou o
símbolo? Mude lá e regenere estes SVGs com os mesmos números.

## Cores

| Nome | Hex | Onde |
|---|---|---|
| Azul da marca | `#257de0` | símbolo, botões, destaques |
| Branco | `#ffffff` | linha de crescimento, texto sobre o azul |
| Texto claro / escuro | `#191919` / `#efefef` | nome no logo horizontal |

## Regras

- **Área de respiro:** em volta do símbolo, deixe livre pelo menos a altura do rabinho do balão (1/5 da altura).
- **Tamanho mínimo:** símbolo com 16 px de largura na tela; logo horizontal com 120 px.
- **Não faça:** trocar as cores, girar, esticar, pôr sombra ou degradê, nem usar o verde do WhatsApp (o símbolo
  não pode parecer o logo deles).
- **Nome no logo horizontal:** o texto usa a fonte do sistema. Para impressão ou peça fixa, converta o texto em
  curvas num editor (Figma, Illustrator, Inkscape) para não depender da fonte instalada.
- **Foto de perfil do WhatsApp Business:** use `icone-app.svg` exportado em PNG 640 × 640. O WhatsApp corta em
  círculo, e o símbolo já fica dentro da área segura.

Antes de registrar a marca no INPI, faça uma busca de anterioridade.
