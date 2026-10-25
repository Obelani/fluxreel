const crypto = require('crypto');
const { getSupabaseAdmin } = require('./supabaseAdmin');

// Edição de cadastro pelo painel admin (aba Usuários): ajustar saldo, trocar
// e-mail, mudar status da assinatura e excluir. Chamado SÓ por api/admin.js,
// depois de confirmar que quem pediu é o admin.
const SUB_STATUSES = ['active', 'trialing', 'canceled', 'past_due', 'paused'];
const PLAN_IDS = ['inicial', 'diario', 'pro'];
const MAX_CREDIT_ADJUST = 10000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body || '{}'); } catch (e) { return {}; }
}

// Apaga do Storage os arquivos gerados pelo usuário (narração + vídeo final).
// Melhor esforço: arquivo órfão não impede a exclusão do cadastro.
async function removeUserFiles(supabase, userId) {
  try {
    const { data: videos } = await supabase.from('videos').select('id').eq('user_id', userId).limit(5000);
    const paths = [];
    (videos || []).forEach(function (v) { paths.push('videos/' + v.id + '.mp4', 'narration/' + v.id + '.mp3'); });
    for (let i = 0; i < paths.length; i += 100) {
      await supabase.storage.from('media').remove(paths.slice(i, i + 100));
    }
  } catch (err) {
    console.error('[admin] Falha ao limpar arquivos do usuário', userId, err.message);
  }
}

async function handleUserAction(req, res, adminUser, adminEmail) {
  const body = parseBody(req);
  const action = body.action;
  const userId = typeof body.userId === 'string' ? body.userId : '';
  if (!/^[0-9a-f-]{36}$/i.test(userId)) {
    res.status(400).json({ error: 'userId inválido' });
    return;
  }

  const supabase = getSupabaseAdmin();
  const { data: target, error: targetError } = await supabase.auth.admin.getUserById(userId);
  if (targetError || !target || !target.user) {
    res.status(404).json({ error: 'Usuário não encontrado' });
    return;
  }
  const targetEmail = (target.user.email || '').toLowerCase();
  const isAdminAccount = userId === adminUser.id || targetEmail === adminEmail;

  if (action === 'adjust_credits') {
    const amount = parseInt(body.amount, 10);
    if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > MAX_CREDIT_ADJUST) {
      res.status(400).json({ error: 'Informe uma quantidade de créditos diferente de 0 (até ' + MAX_CREDIT_ADJUST + ').' });
      return;
    }
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 120) : '';
    const reason = 'admin: ' + (amount > 0 ? 'crédito' : 'débito') + ' manual' + (note ? ' — ' + note : '');
    const eventId = 'admin:' + crypto.randomUUID();
    const { data, error } = await supabase.rpc('admin_adjust_credits', { p_user_id: userId, p_delta: amount, p_reason: reason, p_event_id: eventId });
    if (error) throw error;
    console.log('[admin] Créditos', amount, 'para', targetEmail, '-> saldo', data);
    res.status(200).json({ ok: true, credits: data });
    return;
  }

  if (action === 'change_email') {
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!EMAIL_RE.test(email)) {
      res.status(400).json({ error: 'E-mail inválido' });
      return;
    }
    if (isAdminAccount) {
      res.status(400).json({ error: 'O e-mail da conta admin não pode ser trocado por aqui.' });
      return;
    }
    const { error } = await supabase.auth.admin.updateUserById(userId, { email: email, email_confirm: true });
    if (error) {
      res.status(400).json({ error: /already|registered|exists/i.test(error.message) ? 'Já existe outro cadastro com esse e-mail.' : error.message });
      return;
    }
    console.log('[admin] E-mail trocado:', targetEmail, '->', email);
    res.status(200).json({ ok: true, email: email });
    return;
  }

  if (action === 'set_subscription') {
    // status 'none' remove a assinatura registrada. Isso só mexe no registro
    // do app (acesso/créditos); a cobrança na Cakto continua como está.
    const status = body.status;
    if (status === 'none') {
      const { error } = await supabase.from('subscriptions').delete().eq('user_id', userId);
      if (error) throw error;
      console.log('[admin] Assinatura removida de', targetEmail);
      res.status(200).json({ ok: true, subscription: null });
      return;
    }
    if (SUB_STATUSES.indexOf(status) === -1) {
      res.status(400).json({ error: 'Status inválido' });
      return;
    }
    const { data: existing, error: exError } = await supabase.from('subscriptions').select('user_id, plan_id').eq('user_id', userId).maybeSingle();
    if (exError) throw exError;
    const planId = body.planId || (existing && existing.plan_id);
    if (PLAN_IDS.indexOf(planId) === -1) {
      res.status(400).json({ error: 'Escolha o plano.' });
      return;
    }
    if (existing) {
      const { error } = await supabase.from('subscriptions').update({ status: status, plan_id: planId, updated_at: new Date().toISOString() }).eq('user_id', userId);
      if (error) throw error;
    } else {
      const { error } = await supabase.from('subscriptions').insert({
        user_id: userId,
        provider: 'manual',
        external_subscription_id: 'manual:' + userId,
        stripe_customer_id: null,
        stripe_subscription_id: null,
        plan_id: planId,
        billing_cycle: 'monthly',
        quantity: 1,
        status: status,
        current_period_end: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      });
      if (error) throw error;
    }
    console.log('[admin] Assinatura de', targetEmail, '->', planId, status);
    res.status(200).json({ ok: true, subscription: { planId: planId, status: status } });
    return;
  }

  if (action === 'delete_user') {
    if (isAdminAccount) {
      res.status(400).json({ error: 'A conta admin não pode ser excluída.' });
      return;
    }
    // Confirmação extra no servidor: precisa digitar o e-mail exato.
    if (typeof body.confirmEmail !== 'string' || body.confirmEmail.trim().toLowerCase() !== targetEmail) {
      res.status(400).json({ error: 'Confirmação de e-mail não confere.' });
      return;
    }
    await removeUserFiles(supabase, userId);
    const { error } = await supabase.rpc('admin_delete_user', { p_user_id: userId });
    if (error) throw error;
    console.log('[admin] Cadastro excluído:', targetEmail, userId);
    res.status(200).json({ ok: true });
    return;
  }

  res.status(400).json({ error: 'Ação desconhecida' });
}

module.exports = { handleUserAction };
