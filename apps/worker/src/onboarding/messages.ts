export interface TermsConfig {
  version: string;
  termsUrl: string;
  privacyUrl: string;
}

export const msg = {
  welcome: (t: TermsConfig, profileName?: string | null) =>
    `Olá${profileName ? `, ${profileName}` : ''}! 👋 Eu sou seu assistente financeiro no WhatsApp.\n\n` +
    'Aqui você registra gastos e receitas por texto, áudio, foto do comprovante ou extrato, ' +
    'acompanha metas e recebe resumos do seu mês.\n\n' +
    'Antes de começar, leia:\n' +
    `📄 Termos de Uso: ${t.termsUrl}\n` +
    `🔒 Política de Privacidade: ${t.privacyUrl}\n\n` +
    'Para continuar, responda *ACEITO*.',

  termsReminder: (t: TermsConfig) =>
    'Para começar, preciso que você aceite os Termos de Uso e a Política de Privacidade:\n' +
    `📄 ${t.termsUrl}\n🔒 ${t.privacyUrl}\n\n` +
    'Responda *ACEITO* para continuar.',

  askName: 'Obrigado! ✅\n\nComo você quer que eu te chame?',

  askNameAgain: 'Como você quer que eu te chame?',

  invalidName: 'Me diga só o seu nome (até 60 caracteres), por favor. 🙂',

  firstExpense: (name: string) =>
    `Prazer, ${name}! Vamos registrar seu primeiro gasto.\n\n` +
    'Escreva do seu jeito, por exemplo:\n' +
    '• _mercado 52,30_\n' +
    '• _uber 18 ontem_\n' +
    '• _almoço 35 no crédito_\n\n' +
    'Se preferir, responda *PULAR*.\n\n' +
    '_No plano Pro você também pode mandar áudio ou foto do comprovante — 14 dias grátis: digite *assinar*._',

  firstExpenseRetry: 'Para o primeiro gasto, escreva por exemplo _mercado 52,30_ — ou responda *PULAR*.',

  askWeeklyOptIn: 'Quer receber um *resumo semanal* dos seus gastos aqui no WhatsApp?\n\nResponda *SIM* ou *NÃO*.',

  invalidOptIn: 'Não entendi. 🙂 Quer receber o resumo semanal? Responda *SIM* ou *NÃO*.',

  doneOptIn:
    'Combinado! 📊 Você vai receber o resumo toda semana.\n\n' +
    'Agora é só me mandar seus gastos e receitas quando quiser. Digite *ajuda* para ver exemplos.',

  doneOptOut:
    'Tudo bem, sem resumo semanal. Você pode mudar isso quando quiser.\n\n' +
    'Agora é só me mandar seus gastos e receitas quando quiser. Digite *ajuda* para ver exemplos.',
};

export const HELP_TEXT =
  '*Como usar* 💡\n\n' +
  '*Registrar gasto*\n' +
  '• _mercado 52,30_\n' +
  '• _uber 18 ontem_\n' +
  '• _netflix 55,90 todo dia 10_ (recorrente)\n\n' +
  '*Registrar receita*\n' +
  '• _recebi 3500 salário_\n' +
  '• _freela 800 no pix_\n\n' +
  '*Áudio, foto e extrato* (Pro)\n' +
  '• Mande um áudio falando o gasto\n' +
  '• Mande a foto do comprovante ou nota\n' +
  '• Envie o extrato do banco em OFX ou CSV\n\n' +
  '*Consultas*\n' +
  '• _últimos gastos_\n' +
  '• _gastos com mercado em novembro_\n' +
  '• _quanto gastei esse mês?_ (resumo: Pro)\n' +
  '• _relatório de novembro_ — PDF do mês (Pro; chega sozinho todo dia 1)\n\n' +
  '*Metas*\n' +
  '• _meta de 500 por mês com delivery_\n' +
  '• _como estão minhas metas?_\n\n' +
  '*Assinatura*\n' +
  '• _assinar_ — planos Pro e Família (14 dias grátis)\n' +
  '• _assinatura_ — trocar cartão, mudar de plano ou cancelar\n\n' +
  '*Família* (plano Família)\n' +
  '• _convidar_ — gera um código para chamar alguém\n' +
  '• _família_ — mostra os membros · _sair da família_\n' +
  '• _presente 150 privado_ — lançamento que só você vê\n\n' +
  '*Seus dados*\n' +
  '• _meus dados_ — envia seus dados (JSON e planilha CSV)\n' +
  '• _excluir conta_ — apaga a conta e todos os dados (pede confirmação)\n\n' +
  '*Outros*\n' +
  '• _apagar último_ — desfaz o último lançamento\n' +
  '• _parar resumo_ / _ativar resumo_ — resumo semanal de domingo\n' +
  '• _painel_ — link para ver gráficos e editar lançamentos no navegador\n' +
  '• _ajuda_ — mostra esta mensagem';
