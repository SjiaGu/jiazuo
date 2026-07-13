// 批量上传本地已分类的作品图片到线上（R2 + D1）
//
// 约定（可改，见下方配置）：
//   - ROOT_DIR 下每个【直接子文件夹】= 大类（如 水晶 / 藏饰 / 玉石）；
//     大类下的每个【子文件夹】= 一个作品，文件夹名 = 作品名；
//     作品文件夹内的图片按文件名排序，第一张为封面。
//   - 若线上已存在同名作品，则更新其图片；否则自动新建作品（默认售价 888，封面取第一张图）。
//   - 大类名写入作品的 category 字段（访客可按大类筛选）。
//   - 介绍默认【人工手写】：上传完成后会导出封面清单 scripts/.covers-manifest.json，
//     由人工逐张看封面图写介绍，再用 scripts/apply-descriptions.mjs 写回。
//   - 可选：若配置了 VISION_API_KEY + VISION_BASE_URL（OpenAI 兼容视觉 API），
//     会用【封面图】按你设定的提示词生成介绍并自动提取作品名（AI 名字优先于文件夹名）。
//
// 用法：
//   ADMIN_PASS=你的密码 \
//   node scripts/bulk-upload.mjs /path/to/图片根目录
//
// 依赖：Node >= 18（使用内置 fetch，无需安装包）。

const WORKER_URL = process.env.WORKER_URL || 'https://jiazuo.xiebinmm.workers.dev';
const ADMIN_USER = process.env.ADMIN_USER || 'sjia';
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const ROOT_DIR = process.argv[2];
const DEFAULT_PRICE = Number(process.env.DEFAULT_PRICE || 888);
const MANIFEST_PATH = new URL('./.covers-manifest.json', import.meta.url).pathname;

const VISION_API_KEY = process.env.VISION_API_KEY || '';
const VISION_BASE_URL = process.env.VISION_BASE_URL || 'https://api.openai.com/v1/chat/completions';
const VISION_MODEL = process.env.VISION_MODEL || 'gpt-4o-mini';

const IMG_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif', 'heic', 'heif']);
const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif', heic: 'image/heic', heif: 'image/heif' };

if (!ROOT_DIR) { console.error('用法: node scripts/bulk-upload.mjs <图片根目录>'); process.exit(1); }
if (!ADMIN_PASS) { console.error('请通过环境变量 ADMIN_PASS 提供管理员密码'); process.exit(1); }

const fs = await import('node:fs');
const path = await import('node:path');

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

async function uploadImage(filePath, token) {
  const ext = filePath.split('.').pop().toLowerCase();
  const data = fs.readFileSync(filePath).toString('base64');
  const j = await api('POST', '/upload', token, {
    fileName: path.basename(filePath), folder: 'works', mime: MIME[ext] || 'application/octet-stream', data
  });
  return { url: j.fileUrl, data };
}

async function visionDescribe(imgBase64) {
  const r = await fetch(VISION_BASE_URL, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + VISION_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: VISION_MODEL,
      messages: [{ role: 'user', content: [
        { type: 'text', text: '识别珠宝，做文字介绍，并生成一个不超过四个汉字的名字：\n材质\n疗愈功效\n五行属性\n对应脉轮' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + imgBase64 } }
      ] }],
      max_tokens: 1024
    })
  });
  const j = await r.json();
  if (j.error) throw new Error('Vision API: ' + JSON.stringify(j.error));
  const text = (j.choices && j.choices[0] && j.choices[0].message.content || '').trim();
  // 提取名字：找 "名字：XXX" 或 "名称：XXX" 或行首 2-4 字
  let name = '';
  for (const line of text.split('\n')) {
    const m = line.match(/^.*?名字[：:]\s*["「]?([^"」\n]{1,4})["」]?/);
    if (m) { name = m[1]; break; }
  }
  return { description: text, aiName: name };
}

function listDirs(root) {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name);
}

function listImages(dir) {
  return fs.readdirSync(dir)
    .filter(f => IMG_EXT.has(f.split('.').pop().toLowerCase()))
    .sort()
    .map(f => path.join(dir, f));
}

async function main() {
  const token = await login();
  console.log('✅ 已登录');
  if (VISION_API_KEY) console.log('🤖 已启用自动生成介绍（视觉 API）');

  const { works } = await api('GET', '/works?full=1', token);
  const existing = new Map(works.map(w => [w.name, w]));

  const categories = listDirs(ROOT_DIR);
  console.log(`📂 发现 ${categories.length} 个大类: ${categories.join(' / ')}`);

  let created = 0, updated = 0, skipped = 0, desc = 0;
  const manifest = [];
  for (const cat of categories) {
    const catDir = path.join(ROOT_DIR, cat);
    const workFolders = listDirs(catDir);
    for (const name of workFolders) {
      const dir = path.join(catDir, name);
      const imgs = listImages(dir);
      if (!imgs.length) { console.log(`⚠️ ${cat}/${name}: 无图片，跳过`); skipped++; continue; }

      const urls = [];
      let coverData = null;
      for (const f of imgs) {
        try {
          const { url, data } = await uploadImage(f, token);
          urls.push(url);
          if (!coverData) coverData = data;
        } catch (e) { console.log(`  ❌ ${cat}/${name}/${path.basename(f)}: ${e.message}`); }
      }
      if (!urls.length) { skipped++; continue; }

      let description, aiName;
      if (VISION_API_KEY && coverData) {
        try { const r = await visionDescribe(coverData); description = r.description; aiName = r.aiName; desc++; }
        catch (e) { console.log(`  ⚠️ ${cat}/${name}: 生成介绍失败(${e.message})，留空`); }
      }

      const workName = aiName || name; // AI 提取的名字优先，没有则用文件夹名
      if (existing.has(name) || existing.has(workName)) {
        const w = existing.get(name) || existing.get(workName);
        const body = { images: urls, category: cat };
        if (description) body.description = description;
        if (aiName && aiName !== w.name) body.name = aiName; // 改名
        await api('PUT', '/works/' + w.id, token, body);
        console.log(`🔄 ${cat}/${name}${aiName ? ' → '+aiName : ''}: 更新 ${urls.length} 张图片${description ? ' + 介绍' : ''}`);
        updated++;
        manifest.push({ name: aiName || name, category: cat, coverLocal: imgs[0], coverUrl: urls[0], description: description || (w.description || '') });
      } else {
        const body = { name: workName, category: cat, images: urls, price: DEFAULT_PRICE };
        if (description) body.description = description;
        const w = await api('POST', '/works', token, body);
        console.log(`✨ ${cat}/${name}${aiName ? ' → '+aiName : ''}: 新建作品(¥${DEFAULT_PRICE}) + ${urls.length} 张图片${description ? ' + 介绍' : ''}`);
        created++;
        manifest.push({ name: workName, category: cat, coverLocal: imgs[0], coverUrl: urls[0], description: description || '' });
      }
    }
  }

  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2));
  console.log(`\n完成：新建 ${created} / 更新 ${updated} / 跳过 ${skipped}（其中自动生成介绍 ${desc} 条）`);
  console.log(`📝 封面清单已导出：${MANIFEST_PATH}`);
  if (!VISION_API_KEY) console.log('   接下来人工逐张看封面图写介绍，再运行 scripts/apply-descriptions.mjs');
}

main().catch(e => { console.error('💥', e.message); process.exit(1); });
