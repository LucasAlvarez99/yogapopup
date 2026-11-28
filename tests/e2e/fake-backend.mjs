/**
 * Backend de pruebas E2E: habla el mismo protocolo HTTP que Supabase para que la web use el
 * `supabase-js` REAL (no un doble en el navegador):
 *   /auth/v1/*       GoTrue mínimo (registro, login, sesión, recuperar, cerrar sesión)
 *   /rest/v1/*       PostgREST mínimo (filtros, orden, embebidos, RPC) con la misma regla de privilegios:
 *                    pedir la columna r2_object_key de `classes` devuelve 401, como en la base real
 *   /functions/v1/*  contrato de `playback` (la lógica real de esa función tiene sus propias pruebas en Deno)
 * Más un servidor que simula R2: exige una firma en la query (como el SigV4 real) y responde con
 * Range requests, ya que R2 no transcodifica: se sirve un único archivo progresivo.
 * Nada de esto se usa fuera de las pruebas.
 */
import http from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { ensureMedia } from './media.mjs';

export const PRODUCT_IDS = { mat: '10000000-0000-4000-8000-000000000001', bottle: '10000000-0000-4000-8000-000000000002', soldout: '10000000-0000-4000-8000-000000000003', draft: '10000000-0000-4000-8000-000000000004' };
export const IDS = {
  free: '00000000-0000-4000-8000-000000000001',
  restricted: '00000000-0000-4000-8000-000000000002',
  second: '00000000-0000-4000-8000-000000000003',
  hidden: '00000000-0000-4000-8000-000000000004',
};
const R2_SECRET = 'e2e-r2-secret';
const KEY_OF = (classId) => `classes/${classId}/video.mp4`;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json', '.mp4': 'video/mp4' };
const PRIVATE_COLS = ['r2_object_key'];

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const fakeJwt = (sub, ttl = 3600) => `${b64url('{"alg":"HS256","typ":"JWT"}')}.${b64url(JSON.stringify({ sub, role: 'authenticated', aud: 'authenticated', exp: Math.floor(Date.now() / 1000) + ttl }))}.sig`;

function seed() {
  const now = new Date().toISOString();
  const base = { kind: 'video', course_id: null, description: null, thumbnail_url: null, level: 'principiante', category: null, access_level: 'free', sort_order: 0, is_published: true, published_at: now, video_status: 'ready', duration_seconds: 12, created_at: now, updated_at: now, r2_object_key: KEY_OF(IDS.free) };
  const seeded = {
    users: new Map(), sessions: new Map(), recoveries: [], progress: new Map(), entitlements: new Set(),
    classes: [
      { ...base, id: IDS.free, title: 'Yoga para principiantes', description: 'Una práctica suave para empezar.\nSin prisa.', category: 'Vinyasa' },
      { ...base, id: IDS.restricted, title: 'Curso avanzado (restringido)', access_level: 'restricted', level: 'avanzado', category: 'Fuerza', sort_order: 1, r2_object_key: KEY_OF(IDS.restricted), price_cents: 1500, tax_rate_bps: 2100, min_tier: 2 },
      { ...base, id: IDS.second, title: 'Relajación profunda', level: 'todos', category: 'Relajación', sort_order: 2, r2_object_key: KEY_OF(IDS.second) },
      { ...base, id: IDS.hidden, title: 'Borrador oculto', is_published: false, published_at: null, r2_object_key: KEY_OF(IDS.hidden) },
    ],
    products: [
      { id: '10000000-0000-4000-8000-000000000001', title: 'Mat de yoga Premium', description: 'Antideslizante, 6 mm.\nIncluye banda.', image_url: null, price_cents: 1899, stock: null, category: 'Mats', sort_order: 0, is_active: true, created_at: now },
      { id: '10000000-0000-4000-8000-000000000002', title: 'Botella térmica', description: null, image_url: null, price_cents: 1499, stock: 3, category: 'Accesorios', sort_order: 1, is_active: true, created_at: now },
      { id: '10000000-0000-4000-8000-000000000003', title: 'Remera Pop Up', description: 'Algodón orgánico.', image_url: null, price_cents: 1999, stock: 0, category: 'Ropa', sort_order: 2, is_active: true, created_at: now },
      { id: '10000000-0000-4000-8000-000000000004', title: 'Producto borrador', description: null, image_url: null, price_cents: 500, stock: null, category: 'Ropa', sort_order: 3, is_active: false, created_at: now },
    ],
    behavior: { catalogLatencyMs: 0, catalogFail: false, playbackTtl: 120, playbackForce: null, confirmEmail: false, saveFail: false, uploadFail: false, privacy: false, storageReject: null, schemaBehind: false, coursesBehind: false, payments: false },
    // Profesores y agenda (migración 20261005120000): `teachers` y `liveSessions` (live_sessions) los siembra seedTeachers().
    teachers: [], liveSessions: [], bookings: [],
    testimonials: [], // comentarios de la comunidad (Fases 26-27): { id, user_id, author_name, body, rating, status, created_at }
    tiers: [{ tier: 1, name: 'Esencial', benefits: '', price_cents: 1000, current_plan_id: 'P-1', discount_bps: 0, monthly_free_classes: 0 }, { tier: 2, name: 'Plus', benefits: '', price_cents: 2000, current_plan_id: 'P-2', discount_bps: 500, monthly_free_classes: 0 }, { tier: 3, name: 'Premium', benefits: 'Acceso prioritario a novedades', price_cents: 3000, current_plan_id: 'P-3', discount_bps: 700, monthly_free_classes: 1 }],
    orders: [], subscriptions: [], // pedidos ({..., user_id, order_items}) y suscripciones propias (Fases 23-25)
    variants: [], // talles: { id, product_id, size, stock, sort_order, created_at }
    log: { testimonials: [], cancelSubscriptions: 0, saves: [], playbackCalls: [], r2: [], products: [], storage: [], classes: [], teachers: [], sessions: [], bookings: [] },
    storage: new Map(), // Storage simulado: '<bucket>/<ruta>' -> { type, data }
    r2objects: new Map(), // R2 simulado: key -> bytes subidos por PUT (las clases de la semilla ya tienen su video)
  };
  for (const c of seeded.classes) if (c.r2_object_key) seeded.r2objects.set(c.r2_object_key, 1);
  seedTeachers(seeded);
  return seeded;
}

export const TEACHER_IDS = { manu: '20000000-0000-4000-8000-000000000001', lucia: '20000000-0000-4000-8000-000000000002' };
export const SESSION_IDS = { manuFree: '30000000-0000-4000-8000-000000000001', manuFull: '30000000-0000-4000-8000-000000000002', lucia: '30000000-0000-4000-8000-000000000003', manuDraft: '30000000-0000-4000-8000-000000000004' };
const HOUR = 3600 * 1000;
/** Dos profesores con clases en los próximos días (18:30 hora argentina = 21:30 UTC) y un borrador que no debe verse. */
function seedTeachers(db) {
  const at = (days, utcHour) => { const d = new Date(Date.now() + days * 24 * HOUR); d.setUTCHours(utcHour, 0, 0, 0); return d.toISOString(); };
  const now = new Date().toISOString();
  db.teachers = [
    { profile_id: TEACHER_IDS.manu, public_name: 'Manu', bio: 'Hatha yoga y respiración. <b>sin html</b>', photo_url: null, specialties: ['Hatha', 'Pranayama'], is_active: true, created_at: now },
    { profile_id: TEACHER_IDS.lucia, public_name: 'Lucía', bio: 'Vinyasa y flow.', photo_url: null, specialties: ['Vinyasa'], is_active: true, created_at: new Date(Date.now() + 1000).toISOString() },
  ];
  const s = (id, teacher, title, startsAt, extra = {}) => ({ id, teacher_id: teacher, title, level: 'todos', mode: 'live', starts_at: startsAt, duration_minutes: 60, capacity: 2, is_published: true, created_at: now, ...extra });
  db.liveSessions = [
    s(SESSION_IDS.manuFree, TEACHER_IDS.manu, 'Hatha Yoga', at(2, 21), { level: 'principiante' }),
    s(SESSION_IDS.manuFull, TEACHER_IDS.manu, 'Hatha nocturno', at(2, 23), { capacity: 1 }),
    s(SESSION_IDS.lucia, TEACHER_IDS.lucia, 'Vinyasa Flow', at(3, 23), { level: 'intermedio', mode: 'virtual', capacity: null }),
    s(SESSION_IDS.manuDraft, TEACHER_IDS.manu, 'Borrador de Manu', at(4, 21), { is_published: false }),
  ];
  // La clase "nocturno" ya está completa (cupo 1) con una persona que no es de las pruebas.
  db.bookings = [{ id: randomUUID(), session_id: SESSION_IDS.manuFull, user_id: '99999999-0000-4000-8000-000000000009', created_at: now }];
}

export async function startBackend({ siteRoot, ports = { site: 4173, api: 4174, cdn: 4175 }, progressIntervalSeconds: initialInterval = 2 }) {
  let progressIntervalSeconds = initialInterval; // se puede cambiar por prueba con setProgressInterval()
  let db = seed();
  const mediaFile = ensureMedia(KEY_OF(IDS.free)); // todas las clases de prueba reusan el mismo archivo de video
  const origin = { site: `http://127.0.0.1:${ports.site}`, api: `http://127.0.0.1:${ports.api}`, cdn: `http://127.0.0.1:${ports.cdn}` };

  // ------------------------------------------------------------------ utilidades HTTP
  const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, prefer, range, accept-profile, content-profile, x-supabase-api-version, x-retry-count, x-upsert, cache-control',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
    'Access-Control-Expose-Headers': 'content-range',
  };
  const send = (res, status, body, headers = {}) => {
    const isObj = body !== null && typeof body === 'object';
    res.writeHead(status, { ...CORS, ...(isObj ? { 'Content-Type': 'application/json' } : {}), ...headers });
    res.end(status === 204 ? undefined : isObj ? JSON.stringify(body) : body);
  };
  const readBody = (req) => new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); } });
  });
  const bearerUser = (req) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    const userId = m && db.sessions.get(m[1]);
    return userId ? [...db.users.values()].find((u) => u.id === userId) : null;
  };

  // ------------------------------------------------------------------ GoTrue mínimo
  const userJson = (u) => ({ id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, email_confirmed_at: new Date().toISOString(), app_metadata: {}, user_metadata: { full_name: u.name }, created_at: new Date().toISOString() });
  const sessionFor = (u) => {
    const access = fakeJwt(u.id);
    db.sessions.set(access, u.id);
    const refresh = randomUUID();
    db.sessions.set(`refresh:${refresh}`, u.id);
    return { access_token: access, token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: refresh, user: userJson(u) };
  };
  const authErr = (res, status, code, msg) => send(res, status, { code: status, error_code: code, msg });

  // Palabras prohibidas: espejo reducido de public.banned_words / contains_banned_word (la lista y la normalización reales
  // se prueban contra PostgreSQL en supabase/tests/testimonials.test.sql). Suspensión: 168 h, como la base.
  const BANNED_WORDS = ['puta', 'puto', 'hdp', 'mierda', 'pelotudo', 'idiota', 'hijo de puta'];
  const SUSPENSION_MS = 168 * 3600 * 1000;
  const normalizeText = (t) => String(t ?? '').toLowerCase()
    .replace(/[áàäâã]/g, 'a').replace(/[éèëê]/g, 'e').replace(/[íìïî]/g, 'i').replace(/[óòöôõ]/g, 'o').replace(/[úùüû]/g, 'u').replace(/ñ/g, 'n')
    .replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't').replace(/@/g, 'a').replace(/\$/g, 's')
    .replace(/[^a-z0-9]+/g, ' ').replace(/([a-z0-9])\1+/g, '$1').trim();
  const containsBannedWord = (t) => BANNED_WORDS.some((w) => ` ${normalizeText(t)} `.includes(` ${normalizeText(w)} `));
  const isBanned = (u) => Boolean(u?.banned_until) && u.banned_until > Date.now();

  async function auth(req, res, url) {
    const path = url.pathname.replace('/auth/v1', '');
    const body = req.method === 'GET' ? {} : await readBody(req);
    if (path === '/token' && url.searchParams.get('grant_type') === 'password') {
      const u = db.users.get(String(body.email).toLowerCase());
      if (!u || u.password !== body.password) return authErr(res, 400, 'invalid_credentials', 'Invalid login credentials');
      if (isBanned(u)) return authErr(res, 400, 'user_banned', 'User is banned');
      return send(res, 200, sessionFor(u));
    }
    if (path === '/token' && url.searchParams.get('grant_type') === 'refresh_token') {
      const id = db.sessions.get(`refresh:${body.refresh_token}`);
      const u = [...db.users.values()].find((x) => x.id === id);
      if (u && isBanned(u)) return authErr(res, 400, 'user_banned', 'User is banned');
      return u ? send(res, 200, sessionFor(u)) : authErr(res, 400, 'refresh_token_not_found', 'Invalid Refresh Token');
    }
    if (path === '/signup') {
      const email = String(body.email || '').toLowerCase();
      if (db.users.has(email)) return authErr(res, 422, 'user_already_exists', 'User already registered');
      if (String(body.password || '').length < 6) return authErr(res, 422, 'weak_password', 'Password should be at least 6 characters');
      const u = { id: randomUUID(), email, password: body.password, name: body.data?.full_name || '', role: 'user', metadata: body.data || {} };
      db.users.set(email, u);
      return send(res, 200, db.behavior.confirmEmail ? userJson(u) : sessionFor(u));
    }
    if (path === '/user' && req.method === 'GET') {
      const u = bearerUser(req);
      return u ? send(res, 200, userJson(u)) : authErr(res, 401, 'bad_jwt', 'invalid JWT');
    }
    if (path === '/user' && req.method === 'PUT') {
      const u = bearerUser(req);
      if (!u) return authErr(res, 401, 'bad_jwt', 'invalid JWT');
      if (body.password) u.password = body.password;
      return send(res, 200, userJson(u));
    }
    if (path === '/logout') { const m = /^Bearer (.+)$/.exec(req.headers.authorization || ''); if (m) db.sessions.delete(m[1]); return send(res, 204); }
    if (path === '/recover') { db.recoveries.push(body.email); return send(res, 200, {}); }
    return authErr(res, 404, 'not_found', 'not found');
  }

  // ------------------------------------------------------------------ PostgREST mínimo
  const coerce = (v) => (v === 'true' ? true : v === 'false' ? false : v === 'null' ? null : v !== '' && !Number.isNaN(Number(v)) && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v);
  function applyFilters(rows, params) {
    let out = rows;
    for (const [key, val] of params) {
      if (['select', 'order', 'limit', 'offset'].includes(key)) continue;
      const inM = /^in\.\((.*)\)$/.exec(val);
      if (inM) { const set = inM[1].split(',').map(coerce); out = out.filter((r) => set.includes(r[key])); continue; }
      const m = /^(eq|gt|is)\.(.*)$/.exec(val);
      if (!m) continue;
      const want = coerce(m[2]);
      out = out.filter((r) => (m[1] === 'eq' || m[1] === 'is' ? r[key] === want : Number(r[key]) > Number(want)));
    }
    const order = params.get('order');
    if (order) {
      const keys = order.split(',').map((o) => { const [col, dir] = o.split('.'); return [col, dir === 'desc' ? -1 : 1]; });
      out = [...out].sort((a, b) => {
        for (const [col, dir] of keys) { if (a[col] === b[col]) continue; if (a[col] == null) return 1; if (b[col] == null) return -1; return (a[col] > b[col] ? 1 : -1) * dir; }
        return 0;
      });
    }
    return params.get('limit') ? out.slice(0, Number(params.get('limit'))) : out;
  }
  const isStaff = (u) => Boolean(u) && (u.role === 'admin' || u.role === 'developer'); // gestión: admin y developer
  const isDeveloper = (u) => Boolean(u) && u.role === 'developer'; // subir videos: solo developer
  const readRaw = (req) => new Promise((resolve) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => resolve(Buffer.concat(chunks))); });
  const pick = (row, cols) => Object.fromEntries(cols.map((c) => [c, row[c]]));
  const classPublic = (c) => { const rest = { ...c }; delete rest.r2_object_key; return rest; }; // la key de R2 nunca sale por la API

  /** Separa el `select` de PostgREST por comas de PRIMER nivel ("a,b,product_variants(id,size)" -> 3 partes). */
  const splitSelect = (select) => {
    const out = []; let depth = 0; let cur = '';
    for (const ch of select) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
    }
    if (cur) out.push(cur);
    return out;
  };
  const variantsOf = (productId) => db.variants.filter((v) => v.product_id === productId).sort((a, b) => a.sort_order - b.sort_order);
  /** Arma un producto como lo devolvería PostgREST: columnas pedidas + talles embebidos (product_variants(...)). */
  const shapeProduct = (row, select) => {
    const full = { updated_at: row.created_at, tax_rate_bps: 2100, ...row };
    const out = {};
    for (const token of splitSelect(select || '*')) {
      const m = token.match(/^([a-z_]+)\((.*)\)$/);
      if (m && m[1] === 'product_variants') out.product_variants = variantsOf(row.id).map((v) => pick(v, m[2].split(',')));
      else out[token] = full[token];
    }
    return out;
  };

  async function rest(req, res, url) {
    const table = url.pathname.replace('/rest/v1/', '');
    const p = url.searchParams;
    const user = bearerUser(req);
    const wantsObject = (req.headers.accept || '').includes('vnd.pgrst.object');
    const reply = (rows) => {
      if (wantsObject) return rows.length === 1 ? send(res, 200, rows[0]) : send(res, 406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' });
      return send(res, 200, rows);
    };

    // Tablas privadas que este simulador no necesita modelar: sin sesión la API las rechaza (como los privilegios reales) y
    // con sesión una cuenta común ve cero filas (la RLS). También cualquier escritura sin sesión.
    const PRIVATE_TABLES = ['payment_events', 'audit_log', 'entitlements', 'rate_limits', 'order_items', 'live_bookings'];
    // Los accesos de la persona (RLS: ve solo los suyos): los videos "entitled" (30 días) y, si el test lo pide, una suscripción.
    if (table === 'entitlements' && req.method === 'GET' && user) {
      const until = new Date(Date.now() + 30 * 86_400_000).toISOString();
      const rows = [...db.entitlements].filter((k) => k.startsWith(`${user.id}|`)).map((k) => ({
        user_id: user.id, scope: 'class', class_id: k.split('|')[1], tier: null, expires_at: db.entitlementExpiry?.[k] ?? until,
      }));
      if (db.subTier?.[user.id]) rows.push({ user_id: user.id, scope: 'all', class_id: null, tier: db.subTier[user.id], expires_at: until });
      return reply(applyFilters(rows, p));
    }
    if (PRIVATE_TABLES.includes(table) && req.method === 'GET') return user ? reply([]) : send(res, 401, { code: '42501', message: `permission denied for table ${table}` });
    if (!user && req.method === 'POST' && ['products', 'classes', 'live_bookings', 'testimonials'].includes(table)) {
      return send(res, 401, { code: '42501', message: `permission denied for table ${table}` });
    }

    // Crear un curso: solo developer (create_course); nace sin publicar, sin video propio y con video_status 'ready'.
    if (table === 'rpc/create_course' && req.method === 'POST') {
      if (!user) return send(res, 401, { code: '42501', message: 'permission denied for function create_course' });
      if (db.behavior.coursesBehind) return send(res, 404, { code: 'PGRST202', message: 'Could not find the function public.create_course in the schema cache' });
      if (!isDeveloper(user)) return send(res, 403, { code: '42501', message: 'developer role required' });
      const b = await readBody(req);
      const title = typeof b.p_title === 'string' ? b.p_title.trim() : '';
      if (!title || title.length > 150) return send(res, 400, { code: '23514', message: 'violates check constraint "classes_title_check"' });
      const now = new Date().toISOString();
      const row = {
        id: randomUUID(), kind: 'course', course_id: null, title, description: (b.p_description || '').trim() || null, thumbnail_url: null,
        level: b.p_level || 'todos', category: (b.p_category || '').trim() || null, access_level: b.p_access_level || 'free', min_tier: b.p_min_tier ?? 1,
        sort_order: Number(b.p_sort_order) || 0, duration_seconds: null, is_published: false, published_at: null, video_status: 'ready',
        r2_object_key: null, created_at: now, updated_at: now,
      };
      db.classes.push(row);
      db.log.classes.push({ op: 'create_course', id: row.id });
      return send(res, 200, JSON.stringify(row.id), { 'Content-Type': 'application/json' });
    }
    if (table === 'rpc/can_access_class' && req.method === 'POST') {
      if (!user) return send(res, 401, { code: '42501', message: 'permission denied for function can_access_class' });
      const { p_class_id: classId } = await readBody(req);
      const c = db.classes.find((x) => x.id === classId);
      return send(res, 200, JSON.stringify(Boolean(c) && canAccess(user, c)), { 'Content-Type': 'application/json' });
    }

    if (table === 'rpc/save_progress' && req.method === 'POST') {
      if (!user) return send(res, 401, { code: 'PGRST301', message: 'JWT required' });
      if (db.behavior.saveFail) return send(res, 503, { message: 'unavailable' });
      const { p_class_id: classId, p_seconds: seconds } = await readBody(req);
      const c = db.classes.find((x) => x.id === classId);
      if (!c || !canAccess(user, c)) return send(res, 403, { code: '42501', message: 'forbidden' });
      const clamped = Math.max(0, Math.min(Number(seconds), c.duration_seconds ?? Number(seconds)));
      const key = `${user.id}|${classId}`;
      const prev = db.progress.get(key);
      const completed = Boolean(prev?.completed) || (c.duration_seconds != null && clamped >= c.duration_seconds * 0.95);
      const row = { user_id: user.id, class_id: classId, progress_seconds: clamped, completed, last_watched_at: new Date().toISOString() };
      db.progress.set(key, row);
      db.log.saves.push({ userId: user.id, classId, seconds: clamped, at: Date.now() });
      return send(res, 200, row);
    }

    if (table === 'classes' && req.method === 'GET') {
      const select = (p.get('select') || '*');
      if (select === '*' || PRIVATE_COLS.some((c) => select.includes(c))) return send(res, 401, { code: '42501', message: 'permission denied for table classes' });
      if (db.behavior.catalogLatencyMs) await new Promise((r) => setTimeout(r, db.behavior.catalogLatencyMs));
      if (db.behavior.catalogFail) return send(res, 503, { message: 'Service Unavailable' });
      // coursesBehind: la base aún no tiene la migración de cursos (kind, course_id): pedir esas columnas da 42703, como en PostgREST.
      if (db.behavior.coursesBehind && (/\b(kind|course_id)\b/.test(select) || p.has('course_id'))) return send(res, 400, { code: '42703', message: 'column classes.kind does not exist' });
      const cols = select.split(',');
      const visible = db.classes.filter((c) => c.is_published || isStaff(user)).map(classPublic); // RLS: público = publicadas; admin/developer = todas
      return reply(applyFilters(visible, p).map((r) => pick(r, cols)));
    }

    // Escrituras de classes (RLS: solo admin/developer; crear filas, solo developer) + el CHECK "publicada => video listo".
    if (table === 'classes' && req.method === 'PATCH') {
      if (!user) return send(res, 401, { code: 'PGRST301', message: 'JWT required' });
      if (!isStaff(user)) return reply([]); // RLS: sin permiso, el UPDATE no alcanza ninguna fila
      const EDITABLE = ['title', 'description', 'thumbnail_url', 'level', 'category', 'access_level', 'min_tier', 'sort_order', 'is_published'];
      const fields = Object.fromEntries(Object.entries(await readBody(req)).filter(([k]) => EDITABLE.includes(k)));
      const targets = applyFilters(db.classes, p);
      for (const c of targets) {
        const next = { ...c, ...fields };
        if (next.is_published && next.video_status !== 'ready') return send(res, 400, { code: '23514', message: 'new row for relation "classes" violates check constraint "classes_published_requires_ready"' });
        if (('title' in fields) && (typeof fields.title !== 'string' || fields.title.trim() === '')) return send(res, 400, { code: '23514', message: 'violates check constraint' });
        if (fields.is_published === true && !c.is_published) next.published_at = new Date().toISOString();
        if (fields.is_published === false) next.published_at = null;
        Object.assign(c, next, { updated_at: new Date().toISOString() });
        db.log.classes.push({ op: 'update', id: c.id, fields: Object.keys(fields) });
      }
      const cols = (p.get('select') || '*').split(',');
      return reply(targets.map((c) => pick(classPublic(c), cols)));
    }

    // Misma regla que la base (save_product_variants): solo admin/developer, todo o nada, el id de un talle que sigue se conserva.
    if (table === 'rpc/save_product_variants' && req.method === 'POST') {
      if (!user) return send(res, 401, { code: 'PGRST301', message: 'JWT required' });
      if (!isStaff(user)) return send(res, 403, { code: '42501', message: 'staff role required' });
      const { p_product_id: productId, p_variants: list } = await readBody(req);
      const bad = (message) => send(res, 400, { code: '22023', message });
      if (!db.products.some((x) => x.id === productId)) return send(res, 404, { code: 'P0002', message: 'product not found' });
      if (!Array.isArray(list)) return bad('variants must be a json array');
      if (list.length > 20) return bad('too many sizes (max 20)');
      const seen = new Set(); const clean = [];
      for (const e of list) {
        if (!e || typeof e !== 'object' || typeof e.size !== 'string') return bad('each size needs a text "size"');
        const size = e.size.trim();
        if (size.length < 1 || size.length > 20) return bad('size must have 1 to 20 characters');
        if (seen.has(size.toLowerCase())) return bad(`duplicated size: ${size}`);
        seen.add(size.toLowerCase());
        const st = e.stock ?? null;
        if (st !== null && (typeof st !== 'number' || !Number.isInteger(st) || st < 0 || st > 1000000)) return bad('stock must be an integer between 0 and 1000000');
        clean.push({ size, stock: st });
      }
      const existing = new Map(variantsOf(productId).map((v) => [v.size.toLowerCase(), v]));
      db.variants = db.variants.filter((v) => v.product_id !== productId);
      clean.forEach((c, i) => db.variants.push({ id: existing.get(c.size.toLowerCase())?.id ?? randomUUID(), product_id: productId, size: c.size, stock: c.stock, sort_order: i, created_at: new Date().toISOString() }));
      db.log.products.push({ op: 'variants', id: productId, count: clean.length });
      return send(res, 200, variantsOf(productId));
    }

    if (table === 'products' && req.method === 'GET') {
      // schemaBehind: la base aún no tiene las migraciones de talles/IVA (lo que pasaría si la web se publica antes que sb:db-push)
      if (db.behavior.schemaBehind && /product_variants|tax_rate_bps/.test(p.get('select') || '')) {
        return send(res, 400, { code: 'PGRST200', message: "Could not find a relationship between 'products' and 'product_variants' in the schema cache" });
      }
      if (db.behavior.catalogFail) return send(res, 503, { message: 'Service Unavailable' });
      const visible = db.products.filter((x) => x.is_active || isStaff(user)).map((x) => ({ updated_at: x.created_at, ...x })); // RLS: el público solo ve los activos
      return reply(applyFilters(visible, p).map((r) => shapeProduct(r, p.get('select'))));
    }

    // Escrituras de products: solo admin/developer (RLS de la Fase 12) + los CHECK de la tabla.
    if (table === 'products' && ['POST', 'PATCH', 'DELETE'].includes(req.method)) {
      if (!user) return send(res, 401, { code: 'PGRST301', message: 'JWT required' });
      if (!isStaff(user)) return send(res, 403, { code: '42501', message: 'new row violates row-level security policy for table "products"' });
      const EDITABLE = ['title', 'description', 'image_url', 'price_cents', 'stock', 'category', 'sort_order', 'is_active', 'tax_rate_bps'];
      const checkFail = () => send(res, 400, { code: '23514', message: 'new row for relation "products" violates check constraint' });
      const valid = (v) => (!('title' in v) || (typeof v.title === 'string' && v.title.trim() !== '' && v.title.length <= 150))
        && (!('price_cents' in v) || (Number.isInteger(v.price_cents) && v.price_cents >= 0))
        && (!('stock' in v) || v.stock === null || (Number.isInteger(v.stock) && v.stock >= 0))
        && (!('tax_rate_bps' in v) || (Number.isInteger(v.tax_rate_bps) && v.tax_rate_bps >= 0 && v.tax_rate_bps <= 2500));
      const out = (rows) => reply(rows.map((r) => shapeProduct(r, p.get('select'))));
      if (req.method === 'POST') {
        const body = await readBody(req);
        const fields = Object.fromEntries(Object.entries(body).filter(([k]) => EDITABLE.includes(k)));
        if (!valid(fields) || !('title' in fields) || !('price_cents' in fields)) return checkFail();
        const row = { description: null, image_url: null, stock: null, category: null, sort_order: 0, is_active: false, tax_rate_bps: 2100, ...fields, id: randomUUID(), created_at: new Date().toISOString() };
        db.products.push(row);
        db.log.products.push({ op: 'insert', id: row.id });
        return out([row]);
      }
      const targets = applyFilters(db.products, p);
      if (req.method === 'PATCH') {
        const body = await readBody(req);
        const fields = Object.fromEntries(Object.entries(body).filter(([k]) => EDITABLE.includes(k)));
        if (!valid(fields)) return checkFail();
        for (const r of targets) Object.assign(r, fields);
        if (targets.length) db.log.products.push({ op: 'update', id: targets[0].id, fields: Object.keys(fields) });
        return out(targets);
      }
      db.products = db.products.filter((r) => !targets.includes(r));
      db.variants = db.variants.filter((v) => !targets.some((t) => t.id === v.product_id)); // ON DELETE CASCADE
      if (targets.length) db.log.products.push({ op: 'delete', id: targets[0].id });
      return out(targets);
    }

    if (table === 'profiles' && req.method === 'GET') {
      if (!user) return send(res, 200, []);
      const cols = (p.get('select') || 'display_name').split(',');
      return reply(applyFilters([{ id: user.id, display_name: user.name || null, role: user.role }], p).map((r) => pick(r, cols)));
    }
    if (table === 'profiles' && req.method === 'PATCH') {
      if (!user) return send(res, 401, { code: 'PGRST301', message: 'JWT required' });
      const patch = await readBody(req);
      if ('role' in patch) return send(res, 403, { code: '42501', message: 'permission denied for table profiles' });
      user.name = patch.display_name ?? '';
      return send(res, 204);
    }

    if (table === 'video_progress' && req.method === 'GET') {
      if (!user) return send(res, 200, []);
      const mine = [...db.progress.values()].filter((r) => r.user_id === user.id);
      const select = p.get('select') || '';
      const embed = /classes\(([^)]*)\)/.exec(select);
      const baseCols = select.replace(/,?classes\([^)]*\)/, '').split(',').filter(Boolean);
      const rows = applyFilters(mine, p).map((r) => ({
        ...pick(r, baseCols),
        ...(embed ? { classes: (() => { const c = db.classes.find((x) => x.id === r.class_id && x.is_published); return c ? pick(classPublic(c), embed[1].split(',')) : null; })() } : {}),
      }));
      return reply(rows);
    }

    // Comentarios de la comunidad (Fases 26-27): misma regla que la RLS y los privilegios por columna de la migración
    if (table === 'testimonials') {
      const staff = isStaff(user);
      const rpcErr = (status, code, message) => send(res, status, { code, message });
      const PUBLIC = ['id', 'author_name', 'body', 'rating', 'created_at'];
      const cols = (p.get('select') || 'id').split(',');
      const readable = (r) => r.status === 'approved' || (Boolean(user) && (r.user_id === user.id || staff));
      const writable = (r) => Boolean(user) && (r.user_id === user.id || staff);
      const log = (op, extra = {}) => db.log.testimonials.push({ op, by: user?.id ?? null, ...extra });
      const wantsRows = /return=representation/.test(req.headers.prefer || '');
      if (req.method === 'GET') {
        if (!user && cols.some((c) => !PUBLIC.includes(c))) return rpcErr(401, '42501', 'permission denied for table testimonials');
        return reply(applyFilters(db.testimonials.filter(readable), p).map((r) => pick(r, cols)));
      }
      if (!user) return rpcErr(401, '42501', 'permission denied for table testimonials');
      if (req.method === 'POST') {
        const b = await readBody(req);
        if (Object.keys(b).some((k) => !['body', 'rating'].includes(k))) return rpcErr(403, '42501', 'permission denied for table testimonials');
        if (isBanned(user) && !staff) return rpcErr(400, 'YP001', 'account suspended');
        const text = String(b.body ?? '').trim();
        if (text.length < 10 || text.length > 600 || (b.rating != null && !(b.rating >= 1 && b.rating <= 5))) return rpcErr(400, '23514', 'violates check constraint');
        if (db.testimonials.some((r) => r.user_id === user.id)) return rpcErr(409, '23505', 'duplicate key value violates unique constraint');
        const flagged = containsBannedWord(text);
        const row = { id: randomUUID(), user_id: user.id, author_name: user.name || 'Alumno/a', body: text, rating: b.rating ?? null, status: flagged ? 'hidden' : 'approved', moderated: false, created_at: new Date().toISOString() };
        if (flagged && !staff) { user.banned_until = Date.now() + SUSPENSION_MS; log('suspend', { id: row.id }); }
        db.testimonials.push(row); log('insert', { id: row.id });
        return reply([pick(row, cols)]);
      }
      const targets = applyFilters(db.testimonials.filter((r) => readable(r) && writable(r)), p);
      if (req.method === 'PATCH') {
        const b = await readBody(req);
        if (isBanned(user) && !staff) return rpcErr(400, 'YP001', 'account suspended');
        if ('status' in b && !staff) return rpcErr(403, '42501', 'only staff can change the status of a testimonial');
        for (const t of targets) {
          const content = ('body' in b && String(b.body).trim() !== t.body) || ('rating' in b && b.rating !== t.rating);
          Object.assign(t, { ...(b.body != null ? { body: String(b.body).trim() } : {}), ...('rating' in b ? { rating: b.rating } : {}), ...('status' in b ? { status: b.status } : {}) });
          if ('status' in b && staff) t.moderated = true;
          else if (content && !staff) {
            // Como el trigger: con palabra prohibida (o si la gestión lo había ocultado) queda oculto; con texto limpio se publica solo.
            const flagged = containsBannedWord(t.body);
            if (flagged) { user.banned_until = Date.now() + SUSPENSION_MS; log('suspend', { id: t.id }); }
            if (flagged || (t.status === 'hidden' && t.moderated)) t.status = 'hidden';
            else { t.status = 'approved'; t.moderated = false; }
          }
          log('update', { id: t.id, status: t.status });
        }
        return reply(targets.map((t) => pick(t, cols)));
      }
      if (req.method === 'DELETE') {
        db.testimonials = db.testimonials.filter((x) => !targets.includes(x));
        for (const t of targets) log('delete', { id: t.id });
        return wantsRows ? reply(targets.map((t) => pick(t, cols))) : send(res, 204);
      }
    }

    // Pedidos y suscripciones: la RLS deja ver solo las propias (Fases 24-25)
    if (table === 'orders' && req.method === 'GET') {
      if (!user) return send(res, 200, []);
      const select = p.get('select') || '';
      const baseCols = select.replace(/,?order_items\([^)]*\)/, '').split(',').filter(Boolean);
      return reply(applyFilters(db.orders.filter((o) => o.user_id === user.id), p).map((o) => ({ ...pick(o, baseCols), order_items: o.order_items ?? [] })));
    }
    if (table === 'subscription_tiers' && req.method === 'GET') { // público: los 3 niveles (el id del plan de PayPal no sale)
      const cols = (p.get('select') || '').split(',').filter(Boolean);
      return reply(db.tiers.map((t) => pick({ ...t, plan_ready: !!t.current_plan_id }, cols)));
    }
    if (table === 'subscriptions' && req.method === 'GET') {
      if (!user) return send(res, 200, []);
      const cols = (p.get('select') || '').split(',').filter(Boolean);
      return reply(applyFilters(db.subscriptions.filter((x) => x.user_id === user.id), p).map((r) => pick(r, cols)));
    }

    // ------------------------------------------------------------------ profesores y agenda (misma regla que las políticas RLS)
    const isTeacher = (u) => Boolean(u) && db.teachers.some((t) => t.profile_id === u.id && t.is_active);
    const rpcErr = (status, code, message) => send(res, status, { code, message });
    // PostgREST devuelve un valor escalar (texto) como JSON con su Content-Type: "booked"
    const scalar = (value) => send(res, 200, JSON.stringify(value), { 'Content-Type': 'application/json' });
    const sessionView = (s, u) => ({
      id: s.id, teacher_id: s.teacher_id, title: s.title, level: s.level, mode: s.mode, starts_at: s.starts_at, duration_minutes: s.duration_minutes, capacity: s.capacity,
      booked: db.bookings.filter((b) => b.session_id === s.id).length, mine: Boolean(u) && db.bookings.some((b) => b.session_id === s.id && b.user_id === u.id),
    });

    if (table === 'teachers' && req.method === 'GET') {
      const cols = (p.get('select') || 'profile_id').split(',');
      const visible = db.teachers.filter((t) => t.is_active || (user && (t.profile_id === user.id || isStaff(user))));
      return reply(applyFilters(visible, p).map((r) => pick(r, cols)));
    }
    if (table === 'teachers' && req.method === 'PATCH') {
      if (!user) return rpcErr(401, 'PGRST301', 'JWT required');
      const body = await readBody(req);
      const allowed = ['public_name', 'bio', 'photo_url', 'specialties'];
      if (Object.keys(body).some((k) => !allowed.includes(k))) return rpcErr(403, '42501', 'permission denied for table teachers');
      const targets = applyFilters(db.teachers, p).filter((t) => t.profile_id === user.id || isStaff(user)); // RLS: solo SU fila (o la gestión)
      for (const t of targets) Object.assign(t, body);
      db.log.teachers.push({ op: 'update', ids: targets.map((t) => t.profile_id), fields: Object.keys(body) });
      return reply(targets.map((t) => pick(t, (p.get('select') || 'profile_id').split(','))));
    }
    if (table === 'live_sessions') {
      if (!user) return rpcErr(401, 'PGRST301', 'JWT required');
      const mine = (row) => row.teacher_id === user.id || isStaff(user);
      if (req.method === 'POST') {
        const b = await readBody(req);
        if (!((b.teacher_id === user.id && isTeacher(user)) || isStaff(user))) return rpcErr(403, '42501', 'new row violates row-level security policy for table "live_sessions"');
        if (!db.teachers.some((t) => t.profile_id === b.teacher_id)) return rpcErr(409, '23503', 'violates foreign key constraint');
        if (!b.title || !b.starts_at || !(b.duration_minutes >= 15 && b.duration_minutes <= 240)) return rpcErr(400, '23514', 'violates check constraint');
        const row = { id: randomUUID(), level: 'todos', mode: 'live', capacity: null, is_published: true, created_at: new Date().toISOString(), ...b };
        db.liveSessions.push(row); db.log.sessions.push({ op: 'insert', id: row.id });
        return reply([pick(row, (p.get('select') || 'id').split(','))]);
      }
      const targets = applyFilters(db.liveSessions, p).filter(mine);
      if (req.method === 'PATCH') {
        const b = await readBody(req);
        for (const t of targets) Object.assign(t, b);
        db.log.sessions.push({ op: 'update', ids: targets.map((t) => t.id) });
        return reply(targets.map((t) => pick(t, (p.get('select') || 'id').split(','))));
      }
      if (req.method === 'DELETE') {
        db.liveSessions = db.liveSessions.filter((x) => !targets.includes(x));
        db.bookings = db.bookings.filter((x) => !targets.some((t) => t.id === x.session_id)); // ON DELETE CASCADE
        db.log.sessions.push({ op: 'delete', ids: targets.map((t) => t.id) });
        return send(res, 204);
      }
      if (req.method === 'GET') return reply(targets.map((r) => pick(r, (p.get('select') || 'id').split(','))));
    }
    if (table === 'rpc/my_suspension' && req.method === 'POST') {
      if (!user) return send(res, 401, { code: '42501', message: 'permission denied for function my_suspension' });
      // PostgREST devuelve el escalar como JSON ("2026-…" o null), no como texto suelto
      return send(res, 200, JSON.stringify(isBanned(user) ? new Date(user.banned_until).toISOString() : null), { 'Content-Type': 'application/json' });
    }
    if (table === 'rpc/live_agenda' && req.method === 'POST') {
      const { p_teacher: teacher, p_from: from, p_to: to } = await readBody(req);
      const start = Math.max(new Date(from).getTime(), Date.now());
      const end = Math.min(new Date(to).getTime(), new Date(from).getTime() + 92 * 24 * HOUR);
      const rows = db.liveSessions
        .filter((s) => s.is_published && db.teachers.some((t) => t.profile_id === s.teacher_id && t.is_active))
        .filter((s) => (!teacher || s.teacher_id === teacher) && new Date(s.starts_at).getTime() >= start && new Date(s.starts_at).getTime() < end)
        .sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at));
      return send(res, 200, rows.map((s) => sessionView(s, user)));
    }
    if (table === 'rpc/book_live_session' && req.method === 'POST') {
      if (!user) return rpcErr(401, '42501', 'permission denied for function book_live_session');
      const { p_session: id } = await readBody(req);
      const s = db.liveSessions.find((x) => x.id === id);
      if (!s || !s.is_published || !db.teachers.some((t) => t.profile_id === s.teacher_id && t.is_active)) return rpcErr(404, 'P0002', 'session not found');
      if (new Date(s.starts_at) <= new Date()) return rpcErr(400, '22023', 'session already started');
      if (db.bookings.some((b) => b.session_id === id && b.user_id === user.id)) return scalar('already_booked');
      if (s.capacity !== null && db.bookings.filter((b) => b.session_id === id).length >= s.capacity) return rpcErr(400, '23514', 'session full');
      db.bookings.push({ id: randomUUID(), session_id: id, user_id: user.id, created_at: new Date().toISOString() });
      db.log.bookings.push({ op: 'book', session: id, user: user.email });
      return scalar('booked');
    }
    if (table === 'rpc/cancel_live_booking' && req.method === 'POST') {
      if (!user) return rpcErr(401, '42501', 'permission denied for function cancel_live_booking');
      const { p_session: id } = await readBody(req);
      const s = db.liveSessions.find((x) => x.id === id);
      if (s && new Date(s.starts_at) > new Date()) {
        db.bookings = db.bookings.filter((b) => !(b.session_id === id && b.user_id === user.id));
        db.log.bookings.push({ op: 'cancel', session: id, user: user.email });
      }
      return send(res, 204);
    }
    if (table === 'rpc/my_live_bookings' && req.method === 'POST') {
      if (!user) return rpcErr(401, '42501', 'permission denied for function my_live_bookings');
      const rows = db.bookings.filter((b) => b.user_id === user.id).map((b) => db.liveSessions.find((s) => s.id === b.session_id)).filter(Boolean)
        .sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at))
        .map((s) => ({ session_id: s.id, title: s.title, level: s.level, mode: s.mode, starts_at: s.starts_at, duration_minutes: s.duration_minutes, teacher_name: db.teachers.find((t) => t.profile_id === s.teacher_id)?.public_name ?? '' }));
      return send(res, 200, rows);
    }
    if (table === 'rpc/teacher_agenda' && req.method === 'POST') {
      const { p_teacher: teacher, p_from: from, p_to: to } = await readBody(req);
      if (!user || !(teacher === user.id || isStaff(user))) return rpcErr(403, '42501', 'not allowed');
      const rows = db.liveSessions.filter((s) => s.teacher_id === teacher && new Date(s.starts_at) >= new Date(from) && new Date(s.starts_at) < new Date(to))
        .sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at))
        .map((s) => ({
          id: s.id, title: s.title, level: s.level, mode: s.mode, starts_at: s.starts_at, duration_minutes: s.duration_minutes, capacity: s.capacity, is_published: s.is_published,
          students: db.bookings.filter((b) => b.session_id === s.id).map((b) => ({ id: b.user_id, name: [...db.users.values()].find((u) => u.id === b.user_id)?.name || 'Alumno/a', booked_at: b.created_at })),
        }));
      return send(res, 200, rows);
    }
    if (table === 'rpc/add_teacher_by_email' && req.method === 'POST') {
      if (!isDeveloper(user)) return rpcErr(403, '42501', 'developer role required');
      const { p_email: email, p_also_admin: alsoAdmin } = await readBody(req);
      const u = [...db.users.values()].find((x) => x.email === String(email).trim().toLowerCase());
      if (!u) return rpcErr(404, 'P0002', 'user not found');
      u.role = u.role === 'admin' || u.role === 'developer' ? u.role : alsoAdmin ? 'admin' : u.role === 'user' || !u.role ? 'profesor' : u.role;
      const row = db.teachers.find((t) => t.profile_id === u.id);
      if (row) row.is_active = true;
      else db.teachers.push({ profile_id: u.id, public_name: u.name || 'Profesor/a', bio: null, photo_url: null, specialties: [], is_active: true, created_at: new Date().toISOString() });
      return scalar(u.role);
    }
    if (table === 'rpc/set_teacher_active' && req.method === 'POST') {
      if (!isDeveloper(user)) return rpcErr(403, '42501', 'developer role required');
      const { p_target: id, p_active: active } = await readBody(req);
      const row = db.teachers.find((t) => t.profile_id === id);
      if (!row) return rpcErr(404, 'P0002', 'user not found');
      row.is_active = active;
      return send(res, 204);
    }

    return send(res, 404, { message: `relation ${table} not found` });
  }

  function canAccess(user, c) {
    if (user.role === 'admin' || user.role === 'developer') return true;
    if (!c.is_published || c.video_status !== 'ready') return false;
    // Un video de un curso hereda el acceso del CURSO (publicado, gratis, comprado o cubierto por el nivel de la suscripción).
    const parent = c.course_id ? db.classes.find((x) => x.id === c.course_id) : null;
    if (c.course_id && !parent?.is_published) return false;
    const target = parent ?? c;
    if (target.access_level === 'public') return true; // se ve con o sin cuenta
    const tierOk = (parent || c.kind === 'course') && (db.subTier?.[user.id] ?? 0) >= (target.min_tier ?? 1);
    return target.access_level === 'free' || db.entitlements.has(`${user.id}|${target.id}`) || Boolean(tierOk);
  }

  // ------------------------------------------------------------------ Edge Function: contrato de `playback`
  async function playback(req, res) {
    const fail = (status, code, message) => send(res, status, { error: { code, message } });
    const hasAuth = Boolean(req.headers.authorization);
    const user = hasAuth ? bearerUser(req) : { id: null, role: 'anon' }; // sin Authorization: solo videos públicos
    if (!user) return fail(401, 'unauthenticated', 'Invalid or expired session');
    const { class_id: classId } = await readBody(req);
    if (!hasAuth) {
      const pub = db.classes.find((x) => x.id === classId);
      if (!pub || pub.access_level !== 'public' || !pub.is_published || pub.video_status !== 'ready') return fail(401, 'unauthenticated', 'Missing or invalid Authorization header');
    }
    db.log.playbackCalls.push({ at: Date.now(), classId, userId: user.id });
    const force = db.behavior.playbackForce;
    if (force) return fail(force.status, force.code, force.code);
    const c = db.classes.find((x) => x.id === classId);
    if (!c || !canAccess(user, c)) return fail(403, 'no_access', "You don't have access to this class");
    if (!c.r2_object_key) return fail(409, 'video_not_ready', 'The video is not ready yet'); // un curso no tiene video propio
    const ttl = db.behavior.firstTtl != null ? db.behavior.firstTtl : db.behavior.playbackTtl;
    db.behavior.firstTtl = null; // de un solo uso
    const expiresAt = Math.floor(Date.now() / 1000) + ttl;
    const sig = createHmac('sha256', R2_SECRET).update(`${c.r2_object_key}:${expiresAt}`).digest('base64url');
    const prog = db.progress.get(`${user.id}|${c.id}`);
    const s = prog?.progress_seconds ?? 0;
    const finished = c.duration_seconds != null && s >= c.duration_seconds * 0.95;
    return send(res, 200, {
      class_id: c.id, title: c.title, duration_seconds: c.duration_seconds,
      video_url: `${origin.cdn}/${c.r2_object_key}?X-Amz-Expires=${ttl}&X-Amz-Signature=${sig}&X-Amz-ExpiresAt=${expiresAt}`,
      expires_at: expiresAt, resume_seconds: s < 5 || finished ? 0 : s, completed: prog?.completed ?? false,
    });
  }


  // ------------------------------------------------------------------ Storage simulado (bucket público `product-images`)
  const multipartFile = (buf, contentType) => {
    const boundary = /boundary=([^;]+)/.exec(contentType || '')?.[1];
    if (!boundary) return { type: contentType || 'application/octet-stream', data: buf };
    const delim = Buffer.from(`--${boundary}`);
    let from = buf.indexOf(delim);
    while (from >= 0) {
      const next = buf.indexOf(delim, from + delim.length);
      if (next < 0) break;
      const part = buf.subarray(from + delim.length + 2, next - 2); // sin CRLF inicial ni final
      const split = part.indexOf('\r\n\r\n');
      const head = part.subarray(0, split).toString();
      if (/filename=/.test(head)) return { type: /content-type:\s*([^\r\n]+)/i.exec(head)?.[1] || 'application/octet-stream', data: part.subarray(split + 4) };
      from = next;
    }
    return { type: 'application/octet-stream', data: buf };
  };
  const denied = (res) => send(res, 403, { statusCode: '403', error: 'Unauthorized', message: 'new row violates row-level security policy' });

  async function storage(req, res, url) {
    const user = bearerUser(req);
    const path = decodeURIComponent(url.pathname.replace('/storage/v1/object/', ''));
    if (req.method === 'GET' && path.startsWith('public/')) {
      const file = db.storage.get(path.replace('public/', ''));
      if (!file) return send(res, 404, { statusCode: '404', error: 'not_found', message: 'Object not found' });
      res.writeHead(200, { ...CORS, 'Content-Type': file.type, 'Cache-Control': 'no-store' });
      return res.end(file.data);
    }
    const bucketOf = (pth) => ['product-images', 'class-thumbnails', 'teacher-photos'].find((b) => pth === b || pth.startsWith(`${b}/`));
    // teacher-photos: cada profesor escribe SOLO en su carpeta <uid>/…; la gestión en cualquiera (como las políticas de Storage).
    const teacherPhotoOk = (pth) => isStaff(user) || (db.teachers.some((t) => t.profile_id === user?.id && t.is_active) && pth.split('/')[1] === user.id);
    if (req.method === 'DELETE' && bucketOf(path) === path) {
      if (path === 'teacher-photos' ? !(user && db.teachers.some((t) => t.profile_id === user.id && t.is_active)) && !isStaff(user) : !isStaff(user)) return denied(res);
      const { prefixes = [] } = await readBody(req);
      for (const key of prefixes) { db.storage.delete(`${path}/${key}`); db.log.storage.push({ op: 'delete', path: key }); }
      return send(res, 200, prefixes.map((name) => ({ name })));
    }
    if (['POST', 'PUT'].includes(req.method) && bucketOf(path)) {
      // storageReject simula lo que Storage devuelve de verdad: 'rls' = sin permiso · 'size' = pasa el tope del bucket · 'bucket' = no existe
      if (db.behavior.storageReject === 'rls') { req.resume(); return denied(res); }
      if (db.behavior.storageReject === 'size') { req.resume(); return send(res, 413, { statusCode: '413', error: 'Payload too large', message: 'The object exceeded the maximum allowed size' }); }
      if (db.behavior.storageReject === 'bucket') { req.resume(); return send(res, 404, { statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' }); }
      if (bucketOf(path) === 'teacher-photos' ? !teacherPhotoOk(path) : !isStaff(user)) return denied(res);
      const file = multipartFile(await readRaw(req), req.headers['content-type']);
      if (file.data.length > 2 * 1024 * 1024 || !/^image\/(jpeg|png|webp)$/.test(file.type)) return send(res, 400, { statusCode: '415', error: 'invalid_mime_type', message: 'mime type not supported or file too large' });
      db.storage.set(path, file);
      db.log.storage.push({ op: 'upload', path: path.replace(/^(product-images|class-thumbnails|teacher-photos)\//, ''), type: file.type, bytes: file.data.length });
      return send(res, 200, { Key: path });
    }
    return send(res, 404, { message: 'not found' });
  }

  // ------------------------------------------------------------------ Edge Functions de administración (contrato de admin-*)
  const fnFail = (res, status, code, message) => send(res, status, { error: { code, message } });
  const uploadUrl = (key) => {
    const expire = Math.floor(Date.now() / 1000) + 900;
    const sig = createHmac('sha256', R2_SECRET).update(`PUT:${key}:${expire}`).digest('base64url');
    return { url: `${origin.cdn}/${key}?X-Amz-Signature=${sig}&X-Amz-ExpiresAt=${expire}`, key, expire };
  };
  async function adminFn(name, req, res) {
    const user = bearerUser(req);
    if (!user) return fnFail(res, 401, 'unauthenticated', 'Invalid or expired session');
    // Subir es solo del developer; sincronizar y borrar, del personal de gestión (admin o developer).
    if (name === 'admin-create-upload') {
      if (!isDeveloper(user)) return fnFail(res, 403, 'developer_only', 'Developer access required');
    } else if (!isStaff(user)) return fnFail(res, 403, 'admin_only', 'Admin access required');
    const body = await readBody(req);
    const find = () => db.classes.find((c) => c.id === body.class_id);
    const now = new Date().toISOString();

    if (name === 'admin-create-upload') {
      if (!body.class_id && (typeof body.title !== 'string' || body.title.trim() === '')) return fnFail(res, 400, 'invalid_input', 'title is required');
      let row = body.class_id ? find() : null;
      let resumed = false;
      if (body.class_id && !row) return fnFail(res, 404, 'class_not_found', 'Class not found');
      if (!row) {
        row = {
          id: randomUUID(), title: body.title.trim(), description: body.description ?? null, thumbnail_url: null, level: body.level || 'todos',
          category: body.category ?? null, access_level: body.access_level || 'free', sort_order: Number(body.sort_order) || 0, duration_seconds: null,
          is_published: false, published_at: null, video_status: 'pending', created_at: now, updated_at: now,
          r2_object_key: `classes/${randomUUID()}/${randomUUID()}.mp4`,
          kind: 'video', course_id: body.course_id ?? null,
        };
        // La base (trigger classes_check_course_parent) exige que course_id sea un curso.
        if (row.course_id && !db.classes.some((c) => c.id === row.course_id && c.kind === 'course')) return fnFail(res, 500, 'internal_error', 'course_id must point to a course');
        db.classes.push(row);
      } else if (row.r2_object_key && (row.video_status === 'ready' || row.video_status === 'processing')) {
        return fnFail(res, 409, 'video_already_attached', 'This class already has a video');
      } else if (row.r2_object_key && row.video_status !== 'failed') {
        resumed = true; // misma key, URL firmada nueva
      } else {
        if (row.r2_object_key) db.r2objects.delete(row.r2_object_key); // el video fallido anterior se borra
        Object.assign(row, { r2_object_key: `classes/${row.id}/${randomUUID()}.mp4`, video_status: 'pending', updated_at: now });
      }
      db.log.classes.push({ op: resumed ? 'upload_resumed' : 'upload_prepared', id: row.id });
      return send(res, 200, { class: classPublic(row), upload: uploadUrl(row.r2_object_key), resumed });
    }

    const row = find();
    if (!row) return fnFail(res, 404, 'class_not_found', 'Class not found');

    if (name === 'admin-sync-video') {
      if (!row.r2_object_key) return fnFail(res, 409, 'no_video', 'This class has no video yet');
      const exists = db.r2objects.has(row.r2_object_key);
      let status = row.video_status;
      if (exists) status = 'ready';
      else if (status !== 'pending' && status !== 'failed') status = 'failed';
      if (exists && body.duration_seconds != null) row.duration_seconds = Math.round(Number(body.duration_seconds));
      if (status !== 'ready' && row.is_published) { row.is_published = false; row.published_at = null; }
      row.video_status = status;
      row.updated_at = now;
      db.log.classes.push({ op: 'sync', id: row.id, status });
      return send(res, 200, { class: classPublic(row), object_found: exists });
    }

    if (name === 'admin-delete-class') {
      const hadVideo = Boolean(row.r2_object_key && db.r2objects.delete(row.r2_object_key));
      db.classes = db.classes.filter((c) => c !== row);
      for (const k of [...db.progress.keys()]) if (k.endsWith(`|${row.id}`)) db.progress.delete(k);
      for (const k of [...db.entitlements]) if (k.endsWith(`|${row.id}`)) db.entitlements.delete(k);
      db.log.classes.push({ op: 'delete', id: row.id });
      return send(res, 200, { deleted: true, class_id: row.id, video_deleted: hadVideo });
    }
    return fnFail(res, 404, 'not_found', 'unknown function');
  }

  // ------------------------------------------------------------------ servidores
  const api = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin.api);
    if (req.method === 'OPTIONS') return send(res, 204);
    try {
      if (url.pathname === '/__test/reset') { db = seed(); return send(res, 200, { ok: true }); }
      if (url.pathname === '/__test/behavior') { Object.assign(db.behavior, await readBody(req)); return send(res, 200, db.behavior); }
      if (url.pathname === '/__test/state') return send(res, 200, { log: db.log, progress: [...db.progress.values()], recoveries: db.recoveries, users: [...db.users.values()].map((u) => ({ email: u.email, name: u.name, metadata: u.metadata, role: u.role ?? 'user', banned_until: u.banned_until ?? null })), teachers: db.teachers, products: db.products, testimonials: db.testimonials, variants: db.variants, classes: db.classes, r2objects: [...db.r2objects.keys()], storageKeys: [...db.storage.keys()] });
      // Siembra un curso publicado con N videos publicados (y su orden). Devuelve { course, lessons }.
      if (url.pathname === '/__test/course') {
        const b = await readBody(req);
        const now = new Date().toISOString();
        const common = { description: null, thumbnail_url: null, level: 'todos', category: null, duration_seconds: 12, created_at: now, updated_at: now, is_published: true, published_at: now };
        const course = { ...common, id: randomUUID(), kind: 'course', course_id: null, title: b.title ?? 'Curso de prueba', access_level: b.access_level ?? 'restricted', min_tier: b.min_tier ?? 2, price_cents: b.price_cents ?? 5000, tax_rate_bps: 2100, sort_order: 5, video_status: 'ready', r2_object_key: null, duration_seconds: null, category: 'Cursos', is_published: b.is_published ?? true };
        db.classes.push(course);
        const lessons = (b.lessons ?? ['Clase 1', 'Clase 2', 'Clase 3']).map((title, i) => {
          const key = `classes/${randomUUID()}/video.mp4`;
          const row = { ...common, id: randomUUID(), kind: 'video', course_id: course.id, title, access_level: 'free', sort_order: i + 1, video_status: 'ready', r2_object_key: key };
          db.classes.push(row);
          db.r2objects.set(key, 1);
          return row;
        });
        return send(res, 200, { course, lessons });
      }
      if (url.pathname === '/__test/class') { const b = await readBody(req); const row = db.classes.find((x) => x.id === b.id); if (row) Object.assign(row, b.patch); return send(res, 200, { ok: !!row }); }
      if (url.pathname === '/__test/subscribe') { const b = await readBody(req); const id = [...db.users.values()].find((u) => u.email === b.email)?.id; db.subTier = { ...db.subTier, [id]: b.tier }; return send(res, 200, { ok: true }); }
      if (url.pathname === '/__test/entitle') { const b = await readBody(req); db.entitlements.add(`${[...db.users.values()].find((u) => u.email === b.email)?.id}|${b.classId}`); return send(res, 200, { ok: true }); }
      if (url.pathname === '/__test/product') { const b = await readBody(req); const row = db.products.find((x) => x.id === b.id); if (row) Object.assign(row, b.patch); return send(res, 200, { ok: !!row }); }
      if (url.pathname === '/__test/variants') { // prepara talles directamente: { productId, rows:[{size, stock}] }
        const b = await readBody(req);
        db.variants = db.variants.filter((v) => v.product_id !== b.productId);
        b.rows.forEach((r, i) => db.variants.push({ id: randomUUID(), product_id: b.productId, size: r.size, stock: r.stock ?? null, sort_order: i, created_at: new Date().toISOString() }));
        return send(res, 200, variantsOf(b.productId));
      }
      if (url.pathname === '/__test/teacher') { // convierte a una persona registrada en profesora: { email, name?, bio? }
        const b = await readBody(req); const u = [...db.users.values()].find((x) => x.email === b.email);
        if (u) db.teachers.push({ profile_id: u.id, public_name: b.name || u.name || 'Profesor/a', bio: b.bio ?? null, photo_url: null, specialties: [], is_active: true, created_at: new Date().toISOString() });
        return send(res, 200, { id: u?.id ?? null });
      }
      if (url.pathname === '/__test/session') { const b = await readBody(req); db.liveSessions.push({ id: randomUUID(), level: 'todos', mode: 'live', duration_minutes: 60, capacity: null, is_published: true, created_at: new Date().toISOString(), ...b }); return send(res, 200, {}); }
      if (url.pathname === '/__test/account') { // siembra datos propios: { email, progress:[{classId,seconds,completed,at}], orders:[...], subscription:{...} }
        const b = await readBody(req); const u = [...db.users.values()].find((x) => x.email === b.email);
        for (const r of b.progress ?? []) db.progress.set(`${u.id}|${r.classId}`, { user_id: u.id, class_id: r.classId, progress_seconds: r.seconds, completed: !!r.completed, last_watched_at: r.at || new Date().toISOString() });
        for (const o of b.orders ?? []) db.orders.push({ id: randomUUID(), user_id: u.id, kind: 'shop', status: 'paid', total_cents: 0, tax_cents: 0, refunded_cents: 0, created_at: new Date().toISOString(), paid_at: null, order_items: [], ...o });
        if (b.subscription) db.subscriptions.push({ id: randomUUID(), user_id: u.id, paypal_subscription_id: 'I-TEST', status: 'active', current_period_end: null, last_payment_at: null, cancelled_at: null, created_at: new Date().toISOString(), ...b.subscription });
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/functions/v1/paypal-cancel-subscription') {
        const u = bearerUser(req); if (!u) return send(res, 401, { error: { code: 'unauthenticated', message: 'x' } });
        const sub = db.subscriptions.find((x) => x.user_id === u.id && ['active', 'suspended'].includes(x.status));
        db.log.cancelSubscriptions++;
        if (sub) { sub.status = 'cancelled'; sub.cancelled_at = new Date().toISOString(); }
        return send(res, 200, { ok: true, status: 'cancelled' });
      }
      if (url.pathname === '/__test/testimonial') { // siembra un comentario: { author_name, body, rating?, status?, email? }
        const b = await readBody(req); const u = [...db.users.values()].find((x) => x.email === b.email);
        db.testimonials.push({ id: randomUUID(), user_id: u?.id ?? randomUUID(), rating: null, status: 'pending', created_at: new Date().toISOString(), ...b, email: undefined });
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/__test/testimonial-set') { // cambia el estado desde "la base" (simula a la gestión): { author_name, status }
        const b = await readBody(req); const t = db.testimonials.find((x) => x.author_name === b.author_name);
        if (t) t.status = b.status; return send(res, 200, { ok: !!t });
      }
      if (url.pathname === '/__test/promote') { const b = await readBody(req); const u = [...db.users.values()].find((u) => u.email === b.email); if (u) u.role = b.role; return send(res, 200, { ok: true }); }
      if (url.pathname.startsWith('/auth/v1/')) return await auth(req, res, url);
      if (url.pathname.startsWith('/rest/v1/')) return await rest(req, res, url);
      if (url.pathname.startsWith('/storage/v1/object/')) return await storage(req, res, url);
      if (url.pathname === '/functions/v1/health') return send(res, 200, { ok: true });
      if (url.pathname === '/auth/v1/settings') return send(res, 200, { external: { email: true }, disable_signup: false, mailer_autoconfirm: false });
      if (url.pathname === '/functions/v1/playback') return await playback(req, res);
      if (['admin-create-upload', 'admin-sync-video', 'admin-delete-class'].includes(url.pathname.split('/').pop()) && url.pathname.startsWith('/functions/v1/')) return await adminFn(url.pathname.split('/').pop(), req, res);
      return send(res, 404, { message: 'not found' });
    } catch (e) { console.error('[fake-backend]', e); return send(res, 500, { message: String(e) }); }
  });

  // R2 simulado: exige la firma en la query (como el SigV4 real) y sirve un único archivo con Range.
  const cdn = http.createServer((req, res) => {
    const url = new URL(req.url, origin.cdn);
    const key = decodeURIComponent(url.pathname.slice(1));
    const record = (status) => db.log.r2.push({ status, key, at: Date.now() });
    const h = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, PUT, OPTIONS' };
    if (req.method === 'OPTIONS') { res.writeHead(204, h); return res.end(); }
    const deny = (status, why) => { record(status); res.writeHead(status, h); res.end(why); };
    const sig = url.searchParams.get('X-Amz-Signature');
    const expiresAt = Number(url.searchParams.get('X-Amz-ExpiresAt'));
    if (!sig || !expiresAt) return deny(403, 'signature required');
    if (req.method === 'PUT') { // subida directa del navegador (URL prefirmada de admin-create-upload)
      const putSig = createHmac('sha256', R2_SECRET).update(`PUT:${key}:${expiresAt}`).digest('base64url');
      if (sig !== putSig) return deny(403, 'bad signature');
      if (expiresAt < Math.floor(Date.now() / 1000)) return deny(403, 'expired');
      if (db.behavior.uploadFail) { req.resume(); return deny(500, 'upload failed (test)'); }
      readRaw(req).then((buf) => { db.r2objects.set(key, buf.length); record(200); res.writeHead(200, { ...h, ETag: '"e2e"' }); res.end(); });
      return;
    }
    const expected = createHmac('sha256', R2_SECRET).update(`${key}:${expiresAt}`).digest('base64url');
    if (sig !== expected) return deny(403, 'bad signature');
    if (expiresAt < Math.floor(Date.now() / 1000)) return deny(403, 'expired');
    if (db.behavior.cdnRejectAll) return deny(403, 'rejected by test');
    const file = normalize(mediaFile); // todas las clases de prueba comparten el mismo mp4 de fixture
    if (!existsSync(file) || !statSync(file).isFile()) { record(404); res.writeHead(404, h); return res.end(); }
    const size = statSync(file).size;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    record(range ? 206 : 200);
    if (range) {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Number(range[2]) : size - 1;
      res.writeHead(206, { ...h, 'Content-Type': MIME['.mp4'], 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...h, 'Content-Type': MIME['.mp4'], 'Accept-Ranges': 'bytes', 'Content-Length': size });
    createReadStream(file).pipe(res);
  });

  // Sitio estático: /js/config.js apunta al backend de pruebas.
  const site = http.createServer((req, res) => {
    const url = new URL(req.url, origin.site);
    if (url.pathname === '/js/config.js') {
      res.writeHead(200, { 'Content-Type': MIME['.js'] });
      // privacy: false = sin política (el registro no pide casilla) · 'full' = datos del titular completos · 'partial' = faltan algunos
      const legal = { full: { NAME: 'Yoga Pop Up S.L.', TAX_ID: 'B12345678', ADDRESS: 'Calle Mayor 1, 28013 Madrid', EMAIL: 'hola@yogapopup.es' },
        partial: { NAME: 'Yoga <b>Pop</b> Up S.L.', TAX_ID: '', ADDRESS: 'Calle Mayor 1, 28013 Madrid', EMAIL: 'hola@yogapopup.es' } }[db.behavior.privacy] || {};
      return res.end(`window.YOGAPOPUP_CONFIG = Object.freeze({ SUPABASE_URL: '${origin.api}', SUPABASE_ANON_KEY: 'e2e-anon-key', FUNCTIONS_URL: '${origin.api}/functions/v1', PRIVACY_URL: '${db.behavior.privacy ? 'privacidad.html' : ''}', LEGAL: ${JSON.stringify(legal)}, PROGRESS_INTERVAL_SECONDS: ${progressIntervalSeconds}${db.behavior.payments ? ", PAYPAL: { CLIENT_ID: 'e2eSandboxClientId123' }" : ''} });`);
    }
    let path = decodeURIComponent(url.pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = normalize(join(siteRoot, path));
    if (!file.startsWith(siteRoot) || /(^|[\\/])\.(env|git)/.test(file) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    createReadStream(file).pipe(res);
  });

  await Promise.all([[site, ports.site], [api, ports.api], [cdn, ports.cdn]].map(([s, port]) => new Promise((r) => s.listen(port, '127.0.0.1', r))));
  const setVariants = (productId, rows) => control('variants', { productId, rows });
  const control = (path, body) => fetch(`${origin.api}/__test/${path}`, { method: 'POST', body: JSON.stringify(body || {}) }).then((r) => r.json());
  return {
    origin, IDS, PRODUCT_IDS,
    reset: () => { progressIntervalSeconds = initialInterval; return control('reset'); },
    setProgressInterval: (n) => { progressIntervalSeconds = n; },
    behavior: (b) => control('behavior', b),
    testimonial: (row) => control('testimonial', row),
    setTestimonialStatus: (author_name, status) => control('testimonial-set', { author_name, status }),
    account: (email, data) => control('account', { email, ...data }),
    entitle: (email, classId) => control('entitle', { email, classId }),
    addCourse: (b = {}) => control('course', b),
    patchClass: (id, patch) => control('class', { id, patch }),
    subscribe: (email, tier) => control('subscribe', { email, tier }),
    promote: (email, role) => control('promote', { email, role }),
    makeTeacher: (email, extra = {}) => control('teacher', { email, ...extra }),
    addSession: (row) => control('session', row),
    setVariants,
    patchProduct: (id, patch) => control('product', { id, patch }),
    state: () => fetch(`${origin.api}/__test/state`).then((r) => r.json()),
    close: () => Promise.all([site, api, cdn].map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r); }))),
  };
}
