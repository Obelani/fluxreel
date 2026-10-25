const fsp = require('fs').promises;
const path = require('path');

const TRANSITIONS = ['fade', 'dissolve', 'slideleft', 'slideright'];

// Slideshow de imagens estáticas com transição entre elas, montado em
// PEDAÇOS pequenos em vez de um único filter_complex com uma cadeia de
// `xfade` ligando todas as cenas. A cadeia única mantinha frames de TODAS as
// cenas em memória ao mesmo tempo (1080x1920 a 30fps) e estourava a memória
// da function da Vercel (~1,5 GB já com 11 cenas), além de demorar demais.
//
// Aqui cada pedaço é um ffmpeg curto e independente:
//   - imagem i pré-redimensionada uma única vez;
//   - "parado" da cena i (imagem fixa);
//   - "transição" i -> i+1 (0,5s de xfade entre as duas imagens);
// e no fim os pedaços são listados pra um `concat` que o render principal lê
// como uma entrada de vídeo só (onde a legenda é queimada e o áudio entra).
//
// Linha do tempo (igual à da versão anterior): a transição i -> i+1 começa
// no fim da cena i e entra T segundos na cena i+1; por isso cada cena (menos
// a primeira) tem T a menos de "parado". A soma dos pedaços = soma das
// durações de cena = duração da narração.
async function buildSlideshowList(workDir, imagePaths, sceneDurations, width, height, runFfmpeg, T) {
  const n = imagePaths.length;
  const fitFilter = 'scale=' + width + ':' + height + ':force_original_aspect_ratio=increase,crop=' + width + ':' + height + ',setsar=1';
  // Pedaços intermediários: rápidos de codificar e quase sem perda (o
  // encode final é que define o tamanho/qualidade do arquivo entregue).
  const segEncode = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p', '-r', '30', '-g', '30', '-threads', '2', '-an'];

  // 1) Cada imagem vira um JPG já no tamanho final (um ffmpeg por imagem,
  // em lotes de 3 pra não passar do limite de CPU/memória).
  const fitted = imagePaths.map(function (p, i) { return path.join(workDir, 'fit' + i + '.jpg'); });
  await runLimited(imagePaths.map(function (p, i) {
    return function () { return runFfmpeg(['-y', '-i', p, '-vf', fitFilter, '-q:v', '2', fitted[i]]); };
  }), 3);

  // 2) Monta os pedaços (parado + transição), em lotes de 2.
  const jobs = [];
  const segPaths = [];
  for (let i = 0; i < n; i++) {
    const still = Math.max(sceneDurations[i] - (i > 0 ? T : 0), 0.1);
    const stillPath = path.join(workDir, 'seg' + String(i * 2).padStart(3, '0') + '.mp4');
    segPaths.push(stillPath);
    jobs.push(function () {
      return runFfmpeg(['-y', '-framerate', '1', '-loop', '1', '-t', still.toFixed(3), '-i', fitted[i], '-vf', 'fps=30,format=yuv420p'].concat(segEncode, [stillPath]));
    });

    if (i < n - 1) {
      const transPath = path.join(workDir, 'seg' + String(i * 2 + 1).padStart(3, '0') + '.mp4');
      const transition = TRANSITIONS[i % TRANSITIONS.length];
      segPaths.push(transPath);
      jobs.push(function () {
        return runFfmpeg([
          '-y',
          '-framerate', '30', '-loop', '1', '-t', T.toFixed(3), '-i', fitted[i],
          '-framerate', '30', '-loop', '1', '-t', T.toFixed(3), '-i', fitted[i + 1],
          '-filter_complex', '[0:v]format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]xfade=transition=' + transition + ':duration=' + T + ':offset=0[v]',
          '-map', '[v]',
        ].concat(segEncode, [transPath]));
      });
    }
  }
  await runLimited(jobs, 2);

  const listPath = path.join(workDir, 'segments.txt');
  await fsp.writeFile(listPath, segPaths.map(function (p) { return "file '" + p.replace(/\\/g, '/') + "'"; }).join('\n') + '\n');
  return listPath;
}

// Roda as tarefas (funções que devolvem Promise) com no máximo `limit` ao
// mesmo tempo; falha rápido se alguma falhar.
async function runLimited(tasks, limit) {
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const task = tasks[next++];
      await task();
    }
  }
  await Promise.all(new Array(Math.min(limit, tasks.length)).fill(0).map(worker));
}

module.exports = { buildSlideshowList, TRANSITIONS };
