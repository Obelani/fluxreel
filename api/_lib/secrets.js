// Segredos e mensagens de erro. Regra: nada que venha de uma exceção interna
// vai para o banco que o utilizador lê nem para a resposta da API; o detalhe
// fica só no log do servidor, já mascarado.
const SECRET_NAME = /(_KEY|_TOKEN|_SECRET)$/;

// Chaves de API não têm espaços nem caracteres invisíveis: limpa o que tenha
// entrado por engano no copiar/colar (quebra de linha, espaço, BOM).
function secret(name) {
  return String(process.env[name] || '').replace(/[^\x21-\x7E]/g, '');
}

function redact(input) {
  let text = String((input && (input.stack || input.message)) || input);
  Object.keys(process.env).forEach(function (name) {
    if (!SECRET_NAME.test(name)) return;
    [process.env[name], secret(name)].concat(String(process.env[name]).split(/\s+/)).forEach(function (value) {
      if (value && value.length >= 8) text = text.split(value).join('[segredo]');
    });
  });
  return text
    .replace(/\b(Key|Bearer|Basic)\s+[^\s"']{8,}/g, '$1 [segredo]')
    .replace(/\b(sk|rk|whsec|gsk)[-_][A-Za-z0-9_\-]{8,}/g, '[segredo]')
    .replace(/(is an invalid header value|invalid header value)/g, '$1')
    .replace(/"[^"]*"(?= is an invalid header value)/g, '"[segredo]"');
}

module.exports = { secret, redact };
