// Henter ordrer fra Minuba (OAuth, skrivebeskyttet) og returnerer dem i sagsstyringens format.
// Selve skrivningen til databasen sker i browseren, som før.
const { getAccessToken, apiGet, fetchAll, requireUser, requireAdmin } = require('../lib/minuba');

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
const userName = u => !u ? '' : (txt(u.initials) || txt(u.name) || txt(u.fullName) || (txt(u.firstName) + ' ' + txt(u.lastName)).trim() || txt(u.userName) || txt(u.initials));
const respId   = o => o.responsibleUserId || o.responsibleId || o.userId || (o.responsibleUser && o.responsibleUser.id) || '';

exports.handler = async (event) => {
  if(event.httpMethod !== 'POST') return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  const json = (code, obj) => ({ statusCode: code, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
  try {
    const auth = event.headers.authorization || event.headers.Authorization;
    if(!(await requireUser(auth))) return json(401, { error: 'Log ind i sagsstyringen først' });
    let body = {}; try { body = JSON.parse(event.body || '{}'); } catch(e){}

    const token = await getAccessToken();
    let [orders, clients, addresses, users, departments, orderTypes] = await Promise.all([
      fetchAll('/1/Order',     { forAllUsers: 'true' }, token),
      fetchAll('/1/Client',    {}, token),
      fetchAll('/1/Address',   { includeDeleted: 'true' }, token),
      fetchAll('/1/User',      { includeDeleted: 'true' }, token),
      fetchAll('/1/Department',{}, token),
      fetchAll('/1/OrderType', {}, token),
    ]);

    // Fejlfinding: viser rå data for de første ordrer (kun admins)
    if(body.probe){
      if(!(await requireAdmin(auth))) return json(403, { error: 'Kun admins' });
      return json(200, {
        counts: { orders: orders.totalCount, clients: clients.totalCount, addresses: addresses.totalCount,
                  users: users.totalCount, departments: departments.totalCount, orderTypes: orderTypes.totalCount },
        orderKeys: Object.keys(orders.entities[0] || {}),
        sampleOrders: orders.entities.slice(0, 3),
        sampleClient: clients.entities[0] || null,
        sampleAddress: addresses.entities[0] || null,
        sampleUser: users.entities[0] || null,
      });
    }

    // Giver forAllUsers=true en tom liste, prøver vi uden. Antal forskellige ansvarlige vises i svaret,
    // så man kan se om det er alles ordrer eller kun én brugers.
    let fallback = false;
    if(!orders.entities.length){
      let plain = { entities: [], totalCount: 0 };
      try { plain = await fetchAll('/1/Order', {}, token); } catch(e){}
      if(plain.entities.length){ orders = plain; fallback = true; }
    }
    if(!orders.entities.length){
      // Fejlfinding: vis hvad Minuba rent faktisk svarer på tre forskellige kald
      const dbg = async q => {
        try {
          const d = await apiGet('/1/Order', q, token);
          return 'totalCount=' + d.totalCount + ', entities=' + (d.entities || []).length +
                 ', nøgler=' + Object.keys(d).join('/') + ', svar=' + JSON.stringify(d).slice(0, 300);
        } catch(e){ return 'fejl: ' + String(e.message).slice(0, 250); }
      };
      const [a1, a2, a3] = await Promise.all([
        dbg({ limit: 5, start: 0 }),
        dbg({ limit: 5, start: 0, forAllUsers: 'true' }),
        dbg({}),
      ]);
      throw new Error('Minuba returnerede 0 ordrer. Kunder: ' + clients.totalCount + ', brugere: ' + users.totalCount +
        '. [A: limit=5] ' + a1 + ' [B: forAllUsers] ' + a2 + ' [C: ingen parametre] ' + a3);
    }
    const distinctUsers = new Set(orders.entities.map(respId).filter(Boolean)).size;

    const C = byId(clients.entities), A = byId(addresses.entities), U = byId(users.entities),
          D = byId(departments.entities), T = byId(orderTypes.entities);

    const mapped = orders.entities.map(o => {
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

    if(!mapped.length) throw new Error('Ingen ordrer kunne læses (mangler orderNumber?). Felter på første ordre: ' + Object.keys(orders.entities[0] || {}).join(', '));

    const stats = {
      withResponsible: orders.entities.filter(o => respId(o)).length,
      matchedUsers:    orders.entities.filter(o => U[norm(respId(o))]).length,
      userKeys:        Object.keys(users.entities[0] || {}).join(','),
      sampleRespId:    String((orders.entities.find(o => respId(o)) || {}).responsibleUserId || '').slice(0, 40),
      sampleUserId:    String((users.entities[0] || {}).id || '').slice(0, 40),
      matchedClients:  orders.entities.filter(o => C[norm(o.clientId)]).length,
      noAddress:       mapped.filter(o => !o.adresse).length,
      noClient:        mapped.filter(o => !o.kundenavn).length,
    };
    return json(200, { orders: mapped, total: mapped.length, raw_count: orders.entities.length, distinct_users: distinctUsers, fallback, stats });
  } catch(err){
    console.error('Minuba sync fejl:', err.message);
    return json(500, { error: err.message });
  }
};
