-- 嘉 · 手作：作品增加「介绍」字段（访客翻转卡片后展示）
ALTER TABLE works ADD COLUMN description TEXT DEFAULT '';
