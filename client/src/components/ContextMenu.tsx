import { signal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import type { ComponentChildren } from 'preact';

export interface MenuItem {
  label: string;
  icon?: ComponentChildren;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  action: () => void;
}
export type MenuEntry = MenuItem | 'separator';

const menu = signal<{ x: number; y: number; items: MenuEntry[] } | null>(null);

export function openContextMenu(e: MouseEvent, items: MenuEntry[]): void {
  e.preventDefault();
  e.stopPropagation();
  menu.value = { x: e.clientX, y: e.clientY, items };
}

export function ContextMenuHost() {
  const m = menu.value;
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!m) return;
    const close = (e: Event) => {
      if (e instanceof MouseEvent && ref.current?.contains(e.target as Node)) return;
      menu.value = null;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') menu.value = null;
    };
    window.addEventListener('mousedown', close, true);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', onKey, true);
    // nepřetékat mimo okno
    const el = ref.current;
    if (el) {
      const r = el.getBoundingClientRect();
      if (r.right > window.innerWidth) el.style.left = `${Math.max(4, window.innerWidth - r.width - 4)}px`;
      if (r.bottom > window.innerHeight) el.style.top = `${Math.max(4, window.innerHeight - r.height - 4)}px`;
      el.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    }
    return () => {
      window.removeEventListener('mousedown', close, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [m]);

  if (!m) return null;
  return (
    <div class="context-menu" ref={ref} style={{ left: `${m.x}px`, top: `${m.y}px` }} role="menu">
      {m.items.map((it, i) =>
        it === 'separator' ? (
          <div key={i} class="dropdown-sep" />
        ) : (
          <button
            key={i}
            role="menuitem"
            class={`menu-item${it.danger ? ' danger' : ''}`}
            disabled={it.disabled}
            onClick={() => {
              menu.value = null;
              it.action();
            }}
          >
            <span class="menu-icon">{it.icon}</span>
            <span class="menu-label">{it.label}</span>
            {it.shortcut && <span class="menu-shortcut">{it.shortcut}</span>}
          </button>
        ),
      )}
    </div>
  );
}
