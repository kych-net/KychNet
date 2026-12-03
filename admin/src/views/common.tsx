import { useEffect, useRef, type ReactNode } from "react";
import { useGuardCtx } from "../hooks/useGuard";
import { Badge, Btn, EmptyState, Skeleton, useConfirm } from "../ui/primitives";

/* ============ 格式化 ============ */
export function fmtBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/** 构建耗时：秒 → 「x 秒 / x 分 y 秒 / x 分钟」。 */
export function fmtSpan(seconds: number | null | undefined): string {
  if (seconds == null) return "未知";
  if (seconds < 60) return `${seconds} 秒`;
  const m = Math.floor(seconds / 60);
  return seconds % 60 ? `${m} 分 ${seconds % 60} 秒` : `${m} 分钟`;
}

/** 开机时长：秒 → 「x 天 y 小时 / x 小时」。 */
export function fmtUptime(secs: number): string {
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  return days > 0 ? `${days} 天 ${hours} 小时` : `${hours} 小时`;
}

/** 秒级时间戳 → 本地时间。 */
export function fmtTime(ts: number): string {
  return new Date(ts * 1000).toLocaleString();
}

/** ISO 字符串或 null → 本地时间；空值给 fallback。 */
export function fmtDate(value: string | null, fallback = "从未"): string {
  return value ? new Date(value).toLocaleString() : fallback;
}

export const errMsg = (e: unknown): string => (e as Error).message;

/* ============ 表格（旧 DataTable 语义：sticky 表头 + 骨架 + 空态） ============ */
export type Column<T> = {
  key: string;
  head: ReactNode;
  width?: string;
  align?: "left" | "right";
  render: (row: T) => ReactNode;
};

export function Table<T>(props: {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  loading?: boolean;
  empty?: ReactNode;
}) {
  const { columns, rows, rowKey, loading, empty } = props;
  const align = (c: Column<T>): React.CSSProperties | undefined =>
    c.align === "right" ? { textAlign: "right", width: c.width } : c.width ? { width: c.width } : undefined;
  let body: ReactNode;
  if (loading && rows.length === 0) {
    body = (
      <tbody>
        <tr><td colSpan={columns.length} style={{ border: 0 }}><Skeleton rows={4} /></td></tr>
      </tbody>
    );
  } else if (rows.length === 0) {
    body = (
      <tbody>
        <tr><td className="tbl-empty" colSpan={columns.length}>{empty ?? "暂无数据"}</td></tr>
      </tbody>
    );
  } else {
    body = (
      <tbody>
        {rows.map((row) => (
          <tr key={rowKey(row)}>
            {columns.map((c) => (
              <td key={c.key} style={align(c)}>{c.render(row)}</td>
            ))}
          </tr>
        ))}
      </tbody>
    );
  }
  return (
    <div className="tbl-wrap">
      <table className="tbl">
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} style={align(c)}>{c.head}</th>
            ))}
          </tr>
        </thead>
        {body}
      </table>
    </div>
  );
}

export function ResponsiveTable<T>(props: Parameters<typeof Table<T>>[0] & {
  summary: (row: T) => ReactNode;
  details: (row: T) => ReactNode;
}) {
  const { rows, rowKey, loading, empty, summary, details } = props;
  return (
    <>
      <div className="admin-table"><Table {...props} /></div>
      <div className="admin-summaries">
        {rows.length ? (
          <ul>
            {rows.map(row => (
              <li key={rowKey(row)}>
                <details>
                  <summary>{summary(row)}</summary>
                  <div className="admin-row-details">{details(row)}</div>
                </details>
              </li>
            ))}
          </ul>
        ) : loading ? <Skeleton rows={4} /> : <EmptyState title={empty ?? "暂无数据"} />}
      </div>
    </>
  );
}

/* ============ 轮询：interval + 回调 ref；active=false 停表 ============ */
export function usePolling(fn: () => void, ms: number, active: boolean): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => ref.current(), ms);
    return () => window.clearInterval(id);
  }, [ms, active]);
}

/* ============ dirty 守卫：顶栏徽标 + 离开确认 + beforeunload ============ */
export function useDirtyGuard(dirty: boolean, message: string, title: string): void {
  const confirm = useConfirm();
  const { setGuard, setDirty } = useGuardCtx();
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    setDirty(dirty);
  }, [dirty, setDirty]);
  useEffect(() => {
    setGuard(async () => {
      if (!dirtyRef.current) return true;
      return confirm(message, { title, okLabel: "放弃改动并离开", cancelLabel: "继续编辑", danger: true });
    });
    return () => setGuard(null);
  }, [setGuard, confirm, message, title]);
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);
}

/* ============ 一次性凭据行：徽标 + 等宽码 + 复制 ============ */
export function SecretRow({ badge, value, onCopy }: { badge: string; value: string; onCopy: () => Promise<void> }) {
  return (
    <div className="row-tight" style={{ flexWrap: "wrap" }}>
      <Badge tone="accent">{badge}</Badge>
      <code style={{ fontFamily: "var(--font-mono)", fontSize: 13, overflowWrap: "anywhere" }}>{value}</code>
      <Btn size="sm" onClick={() => void onCopy()}>复制</Btn>
    </div>
  );
}

/* ============ 分节导航（设置页）：表单分节带「未保存」徽标 ============ */
export function SecNav<K extends string>(props: {
  items: { key: K; label: string; form?: boolean }[];
  value: K;
  onChange: (k: K) => void;
  dirty: boolean;
}) {
  const { items, value, onChange, dirty } = props;
  return (
    <>
      <nav className="sec-nav" aria-label="分节导航">
        {items.map((s) => (
          <button key={s.key} type="button" className={`sec-item ${value === s.key ? "on" : ""}`}
            aria-current={value === s.key ? "true" : undefined} onClick={() => onChange(s.key)}>
            <span>{s.label}</span>
            {dirty && s.form && value === s.key && <Badge tone="warn" style={{ marginLeft: "auto" }}>未保存</Badge>}
          </button>
        ))}
      </nav>
      <div className="sec-nav-mobile">
        <select className="inp" aria-label="设置分节" value={value} onChange={(event) => onChange(event.target.value as K)}>
          {items.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
        </select>
        {dirty && items.find((s) => s.key === value)?.form && <Badge tone="warn">未保存</Badge>}
      </div>
    </>
  );
}
