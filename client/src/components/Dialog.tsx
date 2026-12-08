import { signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';

/* Jednoduchý modální systém: confirmDialog() / promptDialog() vracejí Promise. */

export interface DialogChoice {
  id: string;
  label: string;
  primary?: boolean;
  danger?: boolean;
}

interface DialogRequest {
  /** Unikátní pro každé otevření – tělo dialogu se pro nový požadavek vytvoří znovu. */
  id: number;
  kind: 'confirm' | 'prompt' | 'choice';
  choices?: DialogChoice[];
  title: string;
  message?: ComponentChildren;
  confirmLabel: string;
  danger?: boolean;
  initial?: string;
  validate?: (v: string) => string | null;
  resolve: (v: string | boolean | null) => void;
}

const current = signal<DialogRequest | null>(null);
let nextId = 1;
const open = (r: Omit<DialogRequest, 'id'>) => (current.value = { ...r, id: nextId++ });

export function confirmDialog(o: { title: string; message?: ComponentChildren; confirmLabel?: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    open({
      kind: 'confirm',
      title: o.title,
      message: o.message,
      confirmLabel: o.confirmLabel ?? 'Potvrdit',
      danger: o.danger,
      resolve: (v) => resolve(v === true),
    });
  });
}

/** Dialog s vlastními volbami; vrací id volby, nebo null při zrušení. */
export function choiceDialog(o: { title: string; message?: ComponentChildren; choices: DialogChoice[] }): Promise<string | null> {
  return new Promise((resolve) => {
    open({
      kind: 'choice',
      title: o.title,
      message: o.message,
      confirmLabel: '',
      choices: o.choices,
      resolve: (v) => resolve(typeof v === 'string' ? v : null),
    });
  });
}

export function promptDialog(o: {
  title: string;
  message?: ComponentChildren;
  initial?: string;
  confirmLabel?: string;
  validate?: (v: string) => string | null;
}): Promise<string | null> {
  return new Promise((resolve) => {
    open({
      kind: 'prompt',
      title: o.title,
      message: o.message,
      initial: o.initial ?? '',
      confirmLabel: o.confirmLabel ?? 'OK',
      validate: o.validate,
      resolve: (v) => resolve(typeof v === 'string' ? v : null),
    });
  });
}

/** Otevřené modály (poslední = nahoře); Escape zavírá jen ten nejvyšší (např. potvrzení nad dialogem stash). */
const modalStack: object[] = [];

export function Modal({ title, children, onClose, wide }: { title: string; children: ComponentChildren; onClose: () => void; wide?: boolean }) {
  const token = useRef({}).current;
  useEffect(() => {
    modalStack.push(token);
    return () => {
      const i = modalStack.lastIndexOf(token);
      if (i >= 0) modalStack.splice(i, 1);
    };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && modalStack[modalStack.length - 1] === token) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return (
    <div class="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div class={`modal${wide ? ' modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div class="modal-title">{title}</div>
        {children}
      </div>
    </div>
  );
}

export function DialogHost() {
  const req = current.value;
  return req ? <DialogBody key={req.id} req={req} /> : null;
}

function DialogBody({ req }: { req: DialogRequest }) {
  // Počáteční hodnota přímo ve stavu (ne až v efektu) – jinak by efekt po vykreslení
  // přepsal, co uživatel stihl napsat, a krátce by byla vidět hodnota z předchozího dialogu.
  const [value, setValue] = useState(req.initial ?? '');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);

  // Fokus a výběr synchronně hned po vložení do DOM (žádný časovač, který by se trefil do psaní).
  useLayoutEffect(() => {
    if (req.kind !== 'prompt') return okRef.current?.focus();
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    // u názvu souboru označit jen část před příponou
    const dot = el.value.lastIndexOf('.');
    if (dot > 0) el.setSelectionRange(0, dot);
    else el.select();
  }, []);

  const close = (v: string | boolean | null) => {
    current.value = null;
    req.resolve(v);
  };
  const submit = (e?: Event) => {
    e?.preventDefault();
    if (req.kind === 'confirm') return close(true);
    if (req.kind === 'choice') return;
    const v = value.trim();
    const err = req.validate?.(v) ?? (v ? null : 'Hodnota nesmí být prázdná.');
    if (err) return setError(err);
    close(v);
  };

  return (
    <Modal title={req.title} onClose={() => close(req.kind === 'confirm' ? false : null)}>
      <form onSubmit={submit}>
        {req.message && <div class="modal-body">{req.message}</div>}
        {req.kind === 'prompt' && (
          <div class="modal-body">
            <input ref={inputRef} class="input" value={value} maxLength={255} onInput={(e) => setValue((e.target as HTMLInputElement).value)} />
            {error && <div class="field-error">{error}</div>}
          </div>
        )}
        <div class="modal-actions">
          <button type="button" class="btn" onClick={() => close(req.kind === 'confirm' ? false : null)}>
            Zrušit
          </button>
          {req.kind === 'choice' ? (
            req.choices!.map((c, i) => (
              <button
                key={c.id}
                ref={i === 0 ? okRef : undefined}
                type="button"
                class={`btn${c.primary ? ' btn-primary' : ''}${c.danger ? ' btn-danger' : ''}`}
                onClick={() => close(c.id)}
              >
                {c.label}
              </button>
            ))
          ) : (
            <button ref={okRef} type="submit" class={`btn ${req.danger ? 'btn-danger' : 'btn-primary'}`}>
              {req.confirmLabel}
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}
