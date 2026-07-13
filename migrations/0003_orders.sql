-- 订单表：从顾客“订购”到管理员“下单 / 发货”全流程
-- 状态：ordered(订购) -> placed(下单) -> shipped(发货)
CREATE TABLE IF NOT EXISTS orders (
  id          TEXT PRIMARY KEY,
  order_no    TEXT NOT NULL,            -- 订单号：YYYYMMDD + 作品名 + 当日序号
  work_id     TEXT NOT NULL,
  work_name   TEXT NOT NULL,
  contact     TEXT,                    -- 顾客联系方式（可选项，由顾客填写）
  status      TEXT NOT NULL DEFAULT 'ordered',  -- ordered / placed / shipped
  sale_id     TEXT,                      -- 下单/发货后对应的售出记录 id（用于回滚/删除联动）
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_work ON orders(work_id);
