/**
 * 图标组件：管理端图标栏与工具条使用的内联 SVG 集合。
 *
 * 设计取舍：
 * 1. 不引入图标库 —— 管理端本就零运行时图标依赖，内联路径可随产物一起缓存，
 *    也避免为了十几个图标增加网络请求与包体。
 * 2. 统一 24×24 viewBox、stroke=currentColor、round 端点。这样图标颜色继承
 *    按钮文字色，主题/皮肤切换无需额外处理，禁用态用 opacity 即可。
 * 3. 用名称映射而非每个图标一个组件：新增图标只改一张表，调用方写
 *    <Icon name="contents" />，避免大量形状雷同的导出函数。
 */
import type { ReactNode } from "react";

export type IconName =
  | "contents" | "projects" | "runners" | "invites" | "users"
  | "settings" | "system" | "logs" | "profile" | "code"
  | "search" | "bell" | "sun" | "moon" | "plus" | "external" | "menu"
  | "panel" | "close" | "chevron" | "check";

/** 图标路径表：每个值是一段可直接放进 <svg> 的 children。 */
const PATHS: Record<IconName, ReactNode> = {
  // 内容：带折角与文字行的文档。
  contents: <><path d="M6 3h8l5 5v13H6z" /><path d="M14 3v5h5" /><path d="M9 13h7M9 17h7" /></>,
  // 项目：Git 分支（三个节点 + 连线）。
  projects: <><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="7" r="2" /><path d="M6 7v10M8 19c7 0 10-4 10-10" /></>,
  // 执行器：播放三角。
  runners: <path d="M8 5l12 7-12 7z" />,
  // 邀请码：钥匙。
  invites: <><circle cx="8" cy="15" r="4" /><path d="M11 12l8-8M17 6l2 2M15 8l2 2" /></>,
  // 用户：单人半身。
  users: <><circle cx="12" cy="8" r="4" /><path d="M4 21c0-4 3.5-7 8-7s8 3 8 7" /></>,
  // 设置：齿轮（外圈简化为放射线）。
  settings: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" /></>,
  // 资源监控：柱状图 + 基线。
  system: <><path d="M4 20V11M10 20V5M16 20v-6M22 20H2" /></>,
  // 日志：带项目符号的列表。
  logs: <><path d="M9 6h12M9 12h12M9 18h12" /><circle cx="4" cy="6" r="1" /><circle cx="4" cy="12" r="1" /><circle cx="4" cy="18" r="1" /></>,
  // 个人资料：圆环内人像。
  profile: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="9" r="3" /><path d="M6.5 19c1-3 3-4 5.5-4s4.5 1 5.5 4" /></>,
  // 搜索：放大镜。
  search: <><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></>,
  // 通知：铃铛。
  bell: <><path d="M18 9a6 6 0 10-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" /><path d="M10 21h4" /></>,
  // 主题：太阳（浅色）与月亮（深色）。
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>,
  moon: <path d="M21 12.8A9 9 0 1111.2 3 7 7 0 0021 12.8z" />,
  // 新建：加号。
  plus: <path d="M12 5v14M5 12h14" />,
  // 外链：箭头穿框。
  external: <><path d="M14 4h6v6M20 4l-9 9" /><path d="M18 14v6H4V6h6" /></>,
  // 菜单：三点。
  menu: <><circle cx="5" cy="12" r="1.4" /><circle cx="12" cy="12" r="1.4" /><circle cx="19" cy="12" r="1.4" /></>,
  // 侧栏：面板轮廓。
  panel: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  chevron: <path d="M9 6l6 6-6 6" />,
  check: <path d="M5 12l4 4L19 6" />,
  code: <><path d="M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16" /></>,
};

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
}
