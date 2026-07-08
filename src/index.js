// 嘉 · 手作 —— Cloudflare Worker (D1 + R2)
// 零依赖：仅使用 Web Crypto 与 D1 / R2 绑定

const SALT = 'jia_studio_salt_v2';
const TOKEN_TTL = 7 * 24 * 60 * 60 * 1000; // 7 天

// ---------------- 工具 ----------------
async function hashPassword(pw) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pw + SALT));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function ctEq(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}
async function getBody(req) {
  try { return await req.json(); } catch { return {}; }
}
function getToken(req) {
  const h = req.headers.get('Authorization') || '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}
async function getUser(env, token) {
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT u.id, u.username FROM sessions s JOIN users u ON u.id=s.user_id
     WHERE s.token=? AND s.expires_at>?`
  ).bind(token, Date.now()).first();
  return row || null;
}
function newId(prefix) {
  return prefix + (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '').slice(0, 12) : Math.random().toString(36).slice(2, 14));
}
const round = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// 计算作品成本/利润
function enrichWork(w, full, mmap) {
  const comps = w.components ? JSON.parse(w.components) : [];
  let cost = 0;
  const components = comps.map(c => {
    const m = mmap[c.materialId];
    const line = m ? m.unit_price * Number(c.qty) : 0;
    cost += line;
    return {
      materialName: m ? m.name : '未知材料',
      qty: Number(c.qty),
      unit: m ? m.unit : '',
      cost: round(line)
    };
  });
  const price = Number(w.price) || 0;
  const profit = round(price - cost);
  const margin = price > 0 ? round((price - cost) / price * 100) : 0;
  const materialSummary = components.map(c => c.materialName.split(' ')[0]).join(' · ');
  const base = {
    id: w.id, name: w.name, emoji: w.emoji || '📿',
    gradient: w.gradient || 'linear-gradient(135deg,#c4b4a0,#d4c5b4)',
    price, materialSummary, imageUrl: w.image_url || ''
  };
  if (!full) return base;
  return { ...base, components, cost: round(cost), profit, margin };
}

// ---------------- R2 存储工具 ----------------
// 图片经本 Worker 的 /img/ 路由读取（由服务端从 R2 取图转发），
// 不依赖 r2.dev 公开访问，免备案、无跨域问题、与网站同域。
function imgUrl(key) {
  return '/img/' + String(key).replace(/^\//, '');
}
// 仅允许写入 works / materials 两个前缀，防止任意路径写入
function safePrefix(folder) {
  return (folder === 'materials') ? 'materials' : 'works';
}

// ---------------- 路由 ----------------
async function handleApi(req, env, url) {
  const parts = url.pathname.replace('/api/', '').split('/').filter(Boolean);
  const resource = parts[0];
  const id = parts[1];
  const method = req.method.toUpperCase();

  // 登录 / 退出
  if (resource === 'login' && method === 'POST') {
    const b = await getBody(req);
    const user = await env.DB.prepare('SELECT id, username, password_hash FROM users WHERE username=?')
      .bind(b.username).first();
    const inputHash = await hashPassword(String(b.password || ''));
    if (!user || !ctEq(inputHash, user.password_hash)) return json({ error: '用户名或密码错误' }, 401);
    const token = newId('t');
    await env.DB.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)')
      .bind(token, user.id, Date.now() + TOKEN_TTL).run();
    return json({ token, username: user.username });
  }
  if (resource === 'logout' && method === 'POST') {
    const t = getToken(req);
    if (t) await env.DB.prepare('DELETE FROM sessions WHERE token=?').bind(t).run();
    return json({ ok: true });
  }

  const user = await getUser(env, getToken(req));

  // 作品：GET 公开（带 token 返回完整含成本/利润）
  if (resource === 'works') {
    if (method === 'GET') {
      const full = !!user;
      const { results: works } = await env.DB.prepare('SELECT * FROM works').all();
      const { results: mats } = await env.DB.prepare('SELECT * FROM materials').all();
      const mmap = {}; mats.forEach(m => mmap[m.id] = m);
      return json({ works: works.map(w => enrichWork(w, full, mmap)) });
    }
    if (!user) return json({ error: '未授权，请先登录' }, 401);
    if (method === 'POST') {
      const b = await getBody(req);
      if (!b.name) return json({ error: '作品名称必填' }, 400);
      const idw = newId('w');
      await env.DB.prepare(
        `INSERT INTO works (id, name, emoji, gradient, price, image_url, created_at, components)
         VALUES (?,?,?,?,?,?,?,?)`
      ).bind(
        idw, b.name, b.emoji || '📿', b.gradient || 'linear-gradient(135deg,#c4b4a0,#d4c5b4)',
        Number(b.price) || 0, b.imageUrl || null, Date.now(),
        JSON.stringify((b.components || []).filter(c => c.materialId && Number(c.qty) > 0).map(c => ({ materialId: String(c.materialId), qty: Number(c.qty) })))
      ).run();
      return json(await getWork(env, idw), 201);
    }
    if (id) {
      if (method === 'PUT') {
        const b = await getBody(req);
        const sets = [], binds = [];
        if (b.name !== undefined) { sets.push('name=?'); binds.push(b.name); }
        if (b.emoji !== undefined) { sets.push('emoji=?'); binds.push(b.emoji); }
        if (b.gradient !== undefined) { sets.push('gradient=?'); binds.push(b.gradient); }
        if (b.price !== undefined) { sets.push('price=?'); binds.push(Number(b.price) || 0); }
        if (b.imageUrl !== undefined) { sets.push('image_url=?'); binds.push(b.imageUrl || null); }
        if (Array.isArray(b.components)) {
          sets.push('components=?');
          binds.push(JSON.stringify(b.components.filter(c => c.materialId && Number(c.qty) > 0).map(c => ({ materialId: String(c.materialId), qty: Number(c.qty) }))));
        }
        binds.push(id);
        await env.DB.prepare(`UPDATE works SET ${sets.join(',')} WHERE id=?`).bind(...binds).run();
        return json(await getWork(env, id));
      }
      if (method === 'DELETE') {
        await env.DB.prepare('DELETE FROM works WHERE id=?').bind(id).run();
        return json({ ok: true });
      }
    }
    return json({ error: '方法不允许' }, 405);
  }

  // 材料 / 统计 / 报表 / 销售 / 上传：需登录
  if (!user) return json({ error: '未授权，请先登录' }, 401);

  if (resource === 'materials') {
    if (method === 'GET') {
      const { results } = await env.DB.prepare('SELECT * FROM materials').all();
      return json({ materials: results });
    }
    if (method === 'POST') {
      const b = await getBody(req);
      if (!b.name) return json({ error: '材料名称必填' }, 400);
      const idm = newId('m');
      await env.DB.prepare('INSERT INTO materials (id,name,unit,unit_price,stock) VALUES (?,?,?,?,?)')
        .bind(idm, b.name, b.unit || '个', Number(b.unitPrice) || 0, Number(b.stock) || 0).run();
      const row = await env.DB.prepare('SELECT * FROM materials WHERE id=?').bind(idm).first();
      return json({ material: row }, 201);
    }
    if (id) {
      if (method === 'PUT') {
        const b = await getBody(req);
        const sets = [], binds = [];
        ['name', 'unit', 'unitPrice', 'stock'].forEach((f, i) => {
          const col = ['name', 'unit', 'unit_price', 'stock'][i];
          if (b[f] !== undefined) { sets.push(col + '=?'); binds.push(Number.isFinite(Number(b[f])) && ['unit_price', 'stock'].includes(col) ? Number(b[f]) : b[f]); }
        });
        binds.push(id);
        await env.DB.prepare(`UPDATE materials SET ${sets.join(',')} WHERE id=?`).bind(...binds).run();
        const row = await env.DB.prepare('SELECT * FROM materials WHERE id=?').bind(id).first();
        return json({ material: row });
      }
      if (method === 'DELETE') {
        await env.DB.prepare('DELETE FROM materials WHERE id=?').bind(id).run();
        return json({ ok: true });
      }
    }
    return json({ error: '方法不允许' }, 405);
  }

  if (resource === 'stats' && method === 'GET') {
    const { results: works } = await env.DB.prepare('SELECT * FROM works').all();
    const { results: mats } = await env.DB.prepare('SELECT * FROM materials').all();
    const mmap = {}; mats.forEach(m => mmap[m.id] = m);
    let revenue = 0, cost = 0; const low = [];
    works.forEach(w => { const e = enrichWork(w, true, mmap); revenue += e.price; cost += e.cost; });
    mats.forEach(m => { if (m.stock <= 10) low.push({ name: m.name, stock: m.stock, unit: m.unit }); });
    const profit = round(revenue - cost);
    return json({
      workCount: works.length, materialCount: mats.length,
      totalRevenue: round(revenue), totalCost: round(cost), totalProfit: profit,
      margin: revenue > 0 ? round(profit / revenue * 100) : 0, lowStock: low
    });
  }

  if (resource === 'sales') {
    if (method === 'GET') {
      const { results } = await env.DB.prepare(
        `SELECT s.*, w.name AS work_name, w.emoji AS work_emoji
         FROM sales s JOIN works w ON w.id=s.work_id
         ORDER BY s.sold_at DESC LIMIT 50`
      ).all();
      return json({ sales: results });
    }
    if (method === 'POST') {
      const b = await getBody(req);
      const w = await env.DB.prepare('SELECT * FROM works WHERE id=?').bind(b.workId).first();
      if (!w) return json({ error: '作品不存在' }, 404);
      const { results: mats } = await env.DB.prepare('SELECT * FROM materials').all();
      const mmap = {}; mats.forEach(m => mmap[m.id] = m);
      const e = enrichWork(w, true, mmap);
      const qty = Number(b.quantity) || 1;
      const sid = newId('s');
      await env.DB.prepare('INSERT INTO sales (id, work_id, quantity, unit_price, unit_cost, sold_at) VALUES (?,?,?,?,?,?)')
        .bind(sid, w.id, qty, e.price, e.cost, Date.now()).run();
      // 扣减库存
      const comps = JSON.parse(w.components || '[]');
      for (const c of comps) {
        await env.DB.prepare('UPDATE materials SET stock = MAX(0, stock - ?) WHERE id=?')
          .bind(Number(c.qty) * qty, c.materialId).run();
      }
      return json({ ok: true, id: sid }, 201);
    }
    return json({ error: '方法不允许' }, 405);
  }

  if (resource === 'months' && method === 'GET') {
    const { results } = await env.DB.prepare(
      `SELECT strftime('%Y-%m', datetime(sold_at/1000,'unixepoch','localtime')) AS month,
              SUM(quantity) AS qty,
              ROUND(SUM(quantity*unit_price),2) AS revenue,
              ROUND(SUM(quantity*unit_cost),2) AS cost,
              ROUND(SUM(quantity*(unit_price-unit_cost)),2) AS profit
       FROM sales GROUP BY month ORDER BY month DESC`
    ).all();
    const tot = { qty: 0, revenue: 0, cost: 0, profit: 0 };
    results.forEach(r => { tot.qty += r.qty; tot.revenue += r.revenue; tot.cost += r.cost; tot.profit += r.profit; });
    return json({ months: results, total: { qty: tot.qty, revenue: round(tot.revenue), cost: round(tot.cost), profit: round(tot.profit) } });
  }

  // 图片上传：直接写入 R2（公开访问），返回公开 URL
  if (resource === 'upload' && method === 'POST') {
    const b = await getBody(req);
    if (!b.data) return json({ error: '缺少图片数据' }, 400);
    const ext = (b.fileName || '').split('.').pop() || 'png';
    const safe = safePrefix(b.folder);
    const key = safe + '/' + (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : newId('')) + '.' + ext;
    try {
      const bin = Uint8Array.from(atob(b.data), c => c.charCodeAt(0));
      await env.IMG.put(key, bin, { contentType: b.mime || 'application/octet-stream' });
      return json({ configured: true, fileUrl: imgUrl(key) });
    } catch (e) {
      return json({ error: 'R2 上传失败: ' + e.message }, 500);
    }
  }

  // R2 图片管理（列目录 / 删除），需管理员登录
  if (resource === 'upyun' && parts[1] === 'files') {
    if (method === 'GET') {
      const folder = (url.searchParams.get('folder') || '/works').replace(/^\/+|\/+$/g, '') + '/';
      const listed = await env.IMG.list({ prefix: folder });
      const files = listed.objects.map(o => ({
        name: o.key.split('/').pop(),
        key: o.key,
        url: imgUrl(o.key),
        length: o.size,
        last_modified: o.uploaded
      }));
      return json({ folder, files });
    }
    if (method === 'DELETE') {
      const b = await getBody(req);
      let key = b.path;
      if (!key) return json({ error: '缺少 path' }, 400);
      key = key.replace(/^\/+/, '');
      await env.IMG.delete(key);
      return json({ ok: true });
    }
    return json({ error: '方法不允许' }, 405);
  }

  return json({ error: '接口不存在' }, 404);
}

async function getWork(env, id) {
  const w = await env.DB.prepare('SELECT * FROM works WHERE id=?').bind(id).first();
  const { results: mats } = await env.DB.prepare('SELECT * FROM materials').all();
  const mmap = {}; mats.forEach(m => mmap[m.id] = m);
  return { work: enrichWork(w, true, mmap) };
}

// 图片读取：/img/<key> 由 Worker 服务端从 R2 取图转发（与网站同域，免 r2.dev 公开访问）
async function proxyR2(request, env, url) {
  const key = url.pathname.replace(/^\/img\/?/, '');
  if (!key) return new Response('Not found', { status: 404 });
  const obj = await env.IMG.get(key);
  if (!obj) return new Response('Not found', { status: 404 });
  const headers = new Headers();
  headers.set('Content-Type', (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream');
  headers.set('Cache-Control', 'public, max-age=86400');
  headers.set('Access-Control-Allow-Origin', '*');
  return new Response(obj.body, { status: 200, headers });
}

// ---------------- 入口 ----------------
// 图片经本 Worker 的 /img/ 路由从 R2 读取（免 r2.dev 公开访问、无跨域、与网站同域）
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/img/')) {
        return await proxyR2(request, env, url);
      }
      if (url.pathname.startsWith('/api/')) {
        return await handleApi(request, env, url);
      }
      // 静态资源
      return await env.ASSETS.fetch(request);
    } catch (e) {
      return json({ error: '服务器错误: ' + e.message }, 500);
    }
  }
};
