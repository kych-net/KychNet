import type { CSSProperties } from "react";
import type { SystemResources } from "../../api";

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

export function fmtDuration(secs: number): string {
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  return days > 0 ? `${days} 天 ${hours} 小时` : `${hours} 小时`;
}

/** 把时间戳或 ISO 时间显示成简短的本地时间；无效值原样返回。 */
export function fmtTime(value: string | number): string {
  const d = new Date(typeof value === "number" ? value * 1000 : value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
}

/** 指标卡网格：自适应列宽，窄屏自动落到单列。 */
export const metricGrid: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))",
  gap: "var(--k-space-4)",
};

/** 指标卡里的大数字。 */
export const bigNumber: CSSProperties = {
  fontSize: "var(--k-font-2xl)",
  fontWeight: 650,
  lineHeight: 1.2,
};

/** 用量条：超过 85% 变警示色；数字放在条外，避免被 8px 高的轨道裁掉。 */
export function UsageBar({ used, total }: { used: number; total: number }) {
  const percent = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
  return (
    <div className="k-stack" style={{ gap: 4 }}>
      <div
        role="progressbar"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        style={{
          height: 8,
          borderRadius: "var(--k-r-full)",
          background: "var(--k-surface-3)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            width: `${percent}%`,
            height: "100%",
            borderRadius: "var(--k-r-full)",
            background: percent >= 85 ? "var(--k-warn)" : "var(--k-accent)",
            transition: "width 0.3s ease",
          }}
        />
      </div>
      <span className="k-small k-muted">
        {percent}% · {fmtBytes(used)} / {fmtBytes(total)}
      </span>
    </div>
  );
}

/** 60 分钟迷你趋势图：保留原采样归一化算法，配色改用 k- 变量。 */
export function MiniTrend({
  history,
  value,
  max,
  label,
}: {
  history: SystemResources["history"];
  value: (point: SystemResources["history"][number]) => number | null;
  max: number;
  label: string;
}) {
  const points = history.flatMap((point, index) => {
    const current = value(point);
    if (current === null) return [];
    const x = history.length > 1 ? (index / (history.length - 1)) * 600 : 0;
    const y = 110 - Math.min(1, Math.max(0, current / max)) * 100;
    return [`${x.toFixed(1)},${y.toFixed(1)}`];
  });
  const xTicks = history.length > 1
    ? [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
        const point = history[Math.round(ratio * (history.length - 1))];
        const date = new Date(point.at * 1000);
        return {
          time: date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
          full: fmtTime(point.at),
        };
      })
    : [];
  return (
    <div className="k-stack" style={{ gap: 4 }}>
      <div style={{ display: "flex", gap: "var(--k-space-2)" }}>
        <div
          aria-hidden="true"
          className="k-xs k-faint"
          style={{ display: "grid", alignContent: "space-between", textAlign: "right", padding: "2px 0" }}
        >
          <span>{max}%</span>
          <span>{max / 2}%</span>
          <span>0%</span>
        </div>
        <div className="k-grow" style={{ position: "relative" }}>
          <svg
            viewBox="0 0 600 120"
            role="img"
            aria-label={label}
            preserveAspectRatio="none"
            style={{ display: "block", width: "100%", height: 120 }}
          >
            {[10, 35, 60, 85, 110].map((y) => (
              <line key={y} x1="0" y1={y} x2="600" y2={y} stroke="var(--k-border)" strokeWidth="1" />
            ))}
            {[0, 150, 300, 450, 600].map((x) => (
              <line key={x} x1={x} y1="10" x2={x} y2="110" stroke="var(--k-border)" strokeWidth="1" />
            ))}
            {points.length > 1 && (
              <polyline
                points={points.join(" ")}
                fill="none"
                stroke="var(--k-accent)"
                strokeWidth="2"
                vectorEffect="non-scaling-stroke"
              />
            )}
          </svg>
          {points.length < 2 && (
            <span
              className="k-small k-faint"
              style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}
            >
              正在积累历史采样…
            </span>
          )}
        </div>
      </div>
      {xTicks.length > 0 && (
        <div className="k-xs k-faint" style={{ display: "flex", justifyContent: "space-between" }}>
          {xTicks.map((tick, index) => (
            <span key={`${tick.full}-${index}`} title={tick.full}>{tick.time}</span>
          ))}
        </div>
      )}
    </div>
  );
}