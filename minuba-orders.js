// Henter ordrer + opslagslister fra Minuba og mapper dem til sagsstyringens rækkeformat.
// Bruges af både minuba-sync (knappen) og minuba-auto-sync (planlagt).
const { apiGet, fetchAll } = require('./minuba');

// Minubas state -> den status sagsstyringen kender fra CSV-eksporten.
// Bemærk: Minuba returnerer som standard IKKE lukkede og afviste ordrer.
const STATE_LABEL = {
  PROPOSALDRAFT: 'Kladde', PROPOSAL: 'Tilbud', ORDERDRAFT: 'Kladde',
  NEW: 'Ny', STARTED: 'Igang', DELAYED: 'Udsat',
  COMPLETED: 'Færdigmeldt', CLOSED: 'Lukket', REJECTED: 'Afvist',
};
const stateLabel = st => STATE_LABEL[String(st||'').toUpperCase().replace(/_/g, '')] || String(st||'');

// ISO 8601 -> "DD/MM/YYYY HH:MM" i dansk tid (formatet sagsstyringen allerede forstår)
const dkFmt = new Intl.DateTimeFormat('da-DK', {
  timeZone: 'Europe/Copenhagen', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hour12: false,
});
function fmtDK(iso){
  if(!iso) return null;
  const d = new Date(iso);
  if(isNaN(d.getTime())) return null;
  const p = Object.fromEntries(dkFmt.formatToParts(d).map(x => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

// Id'er sammenlignes uden store/små bogstaver og tuborgklammer (Minuba er ikke ens på tværs af lister)
const norm = id => String(id || '').toLowerCase().replace(/[{}\s]/g, '');
const byId = list => Object.fromEntries((list||[]).map(x => [norm(x.id), x]));
const txt  = v => (v === undefined || v === null) ? '' : String(v).trim();
const userName = u => !u ? '' : (txt(u.initials) || txt(u.name) || txt(u.fullName) || (txt(u.firstName) + ' ' + txt(u.lastName)).trim() || txt(u.userName));
const respId   = o => o.responsibleUserId || o.responsibleId || o.userId || (o.responsibleUser && o.responsibleUser.id) || '';

// Henter alle lister. Giver forAllUsers=true en tom liste, prøves uden.
async function fetchLists(token){
  let [orders, clients, addresses, users, departments, orderTypes] = await Promise.all([
    fetchAll('/1/Order',     { forAllUsers: 'true' }, token),
    fetchAll('/1/Client',    {}, token),
    fetchAll('/1/Address',   { includeDeleted: 'true' }, token),
    fetchAll('/1/User',      { includeDeleted: 'true' }, token),
    fetchAll('/1/Department',{}, token),
    fetchAll('/1/OrderType', {}, token),
  ]);
  let fallback = false;
  if(!orders.entities.length){
    let plain = { entities: [], totalCount: 0 };
    try { plain = await fetchAll('/1/Order', {}, token); } catch(e){}
    if(plain.entities.length){ orders = plain; fallback = true; }
  }
  return { orders, clients, addresses, users, departments, orderTypes, fallback };
}

// Fejlfinding når Minuba giver 0 ordrer: vis hvad Minuba rent faktisk svarer
async function zeroOrdersError(L, token){
  const dbg = async q => {
    try {
      const d = await apiGet('/1/Order', q, token);
      return 'totalCount=' + d.totalCount + ', nøgler=' + Object.keys(d).join('/') + ', svar=' + JSON.stringify(d).slice(0, 300);
    } catch(e){ return 'fejl: ' + String(e.message).slice(0, 250); }
  };
  const [a1, a2] = await Promise.all([dbg({ limit: 5, start: 0 }), dbg({ limit: 5, start: 0, forAllUsers: 'true' })]);
  return new Error('Minuba returnerede 0 ordrer. Kunder: ' + L.clients.totalCount + ', brugere: ' + L.users.totalCount +
    '. [A] ' + a1 + ' [B] ' + a2);
}

function mapOrders(L){
  const C = byId(L.clients.entities), A = byId(L.addresses.entities), U = byId(L.users.entities),
        D = byId(L.departments.entities), T = byId(L.orderTypes.entities);
  const E = L.orders.entities;

  const mapped = E.map(o => {
    const client = o.client || C[norm(o.clientId)] || {};
    const addr   = o.deliveryAddress || A[norm(o.deliveryAddressId)] || o.contactAddress || A[norm(o.contactAddressId)] || {};
    return {
      ordrenummer:           txt(o.orderNumber),
      kundenummer:           txt(client.clientNumber),
      kundenavn:             txt(client.name),
      adresse:               txt(addr.streetAddress) || null,
      postnr:                txt(addr.postCode) || null,
      by:                    txt(addr.city) || null,
      ordreoverskrift:       txt(o.name),
      ordretype:             txt((T[norm(o.orderTypeId)]||{}).name),
      ansvarlig_medarbejder: userName(U[norm(respId(o))]),
      afdeling:              txt((D[norm(o.departmentId)]||{}).name),
      ordrestatus:           stateLabel(o.state),
      oprettet_dato:         fmtDK(o.created),
      // opfoelgningsnote udelades bevidst: Minubas API returnerer den ikke, så den eksisterende værdi bevares
    };
  }).filter(o => o.ordrenummer);

  if(!mapped.length) throw new Error('Ingen ordrer kunne læses (mangler orderNumber?). Felter på første ordre: ' + Object.keys(E[0] || {}).join(', '));

  const stats = {
    withResponsible: E.filter(o => respId(o)).length,
    matchedUsers:    E.filter(o => U[norm(respId(o))]).length,
    userKeys:        Object.keys(L.users.entities[0] || {}).join(','),
    sampleRespId:    String((E.find(o => respId(o)) || {}).responsibleUserId || '').slice(0, 40),
    sampleUserId:    String((L.users.entities[0] || {}).id || '').slice(0, 40),
    matchedClients:  E.filter(o => C[norm(o.clientId)]).length,
    noAddress:       mapped.filter(o => !o.adresse).length,
    noClient:        mapped.filter(o => !o.kundenavn).length,
  };
  return {
    orders: mapped, total: mapped.length, raw_count: E.length,
    distinct_users: new Set(E.map(respId).filter(Boolean)).size,
    fallback: L.fallback, stats,
  };
}

async function loadMappedOrders(token){
  const L = await fetchLists(token);
  if(!L.orders.entities.length) throw await zeroOrdersError(L, token);
  return mapOrders(L);
}

module.exports = { fetchLists, mapOrders, loadMappedOrders };
