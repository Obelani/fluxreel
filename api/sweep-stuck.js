const { redact } = require('./_lib/secrets');
const { getSupabaseAdmin } = require('./_lib/supabaseAdmin');
const { markVideoFailed } = require('./_lib/pipelineStage');

// Vídeos que ficam parados numa etapa do pipeline por mais tempo do que
// qualquer etapa leva (function morta por tempo/memória, fila perdida...)
// nunca chegam no `catch` e deixavam a tela do cliente girando pra sempre,
// com o crédito já gasto. Esta rotina (Vercel Cron, a cada 5 min) dá o vídeo
// como falho e devolve o crédito — markVideoFailed só devolve uma vez.
const STUCK_AFTER_MINUTES = 12;
const IN_PROGRESS = ['queued', 'script', 'images', 'narration', 'captions', 'rendering'];

module.exports = async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== 'Bearer ' + secret) {
    res.status(401).json({ error: 'Não autorizado' });
    return;
  }

  try {
    const supabase = getSupabaseAdmin();
    const cutoff = new Date(Date.now() - STUCK_AFTER_MINUTES * 60 * 1000).toISOString();
    const { data: stuck, error } = await supabase
      .from('videos')
      .select('id, status')
      .in('status', IN_PROGRESS)
      .lt('updated_at', cutoff)
      .limit(50);
    if (error) throw error;

    for (const video of stuck || []) {
      await markVideoFailed(
        supabase,
        video.id,
        'A geração demorou mais do que o esperado e foi cancelada (etapa: ' + video.status + '). Seu crédito foi devolvido — tente gerar de novo.'
      );
    }

    res.status(200).json({ ok: true, failed: (stuck || []).length });
  } catch (err) {
    console.error('[sweep-stuck] Falha:', err);
    console.error('[sweep-stuck]', redact(err));
    res.status(500).json({ error: 'Falha inesperada no servidor. Tente novamente.' });
  }
};
