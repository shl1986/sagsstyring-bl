// Planlagt synkronisering fra Minuba til sagsstyringen (se netlify.toml).
// Kører hver halve time kl. 06-18 på hverdage (dansk tid). Skriver direkte til databasen
// med service_role-nøglen og rører aldrig opgaver, noter, beskrivelser, fag eller IVA-status.
const { getAccessToken, SUPA_URL, sbHeaders } = require('../lib/minuba');
const { loadMappedOrders } = require('../lib/minuba-orders');

const KEEP = ['ansvarlig_medarbejder','afdeling','ordretype','kundenavn','kundenummer','adresse','postnr','by','ordreoverskrift','oprettet_dato'];

// Er klokken inden for 06:00-18:00 på en hverdag i Danmark?
function inWorkingWindow(now){
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Copenhagen', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now).map(x => [x.type, x.value]));
  const mins = Number(p.hour) * 60 + Number(p.minute);
  return !['Sat', 'Sun'].includes(p.weekday) && mins >= 6 * 60 && mins <= 18 * 60;
}

async function sb(path, opts){
  const res = await fetch(SUPA_URL + '/rest/v1/' + path, opts);
  if(!res.ok) throw new Error('Supabase ' + path.split('?')[0] + ' ' + res.status + ': ' + (await res.text()).slice(0, 300));
  const t = await res.text();
  return t ? JSON.parse(t) : null;
}

async function readAll(table, select){
  let all = [], offset = 0;
  while(true){
    const page = await sb(`${table}?select=${select}&order=ordrenummer.asc&limit=1000&offset=${offset}`, { headers: sbHeaders() });
    if(!page || !page.length) break;
    all = all.concat(page);
    if(page.length < 1000) break;
    offset += 1000;
  }
  return all;
}

async function upsertBatches(rows){
  const upsert = { method: 'POST', headers: sbHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }) };
  for(let i = 0; i < rows.length; i += 200){
    await sb('sager?on_conflict=ordrenummer', { ...upsert, body: JSON.stringify(rows.slice(i, i + 200)) });
  }
}

async function writeStatus(obj){
  try {
    await sb('minuba_sync_status?on_conflict=id', {
      method: 'POST', headers: sbHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify({ id: 1, last_sync: new Date().toISOString(), ...obj }),
    });
  } catch(e){ console.warn('Kunne ikke skrive minuba_sync_status:', e.message); }
}

exports.handler = async () => {
  const started = Date.now();
  if(!inWorkingWindow(new Date())) return { statusCode: 200, body: 'Uden for tidsrummet – springer over' };

  try {
    // Undgå at køre oven i en synkronisering, der lige er kørt (fx hvis funktionen kaldes direkte)
    try {
      const st = await sb('minuba_sync_status?id=eq.1&select=last_sync,ok', { headers: sbHeaders() });
      if(st && st[0] && st[0].ok !== false && Date.now() - new Date(st[0].last_sync).getTime() < 5 * 60 * 1000){
        return { statusCode: 200, body: 'Kørt for nylig – springer over' };
      }
    } catch(e){ /* tabellen findes måske ikke endnu */ }

    const token = await getAccessToken();
    const data = await loadMappedOrders(token);
    const existing = await readAll('sager', '*');
    const existingBy = Object.fromEntries(existing.map(r => [r.ordrenummer, r]));
    const activeExisting = existing.filter(r => (r.ordrestatus || '').toLowerCase() !== 'arkiveret');

    // Sikkerhedsnet: er Minubas liste markant mindre end det vi har, er der noget galt – skriv ingenting
    if(activeExisting.length >= 20 && data.orders.length < activeExisting.length * 0.5){
      throw new Error(`Minuba gav ${data.orders.length} ordrer, men sagsstyringen har ${activeExisting.length} åbne – synk stoppet`);
    }

    // Eksisterende sager: kun Minuba-felter (aldrig tasks/gantt/beskrivelse). Tomme værdier overskriver ikke noget.
    const updates = [], inserts = [];
    for(const r of data.orders){
      const ex = existingBy[r.ordrenummer];
      if(ex){
        updates.push({ ...r, ...Object.fromEntries(KEEP.filter(k => !r[k] && ex[k]).map(k => [k, ex[k]])) });
      } else {
        inserts.push({ ...r, tasks: '[]', gantt: '[]', beskrivelse: '' });
      }
    }
    await upsertBatches(updates);
    await upsertBatches(inserts);

    // Sager der ikke længere er i Minuba (lukkede/afviste) arkiveres – dog ikke hvis det ser mistænkeligt meget ud
    const inMinuba = new Set(data.orders.map(r => r.ordrenummer));
    const toArchive = activeExisting.filter(r => !inMinuba.has(r.ordrenummer));
    let archived = 0, archiveNote = '';
    if(toArchive.length > 5 && toArchive.length / Math.max(activeExisting.length, 1) > 0.10){
      archiveNote = ` · arkivering af ${toArchive.length} sager sprunget over (over 10 %)`;
    } else {
      for(let i = 0; i < toArchive.length; i += 100){
        const ids = toArchive.slice(i, i + 100).map(r => '"' + String(r.ordrenummer).replace(/"/g, '') + '"').join(',');
        await sb('sager?ordrenummer=in.(' + encodeURIComponent(ids) + ')', {
          method: 'PATCH', headers: sbHeaders({ Prefer: 'return=minimal' }), body: JSON.stringify({ ordrestatus: 'Arkiveret' }),
        });
        archived += Math.min(100, toArchive.length - i);
      }
    }

    const msg = `${data.orders.length} sager hentet (${inserts.length} nye, ${archived} arkiveret)${archiveNote} på ${Math.round((Date.now() - started) / 100) / 10} s`;
    console.log('Minuba auto-sync:', msg);
    await writeStatus({ ok: true, orders: data.orders.length, message: msg });
    return { statusCode: 200, body: msg };
  } catch(err){
    console.error('Minuba auto-sync fejl:', err.message);
    await writeStatus({ ok: false, message: String(err.message).slice(0, 500) });
    return { statusCode: 500, body: err.message };
  }
};
