import type { ReactNode } from "react";
import { Skeleton } from "./surfaces";

export type Column<T> = {
  key: string;
  head: ReactNode;
  render: (row: T) => ReactNode;
  width?: string;
  align?: "left" | "right";
};

type Props<T> = {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  loading?: boolean;
  empty?: ReactNode;
  onRowClick?: (row: T) => void;
};

/** 统一数据表：加载骨架、空态、可选行点击；窄屏横向滚动容器。 */
export function DataTable<T>({ columns, rows, rowKey, loading, empty, onRowClick }: Props<T>) {
  if (loading && rows.length === 0) return <Skeleton rows={4} />;
  return (
    <div className="k-table-wrap">
      <table className="k-table">
        <thead>
          <tr>
            {columns.map((col) => (
              <th key={col.key} style={{ width: col.width, textAlign: col.align ?? "left" }}>
                {col.head}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={columns.length} className="k-table-empty">
                {empty ?? "暂无数据"}
              </td>
            </tr>
          )}
          {rows.map((row) => (
            <tr
              key={rowKey(row)}
              className={onRowClick ? "k-table-clickable" : ""}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
            >
              {columns.map((col) => (
                <td key={col.key} style={{ textAlign: col.align ?? "left" }}>
                  {col.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}