-- 隐藏项目：只在内容端（静态站点 /项目/）不展示，其它行为照旧。
-- 与 archived_at 的区别：归档会冻结 Git 通道、MCP 读写与静态构建；
-- hidden 只影响 snapshots() 的站点构建，Git 推送、MCP、管理端列表、
-- 编辑器与工作流等一律不受影响。默认 false，存量项目全部可见。
ALTER TABLE projects ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT false;
