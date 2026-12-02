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

const RECENT_KEY = "k-cmd-recent";

function readRecent(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((id) => typeof id === "string").slice(0, 5) : [];
  } catch {
    return [];
  }
}

function pushRecent(id: string) {
  const next = [id, ...readRecent().filter((item) => item !== id)].slice(0, 5);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {}
}

/** Ctrl+K 命令面板 v2：搜索＋方向键＋Enter；空搜索时最近使用置顶。 */
export function CommandPalette({ open, onClose, commands }: Props) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [recent, setRecent] = useState<string[]>([]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setIndex(0);
      setRecent(readRecent());
    }
  }, [open]);

  const ordered = useMemo(() => {
    const recentCommands = recent
      .map((id) => commands.find((command) => command.id === id))
      .filter((command): command is Command => command != null);
    const rest = commands.filter((command) => !recent.includes(command.id));
    return [...recentCommands, ...rest];
  }, [commands, recent]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return ordered;
    return ordered.filter((command) =>
      `${command.label} ${command.keywords ?? ""} ${command.hint ?? ""}`.toLowerCase().includes(q),
    );
  }, [ordered, query]);

  useEffect(() => {
    setIndex((current) => Math.min(current, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  function run(command: Command) {
    pushRecent(command.id);
    onClose();
    command.run();
  }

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
      if (command) run(command);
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
          {!query.trim() && recent.length > 0 && <p className="k-palette-recent">最近使用</p>}
          {filtered.length === 0 && <p className="k-empty">没有匹配的命令</p>}
          {filtered.map((command, i) => (
            <button
              key={command.id}
              type="button"
              role="option"
              aria-selected={i === index}
              className={i === index ? "k-palette-item k-palette-active" : "k-palette-item"}
              onMouseEnter={() => setIndex(i)}
              onClick={() => run(command)}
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