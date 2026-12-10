// Henter ordrer fra Minuba (OAuth, skrivebeskyttet) og returnerer dem i sagsstyringens format.
// Selve skrivningen til databasen sker i browseren (knappen "Synk fra Minuba").
const { getAccessToken, requireUser, requireAdmin } = require('../lib/minuba');
const { fetchLists, loadMappedOrders } = require('../lib/minuba-orders');

exports.handler = async (event) => {
  if(event.httpMethod !== 'POST') return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  const json = (code, obj) => ({ statusCode: code, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
  try {
    const auth = event.headers.authorization || event.headers.Authorization;
    if(!(await requireUser(auth))) return json(401, { error: 'Log ind i sagsstyringen først' });
    let body = {}; try { body = JSON.parse(event.body || '{}'); } catch(e){}

    const token = await getAccessToken();

    // Fejlfinding: viser rå data for de første ordrer (kun admins)
    if(body.probe){
      if(!(await requireAdmin(auth))) return json(403, { error: 'Kun admins' });
      const L = await fetchLists(token);
      return json(200, {
        counts: { orders: L.orders.totalCount, clients: L.clients.totalCount, addresses: L.addresses.totalCount,
                  users: L.users.totalCount, departments: L.departments.totalCount, orderTypes: L.orderTypes.totalCount },
        orderKeys: Object.keys(L.orders.entities[0] || {}),
        sampleOrders: L.orders.entities.slice(0, 3),
        sampleClient: L.clients.entities[0] || null,
        sampleAddress: L.addresses.entities[0] || null,
        sampleUser: L.users.entities[0] || null,
      });
    }

    return json(200, await loadMappedOrders(token));
  } catch(err){
    console.error('Minuba sync fejl:', err.message);
    return json(500, { error: err.message });
  }
};
