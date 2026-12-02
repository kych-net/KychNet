import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "./Dialog";

export type Command = {
  id: string;
  label: string;
  hint?: string;
  keywords?: string;
  run: () => void;
};

type Props = {
  open: boolean;
  onClose: () => void;
  commands: Command[];
};

/** Ctrl+K 命令面板：搜索＋方向键选择＋Enter 执行，焦点陷阱由 Dialog 提供。 */
export function CommandPalette({ open, onClose, commands }: Props) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter((command) =>
      `${command.label} ${command.keywords ?? ""} ${command.hint ?? ""}`
        .toLowerCase()
        .includes(q),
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
    <Dialog open={open} onClose={onClose} label="命令面板" initialFocus="input">
      <div className="ui-palette" onKeyDown={onKeyDown}>
        <input
          ref={inputRef}
          className="ui-palette-input"
          value={query}
          placeholder="输入命令或搜索视图…"
          aria-label="搜索命令"
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="ui-palette-list" role="listbox" aria-label="命令" ref={listRef}>
          {filtered.length === 0 && <p className="ui-state ui-empty">没有匹配的命令</p>}
          {filtered.map((command, i) => (
            <button
              key={command.id}
              type="button"
              role="option"
              aria-selected={i === index}
              className={i === index ? "ui-palette-item active" : "ui-palette-item"}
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
        <p className="ui-palette-foot hint">↑↓ 选择 · Enter 执行 · Esc 关闭</p>
      </div>
    </Dialog>
  );
}