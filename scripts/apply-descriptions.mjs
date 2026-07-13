// 将人工写好的作品介绍写回数据库。
//
// 输入文件 scripts/.descriptions.json，格式：
//   {
//     "作品名": "介绍文字……",
//     "星河入梦": "以青金石为主石，银珠点缀，似星河倾泻腕间。"
//   }
// 作品名必须与线上作品名（即文件夹名）完全一致。
//
// 用法：
//   ADMIN_PASS=你的密码 node scripts/apply-descriptions.mjs
//
// 依赖：Node >= 18（使用内置 fetch，无需安装包）。

const WORKER_URL = process.env.WORKER_URL || 'https://jiazuo.xiebinmm.workers.dev';
const ADMIN_USER = process.env.ADMIN_USER || 'sjia';
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const DESC_PATH = new URL('./.descriptions.json', import.meta.url).pathname;
const fs = await import('node:fs');

if (!ADMIN_PASS) { console.error('请通过环境变量 ADMIN_PASS 提供管理员密码'); process.exit(1); }
if (!fs.existsSync(DESC_PATH)) { console.error('未找到 ' + DESC_PATH + '，请先按格式写好介绍'); process.exit(1); }

const descs = JSON.parse(fs.readFileSync(DESC_PATH, 'utf8'));
const names = Object.keys(descs);
if (!names.length) { console.error('介绍文件为空'); process.exit(1); }

async function login() {
  const r = await fetch(WORKER_URL + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS })
  });
  const j = await r.json();
  if (!j.token) throw new Error('登录失败: ' + JSON.stringify(j));
  return j.token;
}

async function api(method, p, token, body) {
  const r = await fetch(WORKER_URL + '/api' + p, {
    method, headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('API ' + method + ' ' + p + ' 失败(' + r.status + '): ' + JSON.stringify(j));
  return j;
}

async function main() {
  const token = await login();
  console.log('✅ 已登录');
  const { works } = await api('GET', '/works?full=1', token);
  const byName = new Map(works.map(w => [w.name, w]));

  let ok = 0, miss = 0;
  for (const name of names) {
    const text = (descs[name] || '').trim();
    const w = byName.get(name);
    if (!w) { console.log(`⚠️ 未找到作品「${name}」，跳过`); miss++; continue; }
    if (!text) { console.log(`⚠️ 「${name}」介绍为空，跳过`); miss++; continue; }
    await api('PUT', '/works/' + w.id, token, { description: text });
    console.log(`✍️ 「${name}」：已写入介绍（${text.length} 字）`);
    ok++;
  }
  console.log(`\n完成：写入 ${ok} 条，跳过 ${miss} 条`);
}

main().catch(e => { console.error('💥', e.message); process.exit(1); });
