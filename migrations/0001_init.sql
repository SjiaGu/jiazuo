-- 嘉 · 手作 数据库初始化
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '个',
  unit_price REAL NOT NULL DEFAULT 0,
  stock REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS works (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  emoji TEXT,
  gradient TEXT,
  price REAL NOT NULL DEFAULT 0,
  image_url TEXT,
  created_at INTEGER NOT NULL,
  components TEXT
);
CREATE TABLE IF NOT EXISTS sales (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  unit_price REAL NOT NULL DEFAULT 0,
  unit_cost REAL NOT NULL DEFAULT 0,
  sold_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO users (username, password_hash, created_at) VALUES
  ('sjia', '69301fbbab5adc0f6e423abd0cd335a34ced054116ba32e0a48a86dbc4925842', 1782907200000),
  ('drbin', '2a28a49bf6958cc652d9b457a97efc65baca7d99d1afe3163c5f4fb9ab2e3d8d', 1782907200000);

INSERT OR IGNORE INTO materials (id, name, unit, unit_price, stock) VALUES
  ('m1', '阿富汗白玉 8mm', '颗', 0.35, 320),
  ('m2', '翡翠A货 6mm', '颗', 1.2, 85),
  ('m3', '紫水晶碎石', '颗', 0.5, 200),
  ('m4', '红玛瑙 10mm', '颗', 0.8, 120),
  ('m5', '黄铜隔珠 3mm', '颗', 0.15, 500),
  ('m6', '弹力绳 0.8mm', '米', 0.5, 30),
  ('m7', '青金石 8mm', '颗', 1.8, 45),
  ('m8', '925银扣头', '个', 3.5, 18),
  ('m9', '藏银隔片', '个', 0.6, 100),
  ('m10', '水晶线 透明', '卷', 0.3, 10),
  ('m11', '羊皮绳 2mm', '米', 2, 5);

INSERT OR IGNORE INTO works (id, name, emoji, gradient, price, image_url, created_at, components) VALUES
  ('w1', '星河入梦', '📿', 'linear-gradient(135deg,#d4a574,#e8c9a6)', 88, NULL, 1777723200000, '[{"materialId":"m1","qty":12},{"materialId":"m2","qty":8},{"materialId":"m5","qty":4},{"materialId":"m6","qty":0.4}]'),
  ('w2', '紫气东来', '💜', 'linear-gradient(135deg,#8e44ad,#a569bd)', 128, NULL, 1778414400000, '[{"materialId":"m3","qty":18},{"materialId":"m9","qty":6},{"materialId":"m8","qty":1},{"materialId":"m6","qty":0.4},{"materialId":"m7","qty":3}]'),
  ('w3', '朱砂痣', '❤️', 'linear-gradient(135deg,#c0392b,#e67e22)', 68, NULL, 1779105600000, '[{"materialId":"m4","qty":10},{"materialId":"m5","qty":4},{"materialId":"m6","qty":0.2}]'),
  ('w4', '青金石语', '🔷', 'linear-gradient(135deg,#2c3e7a,#5b7db5)', 168, NULL, 1780315200000, '[{"materialId":"m7","qty":14},{"materialId":"m8","qty":1},{"materialId":"m9","qty":4},{"materialId":"m10","qty":1}]'),
  ('w5', '翠微', '💚', 'linear-gradient(135deg,#2d6a4f,#52b788)', 198, NULL, 1780920000000, '[{"materialId":"m2","qty":16},{"materialId":"m11","qty":2},{"materialId":"m5","qty":8},{"materialId":"m8","qty":1}]'),
  ('w6', '月上眉梢', '⚪', 'linear-gradient(135deg,#7f8c8d,#bdc3c7)', 108, NULL, 1781524800000, '[{"materialId":"m1","qty":14},{"materialId":"m8","qty":1},{"materialId":"m6","qty":0.2}]');

INSERT OR IGNORE INTO sales (id, work_id, quantity, unit_price, unit_cost, sold_at) VALUES
  ('s1', 'w1', 2, 88, 14.6, 1779278400000),
  ('s2', 'w2', 1, 128, 21.7, 1779969600000),
  ('s3', 'w3', 3, 68, 8.7, 1780660800000),
  ('s4', 'w4', 1, 168, 31.4, 1782129600000),
  ('s5', 'w5', 1, 198, 27.9, 1783080000000),
  ('s6', 'w6', 2, 108, 8.5, 1783598400000);
