import { signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';

/* Jednoduchý modální systém: confirmDialog() / promptDialog() vracejí Promise. */

interface DialogRequest {
  kind: 'confirm' | 'prompt';
  title: string;
  message?: ComponentChildren;
  confirmLabel: string;
  danger?: boolean;
  initial?: string;
  validate?: (v: string) => string | null;
  resolve: (v: string | boolean | null) => void;
}

const current = signal<DialogRequest | null>(null);

export function confirmDialog(o: { title: string; message?: ComponentChildren; confirmLabel?: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    current.value = {
      kind: 'confirm',
      title: o.title,
      message: o.message,
      confirmLabel: o.confirmLabel ?? 'Potvrdit',
      danger: o.danger,
      resolve: (v) => resolve(v === true),
    };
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
    current.value = {
      kind: 'prompt',
      title: o.title,
      message: o.message,
      initial: o.initial ?? '',
      confirmLabel: o.confirmLabel ?? 'OK',
      validate: o.validate,
      resolve: (v) => resolve(typeof v === 'string' ? v : null),
    };
  });
}

export function Modal({ title, children, onClose, wide }: { title: string; children: ComponentChildren; onClose: () => void; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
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
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!req) return;
    setValue(req.initial ?? '');
    setError(null);
    window.setTimeout(() => {
      if (req.kind === 'prompt') {
        inputRef.current?.focus();
        inputRef.current?.select();
      } else okRef.current?.focus();
    }, 0);
  }, [req]);

  if (!req) return null;
  const close = (v: string | boolean | null) => {
    current.value = null;
    req.resolve(v);
  };
  const submit = (e?: Event) => {
    e?.preventDefault();
    if (req.kind === 'confirm') return close(true);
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
            <input
              ref={inputRef}
              class="input"
              value={value}
              maxLength={100}
              onInput={(e) => setValue((e.target as HTMLInputElement).value)}
            />
            {error && <div class="field-error">{error}</div>}
          </div>
        )}
        <div class="modal-actions">
          <button type="button" class="btn" onClick={() => close(req.kind === 'confirm' ? false : null)}>
            Zrušit
          </button>
          <button ref={okRef} type="submit" class={`btn ${req.danger ? 'btn-danger' : 'btn-primary'}`}>
            {req.confirmLabel}
          </button>
        </div>
      </form>
    </Modal>
  );
}
