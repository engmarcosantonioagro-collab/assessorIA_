<!-- RASCUNHO -->
# Política de Privacidade

**Versão:** 2026-12-01

Esta Política explica como **[RAZÃO SOCIAL]** (CNPJ **[CNPJ]**), controladora dos dados, trata dados pessoais no
assistente financeiro pelo WhatsApp e no painel web, conforme a Lei Geral de Proteção de Dados (Lei 13.709/2018 —
LGPD). Encarregado (DPO): **[NOME DO ENCARREGADO]**, **[E-MAIL DO ENCARREGADO]**.

## 1. Dados que tratamos

| Dado | Para quê | Base legal (LGPD) |
|---|---|---|
| Número de WhatsApp e nome do perfil | Identificar sua conta e responder | Execução de contrato (art. 7º, V) |
| Mensagens de texto, áudios, fotos de comprovantes e extratos que você envia | Registrar e organizar seus lançamentos | Execução de contrato |
| Lançamentos, categorias, metas, recorrentes | Prestar o Serviço (resumos, relatórios, metas) | Execução de contrato |
| Dados de assinatura (identificadores da Stripe, plano, status) | Cobrança e acesso aos recursos pagos | Execução de contrato; obrigação legal (fiscal) |
| Registros técnicos (horários, erros sem conteúdo, uso de IA em tokens e custo) | Segurança, prevenção a abuso e funcionamento | Legítimo interesse (art. 7º, IX) |

**Não** coletamos senhas bancárias, número de cartão (a Stripe processa o pagamento diretamente) nem acessamos
sua conta no banco. Extratos são lidos apenas a partir dos arquivos que você mesmo envia.

## 2. Como protegemos

- O número de telefone é guardado **cifrado** (AES-256-GCM) e buscado por um código derivado (HMAC); ele não
  aparece em registros (logs) nem no monitoramento de erros.
- Áudios, fotos e arquivos são processados em memória/arquivo temporário e **apagados logo após a leitura** —
  não ficam guardados.
- Acesso ao painel por link de uso único (15 minutos) e sessão em cookie protegido; conexões por HTTPS.
- Backups cifrados e acesso restrito a quem opera o Serviço.

## 3. Com quem compartilhamos (operadores)

Somente o necessário para prestar o Serviço:

- **Meta (WhatsApp Business)** — entrega das mensagens.
- **Anthropic** (IA) — interpretação de mensagens, leitura de comprovantes e categorização de lançamentos de
  extratos. O conteúdo é enviado para processamento e não é usado para treinar modelos, conforme os termos
  comerciais do provedor.
- **Groq** — transcrição de áudios, configurado para não reter os áudios nem as transcrições.
- **Stripe** — pagamentos e assinaturas.
- **Fly.io** — servidores, banco de dados e fila de processamento, em data center em São Paulo (Brasil).
- **Sentry** — monitoramento de erros, sem telefone, nome, conteúdo de mensagens ou valores.

Membros da sua **família** (plano Família) veem seus lançamentos **não privados** e as metas compartilhadas.
Não vendemos dados pessoais.

## 4. Transferência internacional

Alguns operadores (Meta, Anthropic, Groq, Stripe, Sentry, [OUTROS]) processam dados fora do Brasil, especialmente nos
Estados Unidos. A transferência ocorre para execução do contrato e com cláusulas contratuais e garantias
adequadas (art. 33 da LGPD).

## 5. Por quanto tempo guardamos

| Dado | Prazo |
|---|---|
| Conta, lançamentos, metas e recorrentes | Enquanto a conta existir; apagados ao **excluir conta** |
| Histórico curto da conversa (contexto para a IA) | 24 horas |
| Comprovante lido aguardando sua confirmação | 30 minutos |
| Mídias (áudio, foto, arquivo) | Apagadas logo após a leitura |
| Registros técnicos e de uso de IA | 90 dias (ao excluir a conta, ficam sem vínculo com você) |
| Dados de cobrança exigidos por lei | Pelo prazo legal/fiscal aplicável |
| Backups | Até [N] dias, depois sobrescritos |

## 6. Seus direitos

Você pode, a qualquer momento (art. 18 da LGPD):

- **Acessar e levar seus dados:** envie **meus dados** — você recebe um arquivo JSON completo e uma planilha CSV.
- **Corrigir:** edite lançamentos pelo chat ou pelo painel.
- **Excluir:** envie **excluir conta** — após confirmação dupla, a assinatura é cancelada e seus dados são
  apagados definitivamente (exceto o que a lei obriga a manter).
- Pedir informações sobre compartilhamento, revogar consentimentos e reclamar à ANPD.

Para qualquer outro pedido: **[E-MAIL DO ENCARREGADO]**. Respondemos em até 15 dias.

## 7. Incidentes

Em caso de incidente de segurança que possa trazer risco relevante, avisaremos você e a ANPD nos prazos da
regulamentação.

## 8. Alterações

Mudanças relevantes nesta Política serão avisadas pelo WhatsApp. A versão vigente fica sempre em `/privacidade`.
