// 嘉 · 手作 —— Cloudflare Worker (D1 + 又拍云)
// 零依赖：仅使用 Web Crypto 与 D1 绑定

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

// ---------------- 又拍云直传签名 ----------------
function b64(s) { return btoa(unescape(encodeURIComponent(s))); }
async function md5hex(str) {
  const d = await crypto.subtle.digest('MD5', new TextEncoder().encode(str));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
// 又拍云 FORM API 签名（旧版表单签名，前端直传标准方式）
//   signature = MD5( base64(policy) + "&" + 文件密钥 )
// 文件密钥 = 控制台「功能配置 → 存储管理 → 文件密钥」中设置的值（UPYUN_FORM_SECRET）
async function upyunSign(env, ext, folder) {
  const operator = env.UPYUN_OPERATOR, bucket = env.UPYUN_BUCKET,
        domain = env.UPYUN_DOMAIN, formSecret = env.UPYUN_FORM_SECRET;
  if (!operator || !bucket || !domain || !formSecret) {
    return null; // 未配置文件密钥 → 由调用方降级为本地 dataURL
  }
  // 只允许上传到 works / materials 两个又拍云目录（防止任意路径写入）
  const safe = (folder === 'materials') ? 'materials' : 'works';
  const saveKey = '/' + safe + '/' + (crypto.randomUUID ? crypto.randomUUID() : newId('')) + (ext ? '.' + ext : '');
  const policyObj = {
    bucket,
    'save-key': saveKey,
    expiration: Math.floor(Date.now() / 1000) + 600,
    'content-length-range': '0,10485760'
  };
  const policy = b64(JSON.stringify(policyObj));
  const signature = await md5hex(policy + '&' + formSecret);
  return { policy, signature, bucket, saveKey, uploadUrl: 'https://v0.api.upyun.com/' + bucket, fileUrl: domain.replace(/\/$/, '') + saveKey };
}

// 又拍云 REST API（文件管理：列目录 / 删除）
// 签名：MD5( METHOD & PATH & DATE & CONTENT-LENGTH & MD5(password) )，头部 Authorization: UPYUN operator:signature
async function upyunRest(env, method, path, { accept, body, contentType } = {}) {
  const operator = env.UPYUN_OPERATOR, password = env.UPYUN_PASSWORD, bucket = env.UPYUN_BUCKET;
  if (!operator || !password || !bucket) {
    return { error: '又拍云 REST 凭据未配置（需 UPYUN_OPERATOR / UPYUN_PASSWORD / UPYUN_BUCKET）' };
  }
  const date = new Date().toUTCString();
  const contentLength = body ? new TextEncoder().encode(body).length : 0;
  const pwdMd5 = await md5hex(password);
  const signStr = `${method}&${path}&${date}&${contentLength}&${pwdMd5}`;
  const signature = await md5hex(signStr);
  const headers = {
    'Authorization': `UPYUN ${operator}:${signature}`,
    'Date': date,
    'Content-Length': String(contentLength)
  };
  if (accept) headers['Accept'] = accept;
  if (contentType) headers['Content-Type'] = contentType;
  const res = await fetch('https://v0.api.upyun.com' + path, { method, headers, body: body || undefined });
  return { res };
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

  if (resource === 'upload' && method === 'POST') {
    const b = await getBody(req);
    const ext = (b.fileName || '').split('.').pop() || '';
    const sign = await upyunSign(env, ext, b.folder);
    if (!sign) {
      // 又拍云尚未配置：返回 configured:false，前端自动降级为本地 dataURL 存储
      return json({ configured: false });
    }
    // 经 Worker 服务端用 REST API (PUT) 上传到又拍云，字节精确、无跨域问题
    try {
      if (!b.data) return json({ configured: false });
      const bin = Uint8Array.from(atob(b.data), c => c.charCodeAt(0));
      const path = '/' + env.UPYUN_BUCKET + sign.saveKey;
      const up = await upyunRest(env, 'PUT', path, { body: bin, contentType: b.mime || 'application/octet-stream' });
      if (up.error) return json({ error: up.error }, 500);
      if (!up.res.ok) {
        const txt = await up.res.text();
        return json({ error: '又拍云上传失败 (' + up.res.status + '): ' + txt.slice(0, 300) }, 502);
      }
      return json({ configured: true, fileUrl: sign.fileUrl });
    } catch (e) {
      return json({ error: '上传处理异常: ' + e.message }, 500);
    }
  }

  // 又拍云文件管理（列目录 / 删除），需管理员登录
  if (resource === 'upyun' && parts[1] === 'files') {
    if (method === 'GET') {
      const folder = (url.searchParams.get('folder') || '/works').replace(/\/+$/, '') + '/';
      const path = '/' + env.UPYUN_BUCKET + folder;
      const r = await upyunRest(env, 'GET', path, { accept: 'application/json' });
      if (r.error) return json({ error: r.error }, 500);
      if (r.res.status === 404) {
        // 目录不存在（又拍云对未创建/空目录返回 404），视为空目录而非错误
        return json({ folder, files: [] });
      }
      if (!r.res.ok) return json({ error: '又拍云列目录失败 (' + r.res.status + ')', raw: await r.res.text() }, 502);
      const data = await r.res.json().catch(() => ({ files: [] }));
      const domain = (env.UPYUN_DOMAIN || '').replace(/\/$/, '');
      const files = (data.files || []).map(f => ({
        name: f.name,
        url: domain + folder + f.name,
        length: f.length,
        type: f.type,
        last_modified: f.last_modified
      }));
      return json({ folder, files });
    }
    if (method === 'DELETE') {
      const b = await getBody(req);
      let filePath = b.path;
      if (!filePath) return json({ error: '缺少 path' }, 400);
      if (!filePath.startsWith('/')) filePath = '/' + filePath;
      const path = '/' + env.UPYUN_BUCKET + filePath;
      const r = await upyunRest(env, 'DELETE', path);
      if (r.error) return json({ error: r.error }, 500);
      if (!r.res.ok) return json({ error: '又拍云删除失败 (' + r.res.status + ')', raw: await r.res.text() }, 502);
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

// 图片代理：浏览器走自己的 HTTPS 域名 /img/...，由 Worker 服务端去又拍云取图转发
// 解决「无备案域名时又拍云图片无法以 HTTPS 显示」的问题（一直用 upyun，无需备案）
async function proxyUpyun(request, env, url) {
  const sourceBase = env.UPYUN_SOURCE_URL || 'http://jiazuo-upyun.b0.aicdn.com';
  const target = sourceBase + url.pathname.replace(/^\/img/, '') + url.search;
  const upstream = await fetch(target);
  if (!upstream.ok) return new Response('Not found', { status: upstream.status });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'Content-Type': upstream.headers.get('Content-Type') || 'image/jpeg',
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

// ---------------- 入口 ----------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/img/')) {
        return await proxyUpyun(request, env, url);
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
