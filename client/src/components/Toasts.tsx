import { dismissToast, toasts } from '../app/store';

export function Toasts() {
  return (
    <div class="toasts" role="status" aria-live="polite">
      {toasts.value.map((t) => (
        <div key={t.id} class={`toast toast-${t.kind}`}>
          <span class="toast-symbol" aria-hidden="true">
            {t.kind === 'error' ? '✕' : t.kind === 'warn' ? '!' : 'i'}
          </span>
          <span class="toast-text">{t.text}</span>
          <button class="icon-btn" title="Zavřít" onClick={() => dismissToast(t.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
