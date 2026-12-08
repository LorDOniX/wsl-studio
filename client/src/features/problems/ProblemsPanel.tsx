import { CircleX, TriangleAlert } from 'lucide-preact';
import { activeProjectId, projects } from '../../app/store';
import { openFile, problems } from '../editor/editor-store';

export function ProblemsPanel() {
  const pid = activeProjectId.value;
  const list = problems.value.filter((p) => p.projectId === pid);
  const others = problems.value.length - list.length;
  const projectName = (id: string) => projects.value.find((p) => p.id === id)?.name ?? id;
  return (
    <div class="problems">
      <div class="muted small problems-note">
        Diagnostika Monaca pro <b>otevřené soubory</b> (syntaxe a základní typová kontrola bez znalosti node_modules a tsconfig).
        {others > 0 && ` Další ${others} problémů je v jiných projektech.`}
      </div>
      {list.length === 0 ? (
        <div class="placeholder small">V otevřených souborech nejsou žádné problémy.</div>
      ) : (
        <ul class="problem-list">
          {list.map((p, i) => (
            <li
              key={i}
              class="problem-item"
              onClick={() => void openFile(p.projectId, p.path, { reveal: { line: p.line, col: p.col } })}
              title={`${projectName(p.projectId)}: ${p.path}:${p.line}:${p.col}`}
            >
              {p.severity === 'error' ? <CircleX size={14} class="error-text" /> : <TriangleAlert size={14} class="warn-text" />}
              <span class="sr-only">{p.severity === 'error' ? 'Chyba' : 'Varování'}</span>
              <span class="problem-msg">{p.message}</span>
              <span class="muted small">
                {p.path}:{p.line}:{p.col}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
