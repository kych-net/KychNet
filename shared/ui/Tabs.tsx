import { useRef, type KeyboardEvent, type ReactNode } from "react";

export type TabItem<K extends string> = { key: K; label: ReactNode };

type Props<K extends string> = {
  items: TabItem<K>[];
  value: K;
  onChange: (key: K) => void;
  label: string;
};

/** 选项卡：roving tabindex + 方向键/Home/End，焦点跟随选中项。 */
export function Tabs<K extends string>({ items, value, onChange, label }: Props<K>) {
  const refs = useRef(new Map<K, HTMLButtonElement>());

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = items.findIndex((item) => item.key === value);
    let next = -1;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = (index + 1) % items.length;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = (index - 1 + items.length) % items.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = items.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const key = items[next].key;
    onChange(key);
    refs.current.get(key)?.focus();
  }

  return (
    <div className="ui-tabs" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {items.map((item) => (
        <button
          key={item.key}
          ref={(node) => {
            if (node) refs.current.set(item.key, node);
            else refs.current.delete(item.key);
          }}
          type="button"
          role="tab"
          aria-selected={item.key === value}
          tabIndex={item.key === value ? 0 : -1}
          className={item.key === value ? "ui-tab active" : "ui-tab"}
          onClick={() => onChange(item.key)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}