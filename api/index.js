// ATLAS X - Student Voice. Institutional Insight. Better Representation.
// One file: Postgres schema + intelligence engine + API + web app. Runs on Vercel, no dependencies.
// Setup: Vercel > Storage > add Postgres (Neon) -> sets DATABASE_URL. Optional env: TOKEN_SECRET.
const crypto = require('crypto');
const C = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const SECRET = process.env.TOKEN_SECRET || 'atlas-x-change-me';
const K = 5; // minimum group size; smaller groups are hidden to protect anonymity

// ---------- Database (Neon SQL-over-HTTP, no packages needed) ----------
async function q(sql, p = []) {
  const r = await fetch('https://' + new URL(C).host + '/sql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Neon-Connection-String': C },
    body: JSON.stringify({ query: sql, params: p }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.message || 'Database error');
  return j.rows;
}
const DDL = [
  `CREATE TABLE IF NOT EXISTS campaigns(id SERIAL PRIMARY KEY,title TEXT NOT NULL,description TEXT DEFAULT '',status TEXT DEFAULT 'draft',created_at TIMESTAMPTZ DEFAULT now(),closed_at TIMESTAMPTZ)`,
  // Opinions store an anonymous participant token, never a user id. UNIQUE = one opinion per campaign (editable).
  `CREATE TABLE IF NOT EXISTS opinions(id SERIAL PRIMARY KEY,campaign_id INT REFERENCES campaigns(id) ON DELETE CASCADE,token TEXT NOT NULL,body TEXT NOT NULL,category TEXT,sentiment TEXT,demo JSONB DEFAULT '{}',created_at TIMESTAMPTZ DEFAULT now(),updated_at TIMESTAMPTZ DEFAULT now(),UNIQUE(campaign_id,token))`,
  `CREATE TABLE IF NOT EXISTS reactions(opinion_id INT REFERENCES opinions(id) ON DELETE CASCADE,token TEXT,kind TEXT,PRIMARY KEY(opinion_id,token))`,
  `CREATE TABLE IF NOT EXISTS mutes(id SERIAL PRIMARY KEY,campaign_id INT REFERENCES campaigns(id) ON DELETE CASCADE,token TEXT,appeal TEXT,UNIQUE(campaign_id,token))`,
  `CREATE TABLE IF NOT EXISTS announcements(id SERIAL PRIMARY KEY,title TEXT,body TEXT,publisher TEXT,created_at TIMESTAMPTZ DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS rooms(id SERIAL PRIMARY KEY,topic TEXT,active BOOL DEFAULT true,created_at TIMESTAMPTZ DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS room_msgs(id SERIAL PRIMARY KEY,room_id INT REFERENCES rooms(id) ON DELETE CASCADE,token TEXT,body TEXT,sentiment TEXT,created_at TIMESTAMPTZ DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS faculty_reports(id SERIAL PRIMARY KEY,school TEXT,category TEXT,location TEXT,body TEXT,sentiment TEXT,created_at TIMESTAMPTZ DEFAULT now())`,
  // Retained reports hold aggregates only. No FK, so they survive raw-data deletion.
  `CREATE TABLE IF NOT EXISTS reports(id SERIAL PRIMARY KEY,campaign_id INT,title TEXT,data JSONB,created_at TIMESTAMPTZ DEFAULT now())`,
];
let ready;
const init = () => ready || (ready = (async () => { for (const s of DDL) await q(s); })().catch(e => { ready = null; throw e; }));

// ---------- Intelligence engine ----------
const CATS = {
  Finance: 'fee tuition loan bursary payment money sponsor allowance fund',
  Sanitation: 'toilet water sewer sanit dirty drain hygiene smell',
  ICT: 'wifi internet network computer portal lab login online',
  Academic: 'lecture exam course lecturer marks result class timetable library',
  Security: 'security theft steal unsafe robber light guard attack harass gate',
};
const LEX = {
  angry: 'angry furious outrage unacceptable corrupt disgust hate',
  frustrated: 'frustrat delay again still never tired nothing broken fail',
  hopeful: 'hope improv wish soon plan better',
  confident: 'confident proud excellent great satisf thank trust',
};
function classify(text, map) {
  const t = String(text).toLowerCase();
  let best = null, top = 0;
  for (const k in map) {
    const h = map[k].split(' ').filter(w => t.includes(w)).length;
    if (h > top) { top = h; best = k; }
  }
  return best; // null = no signal (kept as unclassified, never guessed)
}
// PROPOSED formulas (not yet validated against real data; tune before institutional use):
//  Trend Velocity = (last 7 days - previous 7 days) / max(previous, 1)
//  Risk (0-100)   = 100 * (.35*volume + .35*negativity + .20*velocity + .10*dislike share)
//  EchoScore      = 100 * (.40*participants + .30*response intensity + .20*engagement + .10*trend)
function analyse(items) {
  const now = Date.now(), D = 864e5;
  const SV = { angry: -1, frustrated: -.5, hopeful: .5, confident: 1 };
  const cp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const st = a => {
    const n = a.length;
    if (n < K) return { n, suppressed: true };
    const age = i => now - Number(i.ts);
    const cur = a.filter(i => age(i) < 7 * D).length;
    const prev = a.filter(i => age(i) >= 7 * D && age(i) < 14 * D).length;
    const tv = (cur - prev) / Math.max(prev, 1);
    const s = a.filter(i => i.sent);
    const neg = s.length ? (s.filter(i => i.sent == 'angry').length + .7 * s.filter(i => i.sent == 'frustrated').length) / s.length : 0;
    const m = s.length ? s.reduce((x, i) => x + SV[i.sent], 0) / s.length : null;
    const inten = s.length ? s.reduce((x, i) => x + Math.abs(SV[i.sent]), 0) / s.length : 0;
    const L = a.reduce((x, i) => x + (i.likes || 0), 0), Dl = a.reduce((x, i) => x + (i.dislikes || 0), 0);
    const people = new Set(a.map(i => i.token).filter(Boolean)).size;
    return {
      n, tv, people,
      sent: m == null ? null : m >= .75 ? 'Confident' : m >= 0 ? 'Hopeful' : m >= -.75 ? 'Frustrated' : 'Angry',
      risk: Math.round(100 * (.35 * Math.min(1, n / 20) + .35 * neg + .2 * cp(tv / 2) + .1 * (Dl / Math.max(L + Dl, 1)))),
      echo: Math.round(100 * (.4 * Math.min(1, people / 50) + .3 * inten + .2 * Math.min(1, (L + Dl) / (n * 3)) + .1 * cp(.5 + tv / 4))),
    };
  };
  return {
    overall: st(items),
    cats: Object.keys(CATS).map(c => ({ cat: c, ...st(items.filter(i => i.cat == c)) })).filter(c => c.n > 0),
  };
}
async function loadItems(c) {
  const o = await q(`SELECT category cat,sentiment sent,token,(extract(epoch from created_at)*1000)::bigint ts,
    (SELECT count(*)::int FROM reactions r WHERE r.opinion_id=o.id AND kind='like') likes,
    (SELECT count(*)::int FROM reactions r WHERE r.opinion_id=o.id AND kind='dislike') dislikes
    FROM opinions o` + (c ? ' WHERE campaign_id=$1' : ''), c ? [c] : []);
  if (c) return o;
  const f = await q(`SELECT category cat,sentiment sent,(extract(epoch from created_at)*1000)::bigint ts FROM faculty_reports`);
  const m = await q(`SELECT sentiment sent,token,(extract(epoch from created_at)*1000)::bigint ts FROM room_msgs`);
  return o.concat(f, m);
}

// ---------- API ----------
async function run(d) {
  const tk = c => crypto.createHmac('sha256', SECRET).update(String(d.dev) + ':' + c).digest('hex');
  const cl = (s, n = 1000) => String(s || '').trim().slice(0, n);
  const bad = m => ({ error: m });
  const GAP = "created_at>now()-interval '30 seconds'";
  switch (d.a) {
    case 'ann.list': return q(`SELECT title,body,publisher,to_char(created_at,'DD Mon YYYY') dt FROM announcements ORDER BY id DESC LIMIT 50`);
    case 'ann.add':
      if (!cl(d.title) || !cl(d.body)) return bad('Title and message are required.');
      await q('INSERT INTO announcements(title,body,publisher) VALUES($1,$2,$3)', [cl(d.title, 150), cl(d.body, 2000), cl(d.publisher, 80) || 'Student Union']);
      return { ok: 1 };

    case 'room.list': return q('SELECT r.*,(SELECT count(*)::int FROM room_msgs m WHERE m.room_id=r.id) n FROM rooms r ORDER BY id DESC LIMIT 30');
    case 'room.add':
      if (!cl(d.topic)) return bad('Enter a topic.');
      await q('INSERT INTO rooms(topic) VALUES($1)', [cl(d.topic, 200)]); return { ok: 1 };
    case 'room.toggle': await q('UPDATE rooms SET active=NOT active WHERE id=$1', [d.id]); return { ok: 1 };
    case 'room.msgs': return q('SELECT body,sentiment FROM room_msgs WHERE room_id=$1 ORDER BY id DESC LIMIT 100', [d.id]);
    case 'room.post': {
      const r = (await q('SELECT active FROM rooms WHERE id=$1', [d.id]))[0];
      if (!r || !r.active) return bad('This room is closed.');
      const b = cl(d.body, 500), t = tk('room' + d.id);
      if (!b) return bad('Write a message first.');
      if ((await q(`SELECT 1 FROM room_msgs WHERE room_id=$1 AND token=$2 AND ${GAP}`, [d.id, t])).length) return bad('Please wait 30 seconds between messages.');
      await q('INSERT INTO room_msgs(room_id,token,body,sentiment) VALUES($1,$2,$3,$4)', [d.id, t, b, classify(b, LEX)]);
      return { ok: 1 };
    }

    case 'camp.list': return q('SELECT c.*,(SELECT count(*)::int FROM opinions o WHERE o.campaign_id=c.id) n FROM campaigns c ORDER BY id DESC');
    case 'camp.add':
      if (!cl(d.title)) return bad('Enter a campaign title.');
      await q('INSERT INTO campaigns(title,description) VALUES($1,$2)', [cl(d.title, 150), cl(d.description, 1000)]); return { ok: 1 };
    case 'camp.open': await q("UPDATE campaigns SET status='open' WHERE id=$1 AND status='draft'", [d.c]); return { ok: 1 };
    case 'camp.close': {
      const c = (await q("SELECT title FROM campaigns WHERE id=$1 AND status='open'", [d.c]))[0];
      if (!c) return bad('Only open campaigns can be closed.');
      const data = analyse(await loadItems(d.c)); // aggregates only, no identifiers
      await q('INSERT INTO reports(campaign_id,title,data) VALUES($1,$2,$3::jsonb)', [d.c, c.title, JSON.stringify(data)]);
      await q('DELETE FROM opinions WHERE campaign_id=$1', [d.c]); // raw data removed (reactions cascade)
      await q('DELETE FROM mutes WHERE campaign_id=$1', [d.c]);
      await q("UPDATE campaigns SET status='closed',closed_at=now() WHERE id=$1", [d.c]);
      return { ok: 1 };
    }
    case 'camp.ops': {
      const t = tk(d.c);
      const c = (await q('SELECT * FROM campaigns WHERE id=$1', [d.c]))[0];
      const ops = await q(`SELECT o.id,o.body,o.category,o.sentiment,(o.token=$2) mine,
        (SELECT count(*)::int FROM reactions r WHERE r.opinion_id=o.id AND kind='like') likes,
        (SELECT count(*)::int FROM reactions r WHERE r.opinion_id=o.id AND kind='dislike') dislikes,
        (SELECT count(*)::int FROM reactions r WHERE r.opinion_id=o.id AND kind NOT IN ('like','dislike')) stickers
        FROM opinions o WHERE o.campaign_id=$1 ORDER BY o.id DESC LIMIT 200`, [d.c, t]);
      const muted = (await q('SELECT appeal FROM mutes WHERE campaign_id=$1 AND token=$2', [d.c, t]))[0] || null;
      const mutes = await q('SELECT m.id,m.appeal,(SELECT body FROM opinions o WHERE o.campaign_id=m.campaign_id AND o.token=m.token) body FROM mutes m WHERE m.campaign_id=$1', [d.c]);
      return { c, ops, muted, mutes };
    }
    case 'op.save': {
      const c = (await q('SELECT status FROM campaigns WHERE id=$1', [d.c]))[0];
      if (!c || c.status != 'open') return bad('This campaign is not open.');
      const t = tk(d.c), b = cl(d.body);
      if (!b) return bad('Write your opinion first.');
      if ((await q('SELECT 1 FROM mutes WHERE campaign_id=$1 AND token=$2', [d.c, t])).length) return bad('You are muted. Submit an appeal to continue.');
      if ((await q(`SELECT 1 FROM opinions WHERE campaign_id=$1 AND token=$2 AND updated_at>now()-interval '30 seconds'`, [d.c, t])).length) return bad('Please wait 30 seconds between submissions.');
      const demo = {};
      for (const k of ['school', 'year', 'accommodation', 'sponsorship', 'age_group', 'sex', 'programme']) if (d.demo && d.demo[k]) demo[k] = cl(d.demo[k], 60);
      const cat = CATS[d.category] ? d.category : classify(b, CATS), sen = LEX[d.sentiment] ? d.sentiment : classify(b, LEX);
      await q(`INSERT INTO opinions(campaign_id,token,body,category,sentiment,demo) VALUES($1,$2,$3,$4,$5,$6::jsonb)
        ON CONFLICT(campaign_id,token) DO UPDATE SET body=$3,category=$4,sentiment=$5,demo=$6::jsonb,updated_at=now()`, [d.c, t, b, cat, sen, JSON.stringify(demo)]);
      return { ok: 1 };
    }
    case 'react': {
      if (!['like', 'dislike', '👏', '💡', '❤️'].includes(d.kind)) return bad('Invalid reaction.');
      const o = (await q('SELECT campaign_id FROM opinions WHERE id=$1', [d.o]))[0];
      if (!o) return bad('Opinion not found.');
      await q('INSERT INTO reactions VALUES($1,$2,$3) ON CONFLICT(opinion_id,token) DO UPDATE SET kind=$3', [d.o, tk(o.campaign_id), d.kind]);
      return { ok: 1 };
    }
    case 'op.mute': {
      const o = (await q('SELECT campaign_id,token FROM opinions WHERE id=$1', [d.o]))[0];
      if (!o) return bad('Opinion not found.');
      await q('INSERT INTO mutes(campaign_id,token) VALUES($1,$2) ON CONFLICT DO NOTHING', [o.campaign_id, o.token]); return { ok: 1 };
    }
    case 'mute.appeal': await q('UPDATE mutes SET appeal=$3 WHERE campaign_id=$1 AND token=$2', [d.c, tk(d.c), cl(d.appeal, 500)]); return { ok: 1 };
    case 'mute.lift': await q('DELETE FROM mutes WHERE id=$1', [d.id]); return { ok: 1 };

    case 'fr.list': return q('SELECT school,category,location,body,sentiment FROM faculty_reports ORDER BY id DESC LIMIT 100');
    case 'fr.add': {
      const b = cl(d.body, 1500);
      if (!b) return bad('Describe the problem.');
      await q('INSERT INTO faculty_reports(school,category,location,body,sentiment) VALUES($1,$2,$3,$4,$5)',
        [cl(d.school, 80), CATS[d.category] ? d.category : classify(b, CATS), cl(d.location, 120), b, classify(b, LEX)]);
      return { ok: 1 };
    }
    case 'analysis': {
      const demo = await q('SELECT key k,value v,count(*)::int n FROM opinions o,jsonb_each_text(o.demo) GROUP BY 1,2 HAVING count(*)>=$1 ORDER BY 1,3 DESC', [K]);
      return { ...analyse(await loadItems()), demo };
    }
    case 'rep.list': return q(`SELECT id,title,data,to_char(created_at,'DD Mon YYYY') dt FROM reports ORDER BY id DESC LIMIT 50`);
  }
  return bad('Unknown action.');
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.status(200).send(PAGE); }
  try {
    if (!C) throw new Error('No database connected. In Vercel, open Storage and add a Postgres (Neon) database, then redeploy.');
    await init();
    const d = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    res.status(200).json(await run(d));
  } catch (e) { res.status(200).json({ error: e.message }); }
};

// ---------- Web app ----------
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Atlas X</title>
<style>
:root{--navy:#0b1f4b;--blue:#1d4ed8;--ink:#14213d;--mute:#5b6b8c;--line:#d9e1f2;--bg:#f5f8ff}
*{box-sizing:border-box}body{margin:0;font:16px/1.5 Georgia,'Times New Roman',serif;color:var(--ink);background:var(--bg)}
header{background:var(--navy);color:#fff;padding:28px 20px 20px}header h1{margin:0;font-size:34px;letter-spacing:.5px}header p{margin:4px 0 0;color:#b9c8f0;font-family:system-ui,sans-serif}
nav{display:flex;gap:4px;overflow-x:auto;background:var(--navy);padding:0 12px;border-top:1px solid #23376b}
nav button{background:none;color:#b9c8f0;border:0;border-bottom:3px solid transparent;padding:12px 14px;font:600 14px system-ui,sans-serif;cursor:pointer;white-space:nowrap}
nav button.on{color:#fff;border-color:#5b8cff}main{max-width:900px;margin:0 auto;padding:20px 14px 60px;font-family:system-ui,sans-serif}
.card{background:#fff;border:1px solid var(--line);border-radius:6px;padding:16px;margin:0 0 14px}.card h3{margin:0 0 8px;font:700 18px Georgia,serif;color:var(--navy)}
input,textarea,select{width:100%;padding:10px;margin:0 0 8px;border:1px solid var(--line);border-radius:4px;font:inherit;background:#fff}textarea{min-height:80px}
button{background:var(--blue);color:#fff;border:0;border-radius:4px;padding:8px 14px;font:600 14px system-ui,sans-serif;cursor:pointer;margin:0 6px 6px 0}
button.g{background:#fff;color:var(--blue);border:1px solid var(--blue)}button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible{outline:3px solid #5b8cff}
small,.m{color:var(--mute)}table{border-collapse:collapse;width:100%;font-size:14px;min-width:620px}th,td{border-bottom:1px solid var(--line);padding:8px;text-align:left}th{background:#eef3ff;color:var(--navy)}
.w{overflow-x:auto}.t{display:inline-block;background:#eef3ff;color:var(--navy);border-radius:3px;padding:1px 8px;margin-right:6px;font-size:12px}
</style></head><body>
<header><h1>Atlas X</h1><p>Student Voice. Institutional Insight. Better Representation.</p></header><nav id="nav"></nav><main id="m"></main>
<script>
const $=s=>document.querySelector(s),D=localStorage.ax_d||(localStorage.ax_d=crypto.randomUUID());
const api=async(a,d={})=>{try{return await(await fetch('/api',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.assign({},d,{a:a,dev:D}))})).json()}catch(x){return{error:'Network error. Check your connection.'}}};
const e=(t,p,...k)=>{const n=document.createElement(t);for(const x in p||{})n[x]=p[x];k.flat().forEach(c=>n.append(c==null?'':c));return n};
const err=r=>r&&r.error?(alert(r.error),true):false;
const CATS=['Finance','Sanitation','ICT','Academic','Security'],SENT=['angry','frustrated','hopeful','confident'];
const sel=(o,first)=>e('select',{},e('option',{value:''},first),o.map(x=>e('option',{value:x},x)));
const show=(...k)=>$('#m').replaceChildren(...k);
const tabs={'Announcements':ann,"What's in the Room":room,'Campaigns':camp,'Faculty Reports':fac,'General Analysis':ana,'Reports':rep};
function go(k){$('#nav').replaceChildren(...Object.keys(tabs).map(t=>e('button',{className:t==k?'on':'',onclick:()=>go(t)},t)));show();tabs[k]()}

async function ann(){const l=await api('ann.list');if(err(l))return;
 const t=e('input',{placeholder:'Title'}),b=e('textarea',{placeholder:'Announcement'}),p=e('input',{placeholder:'Publisher (for example, UNZASU)'});
 show(e('div',{className:'card'},e('h3',{},'Publish an announcement'),t,b,p,e('button',{onclick:async()=>{if(!err(await api('ann.add',{title:t.value,body:b.value,publisher:p.value})))ann()}},'Publish')),
  l.length?l.map(x=>e('div',{className:'card'},e('h3',{},x.title),e('p',{},x.body),e('small',{},x.publisher+', '+x.dt))):e('p',{className:'m'},'No announcements yet. Publish the first one above.'))}

async function room(id,topic){
 if(id){const l=await api('room.msgs',{id:id});if(err(l))return;const b=e('textarea',{placeholder:'Add to the discussion (posted anonymously)'});
  show(e('button',{className:'g',onclick:()=>room()},'Back to rooms'),e('div',{className:'card'},e('h3',{},topic),b,e('button',{onclick:async()=>{if(!err(await api('room.post',{id:id,body:b.value})))room(id,topic)}},'Post')),
   l.map(x=>e('div',{className:'card'},x.sentiment?e('span',{className:'t'},x.sentiment):'',x.body)));return}
 const l=await api('room.list');if(err(l))return;const t=e('input',{placeholder:'Discussion topic'});
 show(e('div',{className:'card'},e('h3',{},'Start a discussion'),t,e('button',{onclick:async()=>{if(!err(await api('room.add',{topic:t.value})))room()}},'Open room')),
  l.map(r=>e('div',{className:'card'},e('h3',{},r.topic),e('p',{className:'m'},r.n+' messages, '+(r.active?'open':'closed')),e('button',{onclick:()=>room(r.id,r.topic)},'Enter'),e('button',{className:'g',onclick:async()=>{await api('room.toggle',{id:r.id});room()}},r.active?'Close room':'Reopen room'))))}

async function camp(){const l=await api('camp.list');if(err(l))return;const t=e('input',{placeholder:'Campaign title'}),d=e('textarea',{placeholder:'What are you asking students?'});
 show(e('div',{className:'card'},e('h3',{},'Create a campaign'),t,d,e('button',{onclick:async()=>{if(!err(await api('camp.add',{title:t.value,description:d.value})))camp()}},'Create draft')),
  l.map(c=>e('div',{className:'card'},e('h3',{},c.title),e('p',{},c.description),e('p',{className:'m'},c.status+(c.status=='closed'?'':', '+c.n+' opinions')),
   c.status=='draft'?e('button',{onclick:async()=>{await api('camp.open',{c:c.id});camp()}},'Open campaign'):'',
   c.status=='open'?[e('button',{onclick:()=>opin(c.id)},'Participate'),e('button',{className:'g',onclick:async()=>{if(confirm('Close this campaign? A report is generated and the raw opinions are permanently deleted.')&&!err(await api('camp.close',{c:c.id})))camp()}},'Close and generate report')]:'')))}

async function opin(c){const r=await api('camp.ops',{c:c});if(err(r))return;
 const b=e('textarea',{placeholder:'Your opinion (one per campaign; submitting again edits it)'}),cat=sel(CATS,'Category: detect automatically'),sen=sel(SENT,'Sentiment: detect automatically'),dm={};
 const det=e('details',{},e('summary',{},'Optional profile details (helps leadership see patterns across groups)'),['school','year','accommodation','sponsorship','age_group','sex','programme'].map(k=>e('input',{placeholder:k.replace('_',' '),oninput:x=>dm[k]=x.target.value})));
 const form=r.muted?e('div',{className:'card'},e('h3',{},'You are muted'),e('p',{},r.muted.appeal?'Your appeal is waiting for review.':'Submit an appeal to ask to be unmuted.'),(()=>{const a=e('textarea',{placeholder:'Appeal'});return e('div',{},a,e('button',{onclick:async()=>{if(!err(await api('mute.appeal',{c:c,appeal:a.value})))opin(c)}},'Submit appeal'))})()):
  e('div',{className:'card'},e('h3',{},r.c.title),e('p',{},r.c.description),b,cat,sen,det,e('button',{onclick:async()=>{if(!err(await api('op.save',{c:c,body:b.value,category:cat.value,sentiment:sen.value,demo:dm})))opin(c)}},'Submit opinion'));
 const rx=(o,k,l)=>e('button',{className:'g',onclick:async()=>{await api('react',{o:o,kind:k});opin(c)}},l);
 show(e('button',{className:'g',onclick:camp},'Back to campaigns'),form,
  r.mutes.length?e('div',{className:'card'},e('h3',{},'Muted participants'),r.mutes.map(m=>e('p',{},(m.body||'')+' | Appeal: '+(m.appeal||'none yet')+' ',e('button',{onclick:async()=>{await api('mute.lift',{id:m.id});opin(c)}},'Unmute')))):'',
  r.ops.map(o=>e('div',{className:'card'},e('span',{className:'t'},o.category||'Uncategorised'),o.sentiment?e('span',{className:'t'},o.sentiment):'',o.mine?e('span',{className:'t'},'Yours'):'',e('p',{},o.body),
   rx(o.id,'like','Like '+o.likes),rx(o.id,'dislike','Dislike '+o.dislikes),rx(o.id,'👏','👏'),rx(o.id,'💡','💡'),rx(o.id,'❤️','❤️'),e('small',{},o.stickers+' stickers '),
   e('button',{className:'g',onclick:async()=>{if(confirm('Mute the author of this opinion until they appeal?')){await api('op.mute',{o:o.id});opin(c)}}},'Mute author'))))}

async function fac(){const l=await api('fr.list');if(err(l))return;const s=e('input',{placeholder:'School or faculty'}),c=sel(CATS,'Category: detect automatically'),lo=e('input',{placeholder:'Location (building, hostel, block)'}),b=e('textarea',{placeholder:'Describe the problem'});
 show(e('div',{className:'card'},e('h3',{},'Report a faculty problem'),s,c,lo,b,e('button',{onclick:async()=>{if(!err(await api('fr.add',{school:s.value,category:c.value,location:lo.value,body:b.value})))fac()}},'Submit report')),
  l.map(x=>e('div',{className:'card'},e('span',{className:'t'},x.category||'Uncategorised'),x.sentiment?e('span',{className:'t'},x.sentiment):'',e('small',{},(x.school||'')+' '+(x.location||'')),e('p',{},x.body))))}

const band=s=>s<=20?'Low':s<=40?'Moderate':s<=60?'Elevated':s<=80?'High':'Critical';
function tbl(a){const rows=[['Overall',a.overall]].concat(a.cats.map(c=>[c.cat,c]));
 return e('div',{className:'w'},e('table',{},e('tr',{},['Category','Submissions','Risk Score','Trend Velocity','Sentiment','Participants','EchoScore'].map(h=>e('th',{},h))),
  rows.map(r=>r[1].suppressed?e('tr',{},e('td',{},r[0]),e('td',{colSpan:6},'Fewer than 5 submissions. Hidden to protect anonymity.')):
   e('tr',{},e('td',{},r[0]),e('td',{},r[1].n),e('td',{},r[1].risk+' ('+band(r[1].risk)+')'),e('td',{},(r[1].tv>0?'+':'')+Math.round(r[1].tv*100)+'%'),e('td',{},r[1].sent||'n/a'),e('td',{},r[1].people),e('td',{},r[1].echo)))))}
const note=e('p',{className:'m'},'Scores point to issues that need investigation. They do not label individuals or prove an allegation. Formulas are proposed and not yet validated; review them before institutional decisions.');
async function ana(){const a=await api('analysis');if(err(a))return;
 show(e('div',{className:'card'},e('h3',{},'General Analysis'),tbl(a),note),
  e('div',{className:'card'},e('h3',{},'Participation by group'),a.demo.length?a.demo.map(x=>e('p',{},x.k.replace('_',' ')+': '+x.v+' ('+x.n+')')):e('p',{className:'m'},'No group has reached 5 submissions yet.')))}
async function rep(){const l=await api('rep.list');if(err(l))return;
 show(l.length?l.map(r=>e('div',{className:'card'},e('h3',{},r.title),e('small',{},'Generated '+r.dt),tbl(r.data))):e('p',{className:'m'},'No reports yet. Closing a campaign generates one.'),note)}
go('Announcements');
</script></body></html>`;
