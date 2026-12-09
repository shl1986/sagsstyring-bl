// Redirect URL hos Minuba. Minuba sender brugeren hertil med en POST (response_mode=form_post)
// indeholdende code og state. Koden byttes til tokens, som gemmes på serveren.
const { checkState, exchangeCode, saveTokens } = require('../lib/minuba');

const esc = s => String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const page = (title, text, ok) => ({
  statusCode: ok ? 200 : 400,
  headers: { 'Content-Type': 'text/html; charset=utf-8' },
  body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<body style="font-family:Arial,sans-serif;max-width:480px;margin:15vh auto;padding:0 20px;text-align:center">
<h2 style="color:${ok?'#15803d':'#B81C2B'}">${esc(title)}</h2><p>${esc(text)}</p>
<p><a href="https://iva-bl.netlify.app" style="color:#B81C2B">Tilbage til sagsstyringen</a></p></body>`
});

exports.handler = async (event) => {
  try {
    let params;
    if(event.httpMethod === 'POST'){
      const raw = event.isBase64Encoded ? Buffer.from(event.body||'', 'base64').toString('utf8') : (event.body||'');
      params = new URLSearchParams(raw);
    } else if(event.httpMethod === 'GET'){
      params = new URLSearchParams(event.queryStringParameters || {});
    } else {
      return { statusCode: 405, body: 'Method not allowed' };
    }

    if(params.get('error')) return page('Forbindelsen blev afvist', 'Minuba svarede: ' + (params.get('error_description') || params.get('error')), false);
    if(!checkState(params.get('state'))) return page('Ugyldigt eller udløbet link', 'Start forbindelsen igen fra Brugerstyring.', false);
    const code = params.get('code');
    if(!code) return page('Mangler kode', 'Minuba sendte ingen autorisationskode.', false);

    const tokens = await exchangeCode(code);
    await saveTokens(tokens, null);
    return page('Minuba er forbundet', 'Sagsstyringen kan nu hente ordrer fra Minuba. Du kan lukke siden.', true);
  } catch(e){
    console.error('minuba-callback fejl:', e.message); // ingen tokens i loggen
    return page('Noget gik galt', e.message, false);
  }
};
