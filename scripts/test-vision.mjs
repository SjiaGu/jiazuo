// 试验：用 SiliconFlow (DeepSeek-VL2) 分析珠宝图
// 用法：node scripts/test-vision.mjs /path/to/image.jpg

const API_KEY = 'sk-iihkycrxikabfcuilqblhwfrqlvogxvzwennsnjofajwmbsb';
const BASE_URL = 'https://api.siliconflow.cn/v1/chat/completions';
const MODEL = 'Qwen/Qwen3-VL-8B-Instruct';
const fs = await import('node:fs');
const path = await import('node:path');

const imgPath = process.argv[2];
if (!imgPath) { console.error('用法: node scripts/test-vision.mjs <图片路径>'); process.exit(1); }

const ext = path.extname(imgPath).slice(1).toLowerCase();
const mime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[ext] || 'image/jpeg';
const base64 = fs.readFileSync(imgPath).toString('base64');

const prompt = `识别珠宝，做文字介绍，并生成一个不超过四个汉字的名字：
材质
疗愈功效
五行属性
对应脉轮`;

const r = await fetch(BASE_URL, {
  method: 'POST',
  headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: MODEL,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + base64 } }
      ]
    }],
    max_tokens: 1024
  })
});

const j = await r.json();
if (j.error) { console.error('API 错误:', JSON.stringify(j.error)); process.exit(1); }
const text = j.choices?.[0]?.message?.content || '';
console.log('=== 完整返回 ===');
console.log(text);

// 提取名字：匹配 "名字：XXX" 或 "名字:XXX" 或 "名称：XXX"
let name = '';
const lines = text.split('\n').filter(l => l.trim());
for (const line of lines) {
  const m = line.match(/^.*?名字[：:]\s*(.{1,4})/);
  if (m) { name = m[1]; break; }
}
// 也试试第一行或行首简短词
if (!name) {
  const first = lines[0].replace(/^[#*\-—\s]+/, '').trim();
  if (first.length <= 6) name = first;
}
console.log('\n=== 提取的作品名 ===');
console.log(name || '（未提取到）');
