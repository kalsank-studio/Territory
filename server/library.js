/* ===================================================================
   TERRITORY — the shared card library

   One copy of the cards, tokens, planets and decks, held on the server and
   used by every device. An admin's Studio edits are saved here; every page
   asks for the newest copy when it opens and now and then after that.

     GET  /api/library[?rev=N]            -> {rev:0}                nothing published yet
                                          -> {rev, same:true}       N is the newest
                                          -> {rev, at, lib}         the newest, whole
     PUT  /api/admin/library  {base, lib} -> {rev, at}              saved as the newest
                                          -> 409 {rev, at, lib}     someone saved since `base`:
                                                                    merge with this and send again
     GET  /api/admin/library/history      -> {versions:[{rev, at, cards, planets, decks}]}
     GET  /api/admin/library/history/:rev -> {rev, at, lib}

   Anyone may read it (it's what the game is played with). Saving needs an
   admin session, the same one that unlocks the Studio.

   It lives in one more object of the Account class, "~library", so there is
   no new Durable Object class, binding or migration. `withLibrary` adds the
   methods to that class.
   =================================================================== */

const LIB_MAX = 9000000;             // characters, sprites included
const CHUNK = 400000;                // one stored value may be 2 MB; text can take 2 bytes a character
const KEEP = 12;                     // earlier versions kept
const KEEP_EVERY = 10 * 60 * 1000;   // a run of edits is one version, not hundreds
const LISTS = ['cards', 'tokens', 'planets', 'decks'];

/** Check a library someone sent. Returns {text, counts} or {error}. */
export function cleanLibrary(lib){
  if(!lib || typeof lib !== 'object') return { error: 'Send {base, lib:{cards, tokens, planets, decks}}.' };
  const out = {}, seen = new Set();
  for(const k of LISTS){
    const list = lib[k] == null && k === 'tokens' ? [] : lib[k];
    if(!Array.isArray(list) || list.length > 5000) return { error: 'That library has no list of ' + k + '.' };
    for(const x of list){
      if(!x || typeof x !== 'object' || typeof x.id !== 'string' || !/^[\w-]{1,60}$/.test(x.id) || typeof x.name !== 'string') return { error: 'Something in ' + k + ' has no id or name.' };
      if(seen.has(k + ':' + x.id)) return { error: 'Two ' + k + ' share the id ' + x.id + '.' };
      seen.add(k + ':' + x.id);
    }
    if(!list.length && k !== 'tokens') return { error: 'A library needs at least one of its ' + k + '.' };
    out[k] = list;
  }
  const text = JSON.stringify(out);
  if(text.length > LIB_MAX) return { error: 'The library is too big to share. Put large sprites in the site’s art/ folder instead.', status: 413 };
  return { text, counts: { cards: out.cards.length, planets: out.planets.length, decks: out.decks.length } };
}

export const withLibrary = Base => class Account extends Base {
  async libText(prefix, n){
    const keys = Array.from({ length: n }, (_, i) => prefix + i);
    const got = await this.ctx.storage.get(keys);
    return keys.map(k => got.get(k) || '').join('');
  }
  async libWrite(prefix, text, before){
    const parts = {};
    let n = 0;
    for(let i = 0; i < text.length; i += CHUNK) parts[prefix + n++] = text.slice(i, i + CHUNK);
    await this.ctx.storage.put(parts);
    const extra = [];
    for(let i = n; i < (before || 0); i++) extra.push(prefix + i);
    if(extra.length) await this.ctx.storage.delete(extra);
    return n;
  }
  /** The newest copy, or just its number if the caller already has it. */
  async libGet(have){
    const m = await this.ctx.storage.get('lib');
    if(!m) return { rev: 0 };
    if(have === m.rev) return { rev: m.rev, same: true };
    return { rev: m.rev, at: m.at, text: await this.libText('lib:', m.n) };
  }
  /** Save a new copy, unless somebody else has since `base`. */
  async libPut(base, text, counts){
    /* one at a time: two saves can't both see the same "newest" */
    return this.ctx.blockConcurrencyWhile(async () => {
      const m = await this.ctx.storage.get('lib');
      const now = Date.now();
      if(m){
        const cur = await this.libText('lib:', m.n);
        if(cur === text) return { rev: m.rev, at: m.at };
        if(base !== m.rev) return { conflict: true, rev: m.rev, at: m.at, text: cur };
        /* keep what's being replaced, once per run of edits — or at once if a lot is about to go */
        const old = (await this.ctx.storage.get('libOld')) || [];
        const shrinks = ['cards', 'planets', 'decks'].some(k => counts[k] < m.counts[k] * .8);
        if(!old.length || now - old[0].kept > KEEP_EVERY || shrinks){
          const n = await this.libWrite('old:' + m.rev + ':', cur);
          old.unshift({ rev: m.rev, at: m.at, kept: now, n, ...m.counts });
          for(const x of old.splice(KEEP)) await this.ctx.storage.delete(Array.from({ length: x.n }, (_, i) => 'old:' + x.rev + ':' + i));
          await this.ctx.storage.put('libOld', old);
        }
      }
      const n = await this.libWrite('lib:', text, m && m.n);
      const next = { rev: (m ? m.rev : 0) + 1, at: now, n, counts };
      await this.ctx.storage.put('lib', next);
      return { rev: next.rev, at: now };
    });
  }
  async libHistory(){ return ((await this.ctx.storage.get('libOld')) || []).map(({ rev, at, cards, planets, decks }) => ({ rev, at, cards, planets, decks })); }
  async libOldGet(rev){
    const x = ((await this.ctx.storage.get('libOld')) || []).find(o => o.rev === rev);
    return x ? { rev: x.rev, at: x.at, text: await this.libText('old:' + x.rev + ':', x.n) } : null;
  }
};

const hex = buf => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
/** The same check as adminRoute in accounts.js: an open admin session, made with the current password. */
async function isAdmin(request, env){
  const auth = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if(!env.ADMIN_PASSWORD || !auth.startsWith('admin.')) return false;
  const fp = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('territory-admin:' + env.ADMIN_PASSWORD))).slice(0, 24);
  return env.ACCOUNTS.get(env.ACCOUNTS.idFromName('~admin')).adminCheck(auth.slice(6), fp);
}

/** The /api/library routes. Returns a Response, or null if the path isn't one of them. */
export async function libraryRoute(request, env, url, json){
  const p = url.pathname.replace(/\/+$/, '');
  const open = p === '/api/library', admin = p.startsWith('/api/admin/library');
  if(!open && !admin) return null;
  const store = env.ACCOUNTS.get(env.ACCOUNTS.idFromName('~library'));
  /* the library goes out as the text it's stored as, never parsed on the way */
  const whole = (r, status = 200) => {
    const res = json({}, status);
    const headers = new Headers(res.headers); headers.set('Cache-Control', 'no-store');
    return new Response(`{"rev":${r.rev},"at":${r.at},"lib":${r.text}}`, { status, headers });
  };
  const fresh = res => { res.headers.set('Cache-Control', 'no-store'); return res; };

  if(open){
    if(request.method !== 'GET') return json({ error: 'Not found.' }, 404);
    const r = await store.libGet(parseInt(url.searchParams.get('rev'), 10) || 0);
    return r.text ? whole(r) : fresh(json(r));
  }
  if(!(await isAdmin(request, env))) return json({ error: 'Not an admin session.' }, 401);
  if(p === '/api/admin/library' && request.method === 'PUT'){
    if(+(request.headers.get('Content-Length') || 0) > LIB_MAX * 3) return json({ error: 'The library is too big to share.' }, 413);
    let b = {};
    try{ b = await request.json(); }catch(e){}
    const c = cleanLibrary(b.lib);
    if(c.error) return json({ error: c.error }, c.status || 400);
    const r = await store.libPut(b.base | 0, c.text, c.counts);
    return r.conflict ? whole(r, 409) : json(r);
  }
  if(p === '/api/admin/library/history' && request.method === 'GET') return fresh(json({ versions: await store.libHistory() }));
  const hm = p.match(/^\/api\/admin\/library\/history\/(\d+)$/);
  if(hm && request.method === 'GET'){
    const r = await store.libOldGet(+hm[1]);
    return r ? whole(r) : json({ error: 'That version isn’t kept any more.' }, 404);
  }
  return json({ error: 'Not found.' }, 404);
}
