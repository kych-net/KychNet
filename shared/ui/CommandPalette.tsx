import { useEffect, useMemo, useState } from "react";
import { Dialog } from "./Dialog";

export type Command = {
  id: string;
  label: string;
  hint?: string;
  keywords?: string;
  run: () => void;
};

type Props = { open: boolean; onClose: () => void; commands: Command[] };

/** Ctrl+K 命令面板 v2：搜索＋方向键＋Enter。 */
export function CommandPalette({ open, onClose, commands }: Props) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter((command) =>
      `${command.label} ${command.keywords ?? ""} ${command.hint ?? ""}`.toLowerCase().includes(q),
    );
  }, [commands, query]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setIndex(0);
    }
  }, [open]);

  useEffect(() => {
    setIndex((current) => Math.min(current, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setIndex((current) => (current + 1) % Math.max(1, filtered.length));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setIndex((current) => (current - 1 + filtered.length) % Math.max(1, filtered.length));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const command = filtered[index];
      if (command) {
        onClose();
        command.run();
      }
    }
  }

  return (
    <Dialog open={open} onClose={onClose} label="命令面板" initialFocus="input" wide>
      <div className="k-palette" onKeyDown={onKeyDown}>
        <input
          className="k-input k-palette-input"
          value={query}
          placeholder="输入命令或搜索视图…"
          aria-label="搜索命令"
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="k-palette-list" role="listbox" aria-label="命令">
          {filtered.length === 0 && <p className="k-empty">没有匹配的命令</p>}
          {filtered.map((command, i) => (
            <button
              key={command.id}
              type="button"
              role="option"
              aria-selected={i === index}
              className={i === index ? "k-palette-item k-palette-active" : "k-palette-item"}
              onMouseEnter={() => setIndex(i)}
              onClick={() => {
                onClose();
                command.run();
              }}
            >
              <span>{command.label}</span>
              {command.hint && <small>{command.hint}</small>}
            </button>
          ))}
        </div>
        <p className="k-palette-foot k-faint k-xs">↑↓ 选择 · Enter 执行 · Esc 关闭</p>
      </div>
    </Dialog>
  );
}