// 嘉 · 手作 —— Cloudflare Worker (D1 + R2)
// 零依赖：仅使用 Web Crypto 与 D1 / R2 绑定

const SALT = 'jia_studio_salt_v2';
const TOKEN_TTL = 7 * 24 * 60 * 60 * 1000; // 7 天
const STATUS_LABEL = { ordered: '订购', placed: '下单', shipped: '发货' };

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
function csvResponse(rows, filename) {
  const esc = v => { const s = (v === undefined || v === null) ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const headers = Object.keys(rows[0] || {});
  const body = [headers.join(',')].concat(rows.map(r => headers.map(h => esc(r[h])).join(','))).join('\n');
  return new Response('\uFEFF' + body, {
    headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + filename + '"', 'Cache-Control': 'no-store' }
  });
}
async function getBody(req) {
  try { return await req.json(); } catch { return {}; }
}
function cnStamp(d) {
  const x = new Date((d || Date.now()) + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return x.getUTCFullYear() + p(x.getUTCMonth() + 1) + p(x.getUTCDate()) + '_' + p(x.getUTCHours()) + p(x.getUTCMinutes()) + p(x.getUTCSeconds());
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
// 把作品/材料名转成可用于文件名的 slug（保留中文/字母/数字，截断，避免重名覆盖）
function slugify(s) {
  const cleaned = String(s || '').replace(/[^\p{L}\p{N}_-]+/gu, '').slice(0, 40);
  return cleaned || 'img';
}
const round = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// 判断是否为“长度类”材料（绳 / 线等按长度计量，允许小数）
const LENGTH_UNITS = ['米', '厘米', 'cm', 'mm', '毫米', '尺', '寸', '英尺', '码', 'm', 'inch', '公尺'];
function isLengthMaterial(m) {
  if (!m) return false;
  if (/绳|线/.test(m.name || '')) return true;
  const u = (m.unit || '').trim().toLowerCase();
  return LENGTH_UNITS.includes(u);
}
// 计算作品成本/利润
function enrichWork(w, full, mmap) {
  const comps = w.components ? JSON.parse(w.components) : [];
  let cost = 0;
  const components = comps.map(c => {
    const m = mmap[c.materialId];
    let qty = Number(c.qty) || 0;
    if (m && !isLengthMaterial(m)) qty = Math.round(qty); // 非绳线类按整数计算
    const line = m ? m.unit_price * qty : 0;
    cost += line;
    return {
      materialName: m ? m.name : '未知材料',
      qty,
      unit: m ? m.unit : '',
      cost: round(line)
    };
  });
  const price = Number(w.price) || 0;
  const profit = round(price - cost);
  const margin = price > 0 ? round((price - cost) / price * 100) : 0;
  const materialSummary = components.map(c => c.materialName.split(' ')[0]).join(' · ');
  let images = [];
  try { images = w.images ? JSON.parse(w.images) : []; } catch {}
  if (!Array.isArray(images)) images = [];
  if (!images.length && w.image_url) images = [w.image_url];
  const base = {
    id: w.id, name: w.name, emoji: w.emoji || '📿',
    gradient: w.gradient || 'linear-gradient(135deg,#c4b4a0,#d4c5b4)',
    price, materialSummary, imageUrl: w.image_url || '', images,
    description: w.description || '', category: w.category || ''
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


  // 作品显示顺序：GET 公开读；PUT 仅管理员保存（work_order 小表，只存顺序）
  if (resource === 'order') {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS work_order (id TEXT PRIMARY KEY, sort INTEGER NOT NULL)').run();
    if (method === 'GET') {
      const { results } = await env.DB.prepare('SELECT id FROM work_order ORDER BY sort ASC').all();
      return json({ order: results.map(r => r.id) });
    }
    if (method === 'PUT') {
      if (!user) return json({ error: '未授权，请先登录' }, 401);
      const b = await getBody(req);
      if (!Array.isArray(b.ids) || b.ids.length > 500) return json({ error: '顺序数据不合法' }, 400);
      const ids = [...new Set(b.ids.map(x => String(x)))];
      if (ids.some(x => !/^[A-Za-z0-9_-]{1,64}$/.test(x))) return json({ error: '顺序数据不合法' }, 400);
      const stmts = [env.DB.prepare('DELETE FROM work_order')];
      ids.forEach((x, i) => stmts.push(env.DB.prepare('INSERT INTO work_order (id, sort) VALUES (?,?)').bind(x, i)));
      await env.DB.batch(stmts);
      return json({ ok: true, order: ids });
    }
    return json({ error: '方法不允许' }, 405);
  }

  // 作品：GET 公开（带 token 返回完整含成本/利润）
  if (resource === 'works') {
    if (method === 'GET') {
      const full = !!user;
      // 最新录入排最前
      const { results: works } = await env.DB.prepare('SELECT * FROM works ORDER BY created_at DESC').all();
      const { results: mats } = await env.DB.prepare('SELECT * FROM materials').all();
      const mmap = {}; mats.forEach(m => mmap[m.id] = m);
      // 各作品累计售出数量
      const { results: soldRows } = await env.DB.prepare('SELECT work_id, SUM(quantity) AS sold FROM sales GROUP BY work_id').all();
      const soldMap = {}; soldRows.forEach(r => soldMap[r.work_id] = r.sold);
      // 各作品“待下单”的订购数量（status='ordered'）；下单后转入已售，不再计入订购
      const { results: ordRows } = await env.DB.prepare("SELECT work_id, COUNT(*) AS cnt FROM orders WHERE status='ordered' GROUP BY work_id").all();
      const orderedMap = {}; ordRows.forEach(r => orderedMap[r.work_id] = r.cnt);
      return json({ works: works.map(w => ({ ...enrichWork(w, full, mmap), sold: soldMap[w.id] || 0, ordered: orderedMap[w.id] || 0 })) });
    }
    if (!user) return json({ error: '未授权，请先登录' }, 401);
    if (method === 'POST') {
      const b = await getBody(req);
      if (!b.name) return json({ error: '作品名称必填' }, 400);
      const idw = newId('w');
      const imgs = Array.isArray(b.images) ? b.images.filter(Boolean) : (b.imageUrl ? [b.imageUrl] : []);
      const imageUrl = imgs[0] || null;
      await env.DB.prepare(
        `INSERT INTO works (id, name, emoji, gradient, price, image_url, created_at, components, images, description, category)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(
        idw, b.name, b.emoji || '📿', b.gradient || 'linear-gradient(135deg,#c4b4a0,#d4c5b4)',
        Number(b.price) || 0, imageUrl, Date.now(),
        JSON.stringify((b.components || []).filter(c => c.materialId && Number(c.qty) > 0).map(c => ({ materialId: String(c.materialId), qty: Number(c.qty) }))),
        JSON.stringify(imgs),
        String(b.description || ''), String(b.category || '')
      ).run();
      // 做成作品：立即扣减对应材料库存（材料已离开仓库，变成作品）
      const comps = (b.components || []).filter(c => c.materialId && Number(c.qty) > 0);
      if (comps.length) {
        const { results: mats } = await env.DB.prepare('SELECT * FROM materials').all();
        const mmap = {}; mats.forEach(m => mmap[m.id] = m);
        for (const c of comps) {
          const m = mmap[c.materialId];
          let cq = Number(c.qty) || 0;
          if (m && !isLengthMaterial(m)) cq = Math.round(cq);
          if (cq > 0) await env.DB.prepare('UPDATE materials SET stock = MAX(0, stock - ?) WHERE id=?').bind(cq, c.materialId).run();
        }
      }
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
        if (b.description !== undefined) { sets.push('description=?'); binds.push(String(b.description || '')); }
        if (b.category !== undefined) { sets.push('category=?'); binds.push(String(b.category || '')); }
        if (Array.isArray(b.images)) {
          const imgs = b.images.filter(Boolean);
          sets.push('images=?'); binds.push(JSON.stringify(imgs));
          sets.push('image_url=?'); binds.push(imgs[0] || null);
        }
        if (Array.isArray(b.components)) {
          const newComps = b.components.filter(c => c.materialId && Number(c.qty) > 0).map(c => ({ materialId: String(c.materialId), qty: Number(c.qty) }));
          sets.push('components=?');
          binds.push(JSON.stringify(newComps));
          // 库存差额：旧配方回退、新配方扣减
          const oldW = await env.DB.prepare('SELECT components FROM works WHERE id=?').bind(id).first();
          const oldComps = JSON.parse((oldW && oldW.components) || '[]');
          await syncStock(env, oldComps, newComps);
        }
        binds.push(id);
        await env.DB.prepare(`UPDATE works SET ${sets.join(',')} WHERE id=?`).bind(...binds).run();
        return json(await getWork(env, id));
      }
      if (method === 'DELETE') {
        // 注意：删除作品不会自动回退库存。
        // 若作品只是被“拆开”而非售出，应先将用料手动录入库存材料，再删除作品。
        await env.DB.prepare('DELETE FROM works WHERE id=?').bind(id).run();
        return json({
          ok: true,
          warn: '删除成功。该作品的用料不会自动回到库存——若只是拆开而非已售出，请手动把用料重新录入「仓库材料」。'
        });
      }
    }
    return json({ error: '方法不允许' }, 405);
  }

  // 订单：顾客可公开“订购”；管理员可查询、推进状态（订购→下单→发货）、删除、导出 CSV
  if (resource === 'orders') {
    if (method === 'POST') {
      // 顾客下单（公开，无需登录）
      const b = await getBody(req);
      if (!b.workId) return json({ error: '缺少作品' }, 400);
      const w = await env.DB.prepare('SELECT * FROM works WHERE id=?').bind(b.workId).first();
      if (!w) return json({ error: '作品不存在' }, 404);
      const now = Date.now();
      // 订单号：年月日 + 作品名 + 当日序号（按中国时区）
      const ld = new Date(now + 8 * 3600 * 1000);
      const ymd = '' + ld.getUTCFullYear() + String(ld.getUTCMonth() + 1).padStart(2, '0') + String(ld.getUTCDate()).padStart(2, '0');
      const dayStart = Date.UTC(ld.getUTCFullYear(), ld.getUTCMonth(), ld.getUTCDate()) - 8 * 3600 * 1000;
      const dayEnd = dayStart + 86400000;
      const { results: cntRows } = await env.DB.prepare('SELECT COUNT(*) AS c FROM orders WHERE created_at >= ? AND created_at < ?').bind(dayStart, dayEnd).all();
      const seq = (cntRows[0] && cntRows[0].c || 0) + 1;
      const orderNo = ymd + '-' + w.name + '-' + String(seq).padStart(3, '0');
      const id = newId('o');
      await env.DB.prepare(
        `INSERT INTO orders (id, order_no, work_id, work_name, contact, status, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?)`
      ).bind(id, orderNo, w.id, w.name, b.contact ? String(b.contact).slice(0, 200) : null, 'ordered', now, now).run();
      return json({ ok: true, order: { id, order_no: orderNo } }, 201);
    }

    // 以下操作需管理员登录
    if (!user) return json({ error: '未授权，请先登录' }, 401);

    if (method === 'GET') {
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      let where = '1=1', binds = [];
      if (from) { where += ' AND created_at >= ?'; binds.push(Number(from)); }
      if (to) { where += ' AND created_at <= ?'; binds.push(Number(to)); }
      const { results } = await env.DB.prepare('SELECT * FROM orders WHERE ' + where + ' ORDER BY created_at DESC').bind(...binds).all();
      const list = results.map(o => ({
        id: o.id, orderNo: o.order_no, workId: o.work_id, workName: o.work_name,
        contact: o.contact || '', status: o.status, createdAt: o.created_at, updatedAt: o.updated_at, saleId: o.sale_id
      }));
      if (url.searchParams.get('csv') === '1') {
        const rows = list.map(o => ({
          '订单号': o.orderNo, '作品': o.workName, '联系方式': o.contact, '状态': STATUS_LABEL[o.status] || o.status,
          '创建时间': new Date(o.createdAt).toLocaleString('zh-CN'), '更新时间': new Date(o.updatedAt).toLocaleString('zh-CN')
        }));
        return csvResponse(rows, 'orders_' + cnStamp() + '.csv');
      }
      return json({ orders: list });
    }

    if (id) {
      if (method === 'PUT') {
        const b = await getBody(req);
        const target = b.status;
        const o = await env.DB.prepare('SELECT * FROM orders WHERE id=?').bind(id).first();
        if (!o) return json({ error: '订单不存在' }, 404);
        const now = Date.now();
        // 仅允许单向推进：ordered → placed → shipped
        if (target === 'placed' && o.status === 'ordered') {
          // 下单：已售 +1（写入一笔售出流水，利润在发货时确认/计入）
          const w = await env.DB.prepare('SELECT * FROM works WHERE id=?').bind(o.work_id).first();
          const { results: mats } = await env.DB.prepare('SELECT * FROM materials').all();
          const mmap = {}; mats.forEach(m => mmap[m.id] = m);
          const e = enrichWork(w, true, mmap);
          const sid = newId('s');
          await env.DB.prepare('INSERT INTO sales (id, work_id, quantity, unit_price, unit_cost, sold_at) VALUES (?,?,?,?,?,?)')
            .bind(sid, w.id, 1, e.price, e.cost, now).run();
          await env.DB.prepare('UPDATE orders SET status=?, sale_id=?, updated_at=? WHERE id=?').bind('placed', sid, now, id).run();
          return json({ ok: true, status: 'placed' });
        }
        if (target === 'shipped' && o.status === 'placed') {
          // 发货：确认利润（售出流水已在“下单”时写入，此处仅标记发货）
          await env.DB.prepare('UPDATE orders SET status=?, updated_at=? WHERE id=?').bind('shipped', now, id).run();
          return json({ ok: true, status: 'shipped' });
        }
        return json({ error: '不允许的状态变更（仅支持 订购→下单→发货）' }, 400);
      }
      if (method === 'DELETE') {
        const o = await env.DB.prepare('SELECT * FROM orders WHERE id=?').bind(id).first();
        if (!o) return json({ error: '订单不存在' }, 404);
        // 若已下单/发货，删除订单需同步回滚已售（删除对应售出流水）
        if (o.sale_id) await env.DB.prepare('DELETE FROM sales WHERE id=?').bind(o.sale_id).run();
        await env.DB.prepare('DELETE FROM orders WHERE id=?').bind(id).run();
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
      const mats = results.map(m => ({ id: m.id, name: m.name, unit: m.unit, unitPrice: m.unit_price, stock: m.stock, imageUrl: m.image_url || '' }));
      return json({ materials: mats });
    }
    if (method === 'POST') {
      const b = await getBody(req);
      if (!b.name) return json({ error: '材料名称必填' }, 400);
      const idm = newId('m');
      await env.DB.prepare('INSERT INTO materials (id,name,unit,unit_price,stock,image_url) VALUES (?,?,?,?,?,?)')
        .bind(idm, b.name, b.unit || '个', Number(b.unitPrice) || 0, Number(b.stock) || 0, b.imageUrl || null).run();
      const row = await env.DB.prepare('SELECT * FROM materials WHERE id=?').bind(idm).first();
      return json({ material: { id: row.id, name: row.name, unit: row.unit, unitPrice: row.unit_price, stock: row.stock, imageUrl: row.image_url || '' } }, 201);
    }
    if (id) {
      if (method === 'PUT') {
        const b = await getBody(req);
        const sets = [], binds = [];
        ['name', 'unit', 'unitPrice', 'stock'].forEach((f, i) => {
          const col = ['name', 'unit', 'unit_price', 'stock'][i];
          if (b[f] !== undefined) { sets.push(col + '=?'); binds.push(Number.isFinite(Number(b[f])) && ['unit_price', 'stock'].includes(col) ? Number(b[f]) : b[f]); }
        });
        if (b.imageUrl !== undefined) { sets.push('image_url=?'); binds.push(b.imageUrl || null); }
        binds.push(id);
        await env.DB.prepare(`UPDATE materials SET ${sets.join(',')} WHERE id=?`).bind(...binds).run();
        const row = await env.DB.prepare('SELECT * FROM materials WHERE id=?').bind(id).first();
        return json({ material: { id: row.id, name: row.name, unit: row.unit, unitPrice: row.unit_price, stock: row.stock, imageUrl: row.image_url || '' } });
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

  // 按配方明细同步库存：oldComps 为旧用料（回退加回），newComps 为新用料（扣减）
  async function syncStock(env, oldComps, newComps) {
    const { results: mats } = await env.DB.prepare('SELECT * FROM materials').all();
    const mmap = {}; mats.forEach(m => mmap[m.id] = m);
    const net = new Map();
    for (const c of (oldComps || [])) net.set(String(c.materialId), (net.get(String(c.materialId)) || 0) - (Number(c.qty) || 0));
    for (const c of (newComps || [])) net.set(String(c.materialId), (net.get(String(c.materialId)) || 0) + (Number(c.qty) || 0));
    for (const [mid, v] of net) {
      if (!v) continue;
      const m = mmap[mid];
      let amt = Math.abs(v);
      if (m && !isLengthMaterial(m)) amt = Math.round(amt);
      if (amt <= 0) continue;
      const expr = v > 0 ? 'stock + ?' : 'MAX(0, stock - ?)';
      await env.DB.prepare('UPDATE materials SET stock = ' + expr + ' WHERE id=?').bind(amt, mid).run();
    }
  }

  if (resource === 'sales') {
    if (method === 'GET') {
      const { results } = await env.DB.prepare(
        `SELECT s.*, w.name AS work_name, w.emoji AS work_emoji
         FROM sales s JOIN works w ON w.id=s.work_id
         ORDER BY s.sold_at DESC LIMIT 6`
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
      // 售出只记录销售流水与利润；库存已在“做成作品”时扣减，此处不再扣
      await env.DB.prepare('INSERT INTO sales (id, work_id, quantity, unit_price, unit_cost, sold_at) VALUES (?,?,?,?,?,?)')
        .bind(sid, w.id, qty, e.price, e.cost, Date.now()).run();
      return json({ ok: true, id: sid }, 201);
    }
    if (method === 'PUT' || method === 'DELETE') {
      if (!user) return json({ error: '未授权,请先登录' }, 401);
      if (!id) return json({ error: '缺少记录 ID' }, 400);
      const sale = await env.DB.prepare('SELECT * FROM sales WHERE id=?').bind(id).first();
      if (!sale) return json({ error: '售出记录不存在' }, 404);
      if (method === 'DELETE') {
        // 删除售出记录只删除销售流水，不影响库存（库存在做成作品时已扣）
        await env.DB.prepare('DELETE FROM sales WHERE id=?').bind(id).run();
        return json({ ok: true });
      }
      // PUT：仅修改数量 / 单价 / 成本等销售明细，不动库存
      const b = await getBody(req);
      const newQty = b.quantity !== undefined ? Math.max(1, Number(b.quantity) || 0) : sale.quantity;
      if (newQty <= 0) return json({ error: '数量必须大于 0' }, 400);
      const newPrice = b.unit_price !== undefined ? (Number(b.unit_price) || 0) : sale.unit_price;
      const newCost = b.unit_cost !== undefined ? (Number(b.unit_cost) || 0) : sale.unit_cost;
      await env.DB.prepare('UPDATE sales SET quantity=?, unit_price=?, unit_cost=? WHERE id=?')
        .bind(newQty, newPrice, newCost, id).run();
      return json({ ok: true });
    }
    return json({ error: '方法不允许' }, 405);
  }

  if (resource === 'months' && method === 'GET') {
    // 点击某月份：返回该月全部售出明细
    if (id) {
      const { results } = await env.DB.prepare(
        `SELECT s.id, s.work_id, s.quantity, s.unit_price, s.unit_cost, s.sold_at,
                w.name AS work_name, w.emoji AS work_emoji
         FROM sales s JOIN works w ON w.id=s.work_id
         WHERE strftime('%Y-%m', datetime(sold_at/1000,'unixepoch','localtime'))=?
         ORDER BY s.sold_at DESC`
      ).bind(id).all();
      const items = results.map(s => ({
        id: s.id, workId: s.work_id, workName: s.work_name, emoji: s.work_emoji,
        quantity: s.quantity, unitPrice: s.unit_price, unitCost: s.unit_cost,
        profit: round((s.unit_price - s.unit_cost) * s.quantity), soldAt: s.sold_at
      }));
      return json({ month: id, items });
    }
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
    const base = b.name ? slugify(b.name) : (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : newId(''));
    const suffix = (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : newId('')).slice(0, 4);
    const key = safe + '/' + base + '_' + suffix + '.' + ext;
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
  // 注意：WHATWG URL 的 pathname 会对非 ASCII（如中文）重新做百分号编码，
  // 需 decodeURIComponent 还原，否则与 R2 中存储的解码 key 对不上而 404。
  let key = url.pathname.replace(/^\/img\/?/, '');
  if (!key) return new Response('Not found', { status: 404 });
  try { key = decodeURIComponent(key); } catch {}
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
