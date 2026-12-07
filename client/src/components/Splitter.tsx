import { useRef } from 'preact/hooks';

interface Props {
  /** 'x' = svislý splitter (mění šířku), 'y' = vodorovný (mění výšku) */
  axis: 'x' | 'y';
  /** Vrátí aktuální hodnotu na začátku tažení. */
  getValue: () => number;
  /** Nastaví novou hodnotu (start + posun v px). */
  onChange: (value: number) => void;
  onReset?: () => void;
  /** Invertovat směr (např. panel ukotvený vpravo/dole). */
  invert?: boolean;
  label: string;
}

/** Splitter: tažení myší (pointer capture), šipky na klávesnici, dvojklik = výchozí velikost. */
export function Splitter({ axis, getValue, onChange, onReset, invert, label }: Props) {
  const start = useRef<{ pos: number; value: number } | null>(null);

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    start.current = { pos: axis === 'x' ? e.clientX : e.clientY, value: getValue() };
    document.body.classList.add(axis === 'x' ? 'resizing-x' : 'resizing-y');
    e.preventDefault();
  };
  const onPointerMove = (e: PointerEvent) => {
    if (!start.current) return;
    const delta = (axis === 'x' ? e.clientX : e.clientY) - start.current.pos;
    onChange(start.current.value + (invert ? -delta : delta));
  };
  const end = (e: PointerEvent) => {
    if (!start.current) return;
    start.current = null;
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    document.body.classList.remove('resizing-x', 'resizing-y');
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const step = e.shiftKey ? 50 : 10;
    const dec = axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
    const inc = axis === 'x' ? 'ArrowRight' : 'ArrowDown';
    if (e.key !== dec && e.key !== inc) return;
    const sign = (e.key === inc ? 1 : -1) * (invert ? -1 : 1);
    onChange(getValue() + sign * step);
    e.preventDefault();
  };

  return (
    <div
      class={`splitter splitter-${axis}`}
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      aria-label={label}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDblClick={onReset}
      onKeyDown={onKeyDown}
    />
  );
}
