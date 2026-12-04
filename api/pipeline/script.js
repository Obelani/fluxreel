const { secret } = require('../_lib/secrets');
const Anthropic = require('@anthropic-ai/sdk');
const { getSupabaseAdmin } = require('../_lib/supabaseAdmin');
const { readVerifiedQstashPayload, markVideoFailed } = require('../_lib/pipelineStage');
const { publishNextStep } = require('../_lib/qstash');
const { SCENE_COUNT_BY_DURATION, WORD_BUDGET_BY_DURATION } = require('../_lib/pipelineConfig');

// Precisa do corpo bruto pra verificar a assinatura do QStash.
module.exports.config = { api: { bodyParser: false } };

// Etapa 1 do pipeline: gera o roteiro (cena a cena) com Claude. Ao terminar,
// entrega a próxima etapa (imagens) pro QStash.
module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).end();
    return;
  }

  const supabase = getSupabaseAdmin();
  let payload;
  try {
    payload = await readVerifiedQstashPayload(req);
  } catch (err) {
    console.error('[pipeline/script] Payload/assinatura inválida:', err.message);
    res.status(401).end();
    return;
  }

  const videoId = payload.video_id;

  try {
    const { data: video, error: videoError } = await supabase
      .from('videos')
      .select('*, series:series_id(*)')
      .eq('id', videoId)
      .single();
    if (videoError) throw videoError;

    await supabase.from('videos').update({ status: 'script', updated_at: new Date().toISOString() }).eq('id', videoId);

    const series = video.series;
    const sceneCount = SCENE_COUNT_BY_DURATION[series.duration_bucket] || 8;
    const wordBudget = WORD_BUDGET_BY_DURATION[series.duration_bucket] || [60, 88];

    // Outros vídeos já gerados nessa série — evita que o Claude converja
    // sempre pros mesmos temas "óbvios" do nicho quando o prompt é quase
    // idêntico a cada chamada (mesmo nicho, mesma instrução). Manda título
    // + um resumo da primeira cena de cada um, não só o título — dois
    // vídeos podem ter títulos diferentes e ainda serem sobre o mesmo
    // assunto, então só o título é um sinal fraco demais pra evitar repetir.
    const { data: priorVideos } = await supabase
      .from('videos')
      .select('script')
      .eq('series_id', series.id)
      .neq('id', videoId)
      .not('script', 'is', null)
      .order('created_at', { ascending: false })
      .limit(20);
    const usedThemes = (priorVideos || [])
      .map(function (v) {
        const s = v.script;
        if (!s || !s.title) return null;
        const firstNarration = (s.scenes && s.scenes[0] && s.scenes[0].narration) || '';
        const snippet = firstNarration.split(/\s+/).slice(0, 18).join(' ');
        return '"' + s.title + '"' + (snippet ? ' (' + snippet + (firstNarration.split(/\s+/).length > 18 ? '…' : '') + ')' : '');
      })
      .filter(Boolean);

    const scriptTool = {
      name: 'roteiro_video',
      description: 'Roteiro de um vídeo curto para redes sociais, dividido em cenas, com ficha visual fixa de personagens e universo para manter consistência entre as imagens de cada cena.',
      input_schema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Título curto e chamativo do vídeo, em português.' },
          environment: {
            type: 'string',
            description: 'Descrição FIXA do universo/ambiente da história, em inglês, para o gerador de imagens: época/período, arquitetura, clima, objetos recorrentes, iluminação predominante. Essa mesma descrição é reaproveitada literalmente em todas as cenas — pense nela antes de escrever as cenas, não depois.',
          },
          characters: {
            type: 'array',
            description: 'Ficha visual fixa de cada personagem recorrente da história (pode ser vazio se não houver nenhum personagem fixo, ex.: vídeo de curiosidades sem protagonista). Gerada UMA VEZ aqui — nunca é reconstruída cena a cena.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Identificador curto do personagem (ex.: "hero", "old_fisherman"), usado pra referenciá-lo em cada cena.' },
                description: {
                  type: 'string',
                  description: 'Ficha visual completa, em inglês, para o gerador de imagens: sexo/apresentação, idade aparente, origem/espécie, formato do rosto, cor da pele, cor dos olhos, cor e formato do cabelo, altura e constituição corporal, roupa completa, calçados, acessórios, características únicas, paleta de cores — adaptada ao estilo visual escolhido.',
                },
              },
              required: ['id', 'description'],
            },
          },
          scenes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                role: {
                  type: 'string',
                  enum: ['gancho', 'desenvolvimento', 'conclusao'],
                  description: 'Papel dessa cena na história: "gancho" (só a 1ª cena), "desenvolvimento" (cenas do meio) ou "conclusao" (só a(s) última(s) cena(s) — precisa fechar a história de vez).',
                },
                narration: { type: 'string', description: 'Texto narrado nessa cena, em português do Brasil, 1 a 3 frases. Na(s) cena(s) com role="conclusao", use um tom perceptivelmente mais pausado/reflexivo/conclusivo (frase mais curta, pontuação que sinalize fechamento) — diferente do ritmo do resto do vídeo.' },
                visual: { type: 'string', description: 'Descrição em inglês do que ACONTECE nessa cena especificamente (ação, pose, expressão, enquadramento) — não repita a ficha visual dos personagens nem a descrição do universo aqui, isso já vem de "characters" e "environment".' },
                charactersInScene: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'IDs (do array "characters" acima) dos personagens presentes nessa cena especificamente. Array vazio se nenhum personagem fixo aparecer nela.',
                },
              },
              required: ['role', 'narration', 'visual', 'charactersInScene'],
            },
          },
        },
        required: ['title', 'environment', 'characters', 'scenes'],
      },
    };

    // Tema desse vídeo específico: o que o usuário digitou na hora de
    // clicar em "Gerar vídeo" (dashboard) tem prioridade sobre o nicho
    // padrão da série — permite pedir um tema pontual sem mexer na série.
    const nicheForPrompt = (video.custom_prompt && video.custom_prompt.trim()) || series.niche;

    const promptParts = [
      // Orçamento de palavras logo no início — é a instrução mais violada
      // na prática (vídeos saindo bem mais longos que a duração escolhida),
      // por isso vem antes de tudo, não enterrada no fim do prompt.
      'LIMITE MAIS IMPORTANTE DESTE ROTEIRO: o total de palavras narradas (somando TODAS as cenas) precisa ficar entre ' + wordBudget[0] + ' e ' + wordBudget[1] + ' palavras — esse é o orçamento pra bater com a duração de vídeo escolhida pelo usuário. Isso é mais importante que detalhar a história — se precisar escolher, prefira uma história mais simples e dentro do limite do que uma história rica que estoura o limite.',
    ];
    if (usedThemes.length) {
      promptParts.push(
        'NÃO REPITA UM TEMA JÁ USADO: essa série já publicou os vídeos abaixo (título + resumo do começo). O roteiro novo precisa ser sobre um fato, história, mistério, personagem ou curiosidade DIFERENTE de todos eles — não só um título diferente pro mesmo assunto, o CONTEÚDO em si precisa ser outro. Se o nicho for amplo, escolha deliberadamente um ângulo ainda não coberto. Vídeos já publicados: ' +
        usedThemes.join(' | ') + '.'
      );
    }
    promptParts.push(
      'Escreva o roteiro de um vídeo curto e viral para redes sociais (estilo TikTok/Reels/Shorts).',
      // nicheForPrompt costuma vir como frase completa (preset com descrição
      // rica, texto livre do "Personalizado" no wizard, ou o tema específico
      // pedido pra esse vídeo) — não força mais um "." no final, pra não
      // duplicar pontuação.
      'Nicho/tema deste vídeo: ' + nicheForPrompt.trim().replace(/[.!?]+$/, '') + '.',
      'Idioma da narração: português do Brasil.',
      'Divida em exatamente ' + sceneCount + ' cenas.',
      'Cada cena tem uma narração curta (1 a 3 frases) que prende a atenção, e uma descrição visual em inglês para gerar a imagem daquela cena.',
      'A primeira cena precisa ser um gancho forte que prenda a atenção nos primeiros segundos.',
      'As ' + sceneCount + ' cenas juntas formam uma história COMPLETA, com começo, meio e fim — planeje o arco inteiro antes de escrever, distribuindo o desenvolvimento e a conclusão dentro desse número exato de cenas E dentro do orçamento de palavras acima.',
      'A última cena precisa fechar a história com uma conclusão clara (revelação, resolução, virada ou reflexão final) — nunca termine de forma abrupta, incompleta ou como se faltasse continuação.',
      'Marque o papel de cada cena no campo "role" (gancho/desenvolvimento/conclusao) — pense no arco completo ANTES de escrever a narração de cada uma. A narração da(s) cena(s) de conclusão precisa soar diferente do resto: tom mais pausado e reflexivo, frase mais curta, pontuação que sinalize o fechamento — como se a voz estivesse desacelerando pra encerrar, não continuando no mesmo ritmo do meio da história.',
      'CONSISTÊNCIA VISUAL: antes de escrever as cenas, defina em "environment" o universo/ambiente fixo da história (época, arquitetura, clima, iluminação) e em "characters" a ficha visual completa de cada personagem recorrente (se houver) — os dois em inglês, pro gerador de imagens. Em cada cena, "visual" descreve só a ação daquela cena específica (não repita a ficha dos personagens nem do universo lá), e "charactersInScene" lista os IDs de quem aparece nela. Isso é montado automaticamente no prompt de imagem de cada cena — a ficha do personagem não pode mudar entre cenas.'
    );
    const prompt = promptParts.join(' ');

    const anthropic = new Anthropic({ apiKey: secret('ANTHROPIC_API_KEY') });

    async function callClaudeForScript(messages) {
      const claudeResponse = await anthropic.messages.create({
        model: 'claude-sonnet-5',
        // Subiu de 2048: o schema agora inclui a ficha de personagens +
        // descrição de universo, então o JSON de saída ficou bem maior,
        // principalmente em vídeos de 30-50s (8 cenas).
        max_tokens: 4096,
        tools: [scriptTool],
        tool_choice: { type: 'tool', name: 'roteiro_video' },
        messages: messages,
      });
      const claudeToolUse = claudeResponse.content.find(function (block) { return block.type === 'tool_use'; });
      if (!claudeToolUse) throw new Error('Claude não retornou o roteiro no formato esperado');
      return { response: claudeResponse, toolUse: claudeToolUse };
    }

    function countNarrationWords(data) {
      const text = data.scenes.map(function (s) { return s.narration || ''; }).join(' ');
      return text.trim().split(/\s+/).filter(Boolean).length;
    }

    let messages = [{ role: 'user', content: prompt }];
    let attempt = await callClaudeForScript(messages);
    let scriptData = attempt.toolUse.input;
    if (!scriptData.scenes || !scriptData.scenes.length) throw new Error('Roteiro veio sem cenas');

    // Validação real (não só a instrução) — se estourou o orçamento de
    // palavras, pede pro PRÓPRIO Claude reescrever mais enxuto (ele entende
    // a história inteira e consegue cortar sem perder a conexão entre as
    // cenas, diferente de um corte mecânico nosso). Só 1 tentativa extra —
    // se ainda estourar depois, segue com o que veio e só registra o aviso.
    const wordCount = countNarrationWords(scriptData);
    if (wordCount > wordBudget[1]) {
      console.warn('[pipeline/script] Roteiro do vídeo', videoId, 'veio com', wordCount, 'palavras (limite', wordBudget[1] + ') — pedindo reescrita mais enxuta.');
      try {
        const retryMessages = messages.concat([
          { role: 'assistant', content: attempt.response.content },
          {
            role: 'user',
            content:
              'Seu roteiro ficou com ' + wordCount + ' palavras narradas no total, mas o limite era entre ' + wordBudget[0] + ' e ' + wordBudget[1] + ' palavras. ' +
              'Reescreva o roteiro completo (chame a ferramenta "roteiro_video" de novo) mais enxuto: mesmo número de cenas (' + scriptData.scenes.length + '), mesma história e mesma conclusão forte no final — só com falas mais diretas e econômicas nas cenas de desenvolvimento. Não pode passar de ' + wordBudget[1] + ' palavras no total.',
          },
        ]);
        const retryAttempt = await callClaudeForScript(retryMessages);
        const retryScriptData = retryAttempt.toolUse.input;
        if (retryScriptData.scenes && retryScriptData.scenes.length) {
          const retryWordCount = countNarrationWords(retryScriptData);
          console.warn('[pipeline/script] Reescrita do vídeo', videoId, 'ficou com', retryWordCount, 'palavras.');
          scriptData = retryScriptData;
        }
      } catch (retryErr) {
        console.error('[pipeline/script] Falha na reescrita do vídeo', videoId, '— seguindo com a primeira versão.', retryErr.message);
      }
    }

    await supabase
      .from('videos')
      .update({ script: scriptData, status: 'images', updated_at: new Date().toISOString() })
      .eq('id', videoId);

    await publishNextStep('/api/pipeline/images', { video_id: videoId });

    res.status(200).json({ ok: true });
  } catch (err) {
    await markVideoFailed(supabase, videoId, err.message);
    // 200 mesmo em erro: já tratamos (marcamos falho + devolvemos crédito),
    // não queremos que o QStash reentregue e gaste crédito de API de novo.
    res.status(200).json({ ok: false });
  }
};
