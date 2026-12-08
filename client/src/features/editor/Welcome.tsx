import { RefreshCw } from 'lucide-preact';
import { health, refreshHealth } from '../../app/store';

function ToolRow({ label, status }: { label: string; status: { available: boolean; version: string | null; error?: string } | undefined }) {
  if (!status) return null;
  return (
    <tr>
      <td>{label}</td>
      <td class={status.available ? 'ok-text' : 'error-text'}>
        {status.available ? `✓ ${status.version ?? 'dostupné'}` : `✕ ${status.error ?? 'nedostupné'}`}
      </td>
    </tr>
  );
}

export function Welcome() {
  const h = health.value;
  return (
    <div class="welcome">
        <h2>WSL Studio</h2>
        <p class="muted">
          Otevři soubor v Průzkumníku (vlevo) nebo přes hledání (Ctrl+P, v obsahu Ctrl+Shift+F). Terminály jsou ve spodním panelu.
          Dev server spustíš tlačítkem ▶ v horní liště, náhled se zobrazí vpravo. Změny v Gitu najdeš v levé liště (ikona větve), AI agenty (Claude Code, Codex) pod ikonou robota.
        </p>
        <div class="welcome-cols">
          <div>
            <h3>Stav backendu</h3>
            {h ? (
              <table class="kv">
                <tbody>
                  <tr>
                    <td>Distribuce</td>
                    <td>{h.wslDistro ?? h.osName ?? 'neznámá'}</td>
                  </tr>
                  <tr>
                    <td>Node (backend)</td>
                    <td>{h.node}</td>
                  </tr>
                  <ToolRow label="node-pty" status={h.tools.nodePty} />
                  <ToolRow label="tmux" status={h.tools.tmux} />
                  <ToolRow label="git" status={h.tools.git} />
                  <ToolRow label="ripgrep (rg)" status={h.tools.rg} />
                </tbody>
              </table>
            ) : (
              <p class="muted">Načítám…</p>
            )}
            <button class="btn btn-small" onClick={() => void refreshHealth(true)}>
              <RefreshCw size={13} /> Znovu zkontrolovat
            </button>
          </div>
          <div>
            <h3>Klávesové zkratky</h3>
            <table class="kv">
              <tbody>
                <tr><td>Ctrl+S</td><td>uložit soubor</td></tr>
                <tr><td>Ctrl+P</td><td>hledat soubor podle názvu</td></tr>
                <tr><td>Ctrl+Shift+F</td><td>hledat v obsahu souborů</td></tr>
                <tr><td>Ctrl+H / Ctrl+Shift+H</td><td>nahradit v souboru / v projektu</td></tr>
                <tr><td>Ctrl+Shift+`</td><td>nový terminál</td></tr>
                <tr><td>Ctrl+B / Ctrl+J</td><td>postranní / spodní panel</td></tr>
                <tr><td>Ctrl+Alt+P</td><td>náhled</td></tr>
                <tr><td>Ctrl+C (s výběrem)</td><td>kopírovat z terminálu</td></tr>
                <tr><td>Ctrl+V, Ctrl+Shift+V</td><td>vložit do terminálu</td></tr>
              </tbody>
            </table>
            <p class="muted small">
              Prohlížeč si rezervuje některé zkratky (Ctrl+W, Ctrl+T, Ctrl+N), takže k terminálu se nedostanou.
            </p>
          </div>
        </div>
    </div>
  );
}

