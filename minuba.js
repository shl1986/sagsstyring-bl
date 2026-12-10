// Fælles hjælpefunktioner til Minuba OAuth2 (Authorization Code Flow).
// Bruges af minuba-connect, minuba-callback og minuba-sync.
const crypto = require('crypto');

const AUTH_BASE    = 'https://auth.minuba.dk/oauth2';
const API_BASE     = 'https://app.minuba.dk/api';
// Administrator er nødvendig for at hente ordrer for ALLE brugere (forAllUsers). ReadOnly gør forbindelsen skrivebeskyttet.
const SCOPE        = 'Administrator ReadOnly';
const REDIRECT_URI = 'https://iva-bl.netlify.app/.netlify/functions/minuba-callback';
const SUPA_URL     = process.env.SUPABASE_URL || 'https://eybaeyemhnobxghxmtgx.supabase.co';
const SUPA_ANON    = process.env.SUPABASE_ANON_KEY;
const SUPA_SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;

function clientCreds(){
  const id = process.env.MINUBA_CLIENT_ID;
  const secret = process.env.MINUBA_CLIENT_SECRET;
  if(!id || !secret) throw new Error('MINUBA_CLIENT_ID / MINUBA_CLIENT_SECRET mangler');
  return { id, secret };
}

// ── State (CSRF-beskyttelse). Signeret, fordi cookies ikke følger med
//    en cross-site form_post tilbage fra Minuba. ───────────────────────────
function makeState(){
  const { secret } = clientCreds();
  const body = Date.now() + '.' + crypto.randomBytes(12).toString('hex');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');
  return body + '.' + sig;
}
function checkState(state){
  try {
    const { secret } = clientCreds();
    const [ts, nonce, sig] = String(state||'').split('.');
    if(!ts || !nonce || !sig) return false;
    const expected = crypto.createHmac('sha256', secret).update(ts + '.' + nonce).digest('hex');
    const a = Buffer.from(sig), b = Buffer.from(expected);
    if(a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    return Date.now() - Number(ts) < 15 * 60 * 1000; // maks 15 min gammel
  } catch(e){ return false; }
}

function authorizeUrl(){
  const { id } = clientCreds();
  const p = new URLSearchParams({
    client_id: id,
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    state: makeState(),
    response_type: 'code',
    response_mode: 'form_post',
  });
  return AUTH_BASE + '/authorize?' + p.toString();
}

// ── Token-kald mod Minuba ───────────────────────────────────────────────
async function tokenRequest(params){
  const { id, secret } = clientCreds();
  const basic = Buffer.from(id + ':' + secret).toString('base64');
  const res = await fetch(AUTH_BASE + '/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': 'Basic ' + basic,
    },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch(e){ data = {}; }
  if(!res.ok || !data.access_token){
    // Log aldrig tokens/secret – kun status og Minubas fejlbeskrivelse
    throw new Error('Minuba token fejl ' + res.status + ': ' + (data.error_description || data.error || text.slice(0,200)));
  }
  return data;
}
const exchangeCode = code => tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI });
const refresh      = rt   => tokenRequest({ grant_type: 'refresh_token', refresh_token: rt });

// ── Token-lager i Supabase (tabel minuba_tokens, kun service_role) ──────
function sbHeaders(extra){
  if(!SUPA_SERVICE) throw new Error('SUPABASE_SERVICE_ROLE_KEY mangler');
  return { apikey: SUPA_SERVICE, Authorization: 'Bearer ' + SUPA_SERVICE, 'Content-Type': 'application/json', ...(extra||{}) };
}
async function saveTokens(t, previousRefresh){
  const row = {
    id: 1,
    access_token: t.access_token,
    refresh_token: t.refresh_token || previousRefresh, // behold den gamle hvis der ikke kommer en ny
    scope: t.scope || SCOPE,
    expires_at: new Date(Date.now() + (Number(t.expires_in)||3600) * 1000).toISOString(),
    updated_at: new Date().toISOString(),
  };
  const res = await fetch(SUPA_URL + '/rest/v1/minuba_tokens?on_conflict=id', {
    method: 'POST',
    headers: sbHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
    body: JSON.stringify(row),
  });
  if(!res.ok) throw new Error('Kunne ikke gemme token: ' + res.status + ' ' + (await res.text()).slice(0,200));
  return row;
}
async function loadTokens(){
  const res = await fetch(SUPA_URL + '/rest/v1/minuba_tokens?id=eq.1&select=*', { headers: sbHeaders() });
  if(!res.ok) throw new Error('Kunne ikke læse token: ' + res.status);
  const rows = await res.json();
  return rows[0] || null;
}

// Giver et gyldigt access token (fornyer automatisk via refresh token)
async function getAccessToken(){
  const row = await loadTokens();
  if(!row || !row.refresh_token) throw new Error('Minuba er ikke forbundet endnu – tryk "Forbind til Minuba"');
  if(row.access_token && new Date(row.expires_at).getTime() > Date.now() + 60 * 1000) return row.access_token;
  const t = await refresh(row.refresh_token);
  await saveTokens(t, row.refresh_token);
  return t.access_token;
}

// ── Kald til Minuba API (paginering: limit maks 1000 + start, totalCount i svaret) ──
async function apiGet(path, query, token){
  const res = await fetch(API_BASE + path + '?' + new URLSearchParams(query).toString(), {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
  });
  const text = await res.text();
  if(!res.ok) throw new Error('Minuba API ' + path + ' ' + res.status + ': ' + text.slice(0, 300));
  let data; try { data = JSON.parse(text); } catch(e){ throw new Error('Minuba API ' + path + ': ugyldigt svar'); }
  if(String(data.success).toLowerCase() === 'false') throw new Error('Minuba API ' + path + ' fejl: ' + JSON.stringify(data.errors || data.message));
  return data;
}

// Minuba lægger listen under forskellige nøgler (fx "orders", "clients"), ikke altid "entities".
function listOf(d){
  if(Array.isArray(d.entities)) return d.entities;
  for(const k of Object.keys(d)){
    if(k !== 'errors' && Array.isArray(d[k])) return d[k];
  }
  return [];
}

// Henter alle sider. Første kald giver totalCount, resten hentes 4 ad gangen.
async function fetchAll(path, query, token){
  const limit = 1000;
  const first = await apiGet(path, { ...(query||{}), limit, start: 0 }, token);
  let all = listOf(first);
  const total = typeof first.totalCount === 'number' ? first.totalCount : all.length;
  const starts = [];
  for(let st = limit; st < total; st += limit) starts.push(st);
  for(let i = 0; i < starts.length; i += 4){
    const pages = await Promise.all(starts.slice(i, i + 4).map(st => apiGet(path, { ...(query||{}), limit, start: st }, token)));
    pages.forEach(pg => { all = all.concat(listOf(pg)); });
  }
  return { entities: all, totalCount: total };
}

// ── Er kalderen logget ind i sagsstyringen? ─────────────────────────────
async function requireUser(authHeader){
  const token = String(authHeader||'').replace(/^Bearer\s+/i, '');
  if(!token) return null;
  const u = await fetch(SUPA_URL + '/auth/v1/user', { headers: { apikey: SUPA_ANON, Authorization: 'Bearer ' + token } });
  if(!u.ok) return null;
  return await u.json();
}

// ── Kun admin i sagsstyringen må starte forbindelsen ────────────────────
async function requireAdmin(authHeader){
  const token = String(authHeader||'').replace(/^Bearer\s+/i, '');
  if(!token) return false;
  const u = await fetch(SUPA_URL + '/auth/v1/user', { headers: { apikey: SUPA_ANON, Authorization: 'Bearer ' + token } });
  if(!u.ok) return false;
  const user = await u.json();
  const p = await fetch(SUPA_URL + '/rest/v1/profiles?id=eq.' + encodeURIComponent(user.id) + '&select=role', { headers: sbHeaders() });
  if(!p.ok) return false;
  const rows = await p.json();
  return rows[0] && rows[0].role === 'admin';
}

module.exports = { REDIRECT_URI, SCOPE, SUPA_URL, sbHeaders, authorizeUrl, checkState, exchangeCode, saveTokens, getAccessToken, apiGet, fetchAll, requireUser, requireAdmin };
