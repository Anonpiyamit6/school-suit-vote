/**
 * API ตัวกลางระหว่างหน้าเว็บกับ Google Apps Script (Cloudflare Pages Functions)
 *
 * ค่าที่ต้องตั้งใน Cloudflare (ห้ามเขียนลงในโค้ด):
 *   APPS_SCRIPT_URL  ลิงก์ /exec ของ Apps Script
 *   API_SECRET       รหัสลับ ต้องตรงกับใน Apps Script
 *   ADMIN_PASSWORD   รหัสผ่านแอดมิน อย่างน้อย 10 ตัวอักษร
 *   IMGBB_API_KEY    คีย์ ImgBB สำหรับอัปโหลดรูป
 */
const SESSION_HOURS = 8;
const RESULT_CACHE_SECONDS = 5;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export async function onRequest({ request, env, params }) {
  try {
    for (const key of ['APPS_SCRIPT_URL', 'API_SECRET', 'ADMIN_PASSWORD']) {
      if (!env[key]) throw new ApiError(500, `ยังไม่ได้ตั้งค่า ${key} ใน Cloudflare`);
    }
    const route = `${request.method} ${[].concat(params.path || []).join('/')}`;

    switch (route) {
      case 'GET results':       return await results(request, env);
      case 'POST vote':         return await vote(request, env);
      case 'POST login':        return await login(request, env);
      case 'POST logout':       return reply({ ok: true }, 200, sessionCookie('', 0));
      case 'GET admin':         await requireAdmin(request, env); return reply(adminView(await callSheet(env, { action: 'summary' })));
      case 'POST options':      await requireAdmin(request, env); return await addOption(request, env);
      case 'POST options/hide': await requireAdmin(request, env); return await setHidden(request, env);
      case 'POST voting':       await requireAdmin(request, env); return await setClosed(request, env);
      default: throw new ApiError(404, 'ไม่พบ API นี้');
    }
  } catch (err) {
    if (err instanceof ApiError) return reply({ error: err.message }, err.status);
    console.error(err);
    return reply({ error: 'ระบบขัดข้อง โปรดลองอีกครั้ง' }, 500);
  }
}

// ---------- ผู้โหวต ----------

async function results(request, env) {
  const cached = await cache()?.match(cacheKey(request));
  if (cached) return reply(await cached.json());
  const view = publicView(await callSheet(env, { action: 'summary' }));
  await cacheResults(request, view);
  return reply(view);
}

async function vote(request, env) {
  const body = await readJson(request);
  const data = await callSheet(env, {
    action: 'vote',
    firstName: String(body.firstName ?? ''),
    lastName: String(body.lastName ?? ''),
    group: String(body.group ?? ''),
    optionId: String(body.optionId ?? ''),
  });
  const view = publicView(data);
  await cacheResults(request, view);
  return reply(view);
}

// ---------- แอดมิน ----------

async function login(request, env) {
  if (env.ADMIN_PASSWORD.length < 10) {
    throw new ApiError(500, 'ADMIN_PASSWORD ใน Cloudflare ต้องยาวอย่างน้อย 10 ตัวอักษร');
  }
  const { password } = await readJson(request);
  // เทียบลายเซ็นแทนข้อความตรงๆ เพื่อไม่ให้เดารหัสจากเวลาที่ใช้ตอบได้
  if (!(await verify(env, 'login', await sign(env, 'login', String(password ?? '')), env.ADMIN_PASSWORD))) {
    await new Promise(r => setTimeout(r, 1000));
    throw new ApiError(401, 'รหัสผ่านไม่ถูกต้อง');
  }
  const expires = String(Date.now() + SESSION_HOURS * 3600_000);
  const token = `${expires}.${await sign(env, 'session', expires)}`;
  return reply({ ok: true }, 200, sessionCookie(token, SESSION_HOURS * 3600));
}

async function requireAdmin(request, env) {
  const token = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)admin=([^;]+)/)?.[1] || '';
  const [expires, signature] = token.split('.');
  if (!signature || !(Number(expires) > Date.now()) || !(await verify(env, 'session', signature, expires))) {
    throw new ApiError(401, 'กรุณาเข้าสู่ระบบแอดมิน');
  }
}

async function addOption(request, env) {
  const form = await request.formData();
  const name = String(form.get('name') || '').trim();
  if (!name) throw new ApiError(400, 'กรุณาระบุชื่อแบบตรา');

  // แต่ละรูปส่งมาเป็นไฟล์ (logo / suit) หรือเป็นลิงก์ (logoUrl / suitUrl) ก็ได้
  const sources = [['logo', 'รูปตราโรงเรียน'], ['suit', 'รูปตัวอย่างเสื้อสูท']].map(([field, label]) => {
    const file = form.get(field);
    const url = String(form.get(field + 'Url') || '').trim();
    if (file && typeof file !== 'string' && file.size) return { file, label };
    if (/^https:\/\//.test(url)) return { url };
    throw new ApiError(400, url ? `ลิงก์${label}ต้องขึ้นต้นด้วย https://` : `กรุณาใส่${label}`);
  });
  const [logoUrl, suitUrl] = await Promise.all(sources.map(s => s.url ?? uploadImage(env, s.file, s.label)));

  const data = await callSheet(env, { action: 'addOption', name, logoUrl, suitUrl });
  await cacheResults(request, publicView(data));
  return reply(adminView(data));
}

async function setHidden(request, env) {
  const body = await readJson(request);
  const data = await callSheet(env, {
    action: 'setHidden', optionId: String(body.optionId ?? ''), hidden: body.hidden === true,
  });
  await cacheResults(request, publicView(data));
  return reply(adminView(data));
}

async function setClosed(request, env) {
  const { closed } = await readJson(request);
  if (typeof closed !== 'boolean') throw new ApiError(400, 'ข้อมูลที่ส่งมาไม่ถูกต้อง');
  const data = await callSheet(env, { action: 'setClosed', closed });
  await cacheResults(request, publicView(data));
  return reply(adminView(data));
}

async function uploadImage(env, file, label) {
  if (!env.IMGBB_API_KEY) throw new ApiError(500, 'ยังไม่ได้ตั้งค่า IMGBB_API_KEY ใน Cloudflare โปรดใช้แบบวางลิงก์แทน');
  if (!file.type.startsWith('image/')) throw new ApiError(400, `${label}ไม่ใช่ไฟล์รูปภาพ`);
  if (file.size > MAX_IMAGE_BYTES) throw new ApiError(400, `${label}ต้องมีขนาดไม่เกิน 10 MB`);
  const form = new FormData();
  form.append('image', file);
  const res = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(env.IMGBB_API_KEY)}`, { method: 'POST', body: form });
  const data = await res.json().catch(() => null);
  if (!data?.success) throw new ApiError(502, `ImgBB ไม่รับไฟล์${label} โปรดลองใช้แบบวางลิงก์แทน`);
  return data.data.url;
}

// ---------- ตัวช่วย ----------

async function callSheet(env, payload) {
  let data;
  try {
    const res = await fetch(env.APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...payload, secret: env.API_SECRET }),
    });
    data = await res.json();
  } catch (err) {
    console.error('Apps Script:', err);
    throw new ApiError(502, 'ติดต่อ Google Sheet ไม่ได้ โปรดลองอีกครั้ง');
  }
  if (data.status !== 'success') throw new ApiError({ ALREADY_VOTED: 409, VOTING_CLOSED: 403 }[data.code] || 400, data.msg || 'Google Sheet ตอบกลับผิดพลาด');
  return data;
}

function publicView({ options, closed }) {
  const visible = options.filter(o => !o.hidden).map(({ id, label, logo, suit, votes }) => ({ id, label, logo, suit, votes }));
  return { closed: closed === true, options: visible, total: visible.reduce((sum, o) => sum + o.votes, 0) };
}

const adminView = data => ({ ...publicView(data), all: data.options });

// แคชผลโหวตสั้นๆ เพื่อไม่ให้คนเปิดพร้อมกันหลายเครื่องแล้ว Apps Script รับไม่ไหว
const cache = () => globalThis.caches?.default;
const cacheKey = request => new Request(new URL('/api/results', request.url));
async function cacheResults(request, view) {
  await cache()?.put(cacheKey(request), new Response(JSON.stringify(view), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${RESULT_CACHE_SECONDS}` },
  }));
}

async function readJson(request) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') throw new ApiError(400, 'ข้อมูลที่ส่งมาไม่ถูกต้อง');
  return body;
}

const enc = new TextEncoder();
const hmacKey = env => crypto.subtle.importKey(
  'raw', enc.encode(`${env.API_SECRET}\n${env.ADMIN_PASSWORD}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

async function sign(env, purpose, value) {
  const bytes = await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(`${purpose}:${value}`));
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function verify(env, purpose, signature, value) {
  if (!/^[0-9a-f]{64}$/.test(signature)) return false;
  const bytes = Uint8Array.from(signature.match(/../g), h => parseInt(h, 16));
  return crypto.subtle.verify('HMAC', await hmacKey(env), bytes, enc.encode(`${purpose}:${value}`));
}

const sessionCookie = (token, maxAge) =>
  ({ 'Set-Cookie': `admin=${token}; Path=/api; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}` });

function reply(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}
