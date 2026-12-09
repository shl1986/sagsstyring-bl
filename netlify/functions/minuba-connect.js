// Starter forbindelsen til Minuba. Kun admins. Returnerer login-adressen hos Minuba.
const { authorizeUrl, requireAdmin } = require('../lib/minuba');

exports.handler = async (event) => {
  if(event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };
  try {
    if(!(await requireAdmin(event.headers.authorization || event.headers.Authorization))){
      return { statusCode: 403, body: JSON.stringify({ error: 'Kun administratorer kan forbinde til Minuba' }) };
    }
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: authorizeUrl() }) };
  } catch(e){
    console.error('minuba-connect fejl:', e.message);
    return { statusCode: 500, body: JSON.stringify({ error: e.message }) };
  }
};
