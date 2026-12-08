import { useEffect, useRef, useState } from 'preact/hooks';
import { X, MoreHorizontal, FileWarning, ImageIcon } from 'lucide-preact';
import type { editor as MonacoEditorNs } from 'monaco-editor';
import { activeProject, activeProjectId, notify } from '../../app/store';
import { openContextMenu } from '../../components/ContextMenu';
import { confirmDialog } from '../../components/Dialog';
import { FileIcon } from '../explorer/file-icons';
import './typings-store';
import {
  acceptDisk,
  activateTab,
  activeFile,
  activeKey,
  activeTabs,
  autosave,
  closeTab,
  closeTabs,
  cursorInfo,
  diffKey,
  getModel,
  getViewState,
  hideConflict,
  loadMonaco,
  openFiles,
  restoreTabs,
  revealRequest,
  saveFile,
  setAutosave,
  setViewState,
  type OpenFileState,
} from './editor-store';
import { Welcome } from './Welcome';
import { projectDiff } from '../git/git-store';
import { GitDiffPane, GitDiffTab } from '../git/GitDiffPane';

type MonacoModule = typeof import('./monaco');

const fmtSize = (n?: number) =>
  n === undefined ? '' : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

export function EditorArea() {
  const pid = activeProjectId.value;
  useEffect(() => {
    if (pid) void restoreTabs(pid);
  }, [pid]);

  const tabs = activeTabs.value;
  const gitDiff = projectDiff.value;
  // Porovnání z Gitu se zobrazí místo aktivního souboru (soubor zůstane otevřený).
  const file = gitDiff?.active ? null : activeFile.value;
  const showDiff = !!file && diffKey.value === file.key && !!file.conflict;

  return (
    <section class="editor-area">
      <TabBar tabs={tabs} />
      {file && <Banners file={file} />}
      <div class="editor-body">
        {/* Monaco instance zůstává v DOM – přepínání záložek jen mění model. */}
        <MonacoHost visible={!!file && file.kind === 'text' && !showDiff} fileKey={file?.kind === 'text' ? file.key : null} />
        {showDiff && <DiffView file={file} />}
        {gitDiff?.active && <GitDiffPane d={gitDiff} />}
        {!file && !gitDiff?.active && <Welcome />}
        {file?.kind === 'loading' && <div class="placeholder">Načítám {file.path}…</div>}
        {file?.kind === 'error' && (
          <div class="placeholder">
            <FileWarning size={28} />
            <div>Soubor {file.path} nelze otevřít:</div>
            <div class="error-text">{file.error}</div>
          </div>
        )}
        {file?.kind === 'image' && <ImageViewer file={file} />}
        {file?.kind === 'binary' && (
          <div class="placeholder">
            <FileWarning size={28} />
            <div>
              <b>{file.path}</b> je binární soubor ({fmtSize(file.size)}).
            </div>
            <div class="muted">Binární soubory se v editoru neotevírají, aby se omylem nepřepsaly jako text.</div>
          </div>
        )}
        {file?.kind === 'too-large' && (
          <div class="placeholder">
            <FileWarning size={28} />
            <div>
              <b>{file.path}</b> je příliš velký ({fmtSize(file.size)}, limit {fmtSize(file.limit)}).
            </div>
            <div class="muted">Limit lze změnit v konfiguraci (files.maxTextBytes).</div>
          </div>
        )}
      </div>
    </section>
  );
}

function TabBar({ tabs }: { tabs: string[] }) {
  const files = openFiles.value;
  const gitDiff = projectDiff.value;
  const active = gitDiff?.active ? null : activeKey.value;
  const project = activeProject.value;
  return (
    <div class="tabbar" role="tablist">
      <div class="tabs-scroll">
        {tabs.map((k) => {
          const f = files[k];
          if (!f) return null;
          const name = f.path.slice(f.path.lastIndexOf('/') + 1);
          return (
            <div
              key={k}
              role="tab"
              aria-selected={k === active}
              class={`tab${k === active ? ' active' : ''}${f.deletedOnDisk ? ' deleted' : ''}`}
              title={`${f.path}${f.dirty ? ' – neuloženo' : ''}${f.deletedOnDisk ? ' – smazáno na disku' : ''}${f.conflict ? ' – konflikt s diskem' : ''}`}
              onClick={() => activateTab(k)}
              onAuxClick={(e) => e.button === 1 && void closeTab(k)}
              onContextMenu={(e) =>
                openContextMenu(e, [
                  { label: 'Zavřít', action: () => void closeTab(k) },
                  { label: 'Zavřít ostatní', action: () => void closeTabs(tabs.filter((t) => t !== k)) },
                  { label: 'Zavřít uložené', action: () => void closeTabs(tabs.filter((t) => !files[t]?.dirty)) },
                  'separator',
                  {
                    label: 'Kopírovat relativní cestu',
                    action: () => void navigator.clipboard?.writeText(f.path).catch(() => undefined),
                  },
                ])
              }
            >
              <FileIcon name={name} />
              <span class="tab-name">{name}</span>
              {f.conflict && (
                <span class="warn-text" title="Konflikt s diskem">
                  !
                </span>
              )}
              <button
                class={`tab-close${f.dirty ? ' dirty' : ''}`}
                title={f.dirty ? 'Neuloženo – zavřít' : 'Zavřít'}
                aria-label={f.dirty ? `Zavřít ${name} (neuloženo)` : `Zavřít ${name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTab(k);
                }}
              >
                <span class="dot" aria-hidden="true">
                  ●
                </span>
                <X size={13} class="x" />
              </button>
            </div>
          );
        })}
        {gitDiff && <GitDiffTab d={gitDiff} />}
      </div>
      <button
        class="icon-btn tabbar-menu"
        title="Další akce"
        disabled={!project}
        onClick={(e) =>
          openContextMenu(e as unknown as MouseEvent, [
            {
              label: autosave.value === 'off' ? 'Zapnout automatické ukládání (1 s)' : 'Vypnout automatické ukládání',
              action: () => setAutosave(autosave.value === 'off' ? 'afterDelay' : 'off'),
            },
            'separator',
            { label: 'Zavřít uložené záložky', action: () => void closeTabs(tabs.filter((t) => !files[t]?.dirty)) },
            { label: 'Zavřít všechny záložky', action: () => void closeTabs(tabs) },
          ])
        }
      >
        <MoreHorizontal size={16} />
      </button>
    </div>
  );
}

function Banners({ file }: { file: OpenFileState }) {
  if (file.conflict && !file.conflictHidden) {
    return (
      <div class="ed-banner warn" role="alert">
        <span>
          <b>{file.path}</b> byl změněn mimo editor{file.dirty ? ' a máš neuložené změny' : ''}. Nic nebylo přepsáno.
        </span>
        <span class="banner-actions">
          <button class="btn btn-small" onClick={() => (diffKey.value = file.key)}>
            Porovnat
          </button>
          <button
            class="btn btn-small"
            onClick={async () => {
              if (
                await confirmDialog({
                  title: 'Zahodit tvé změny?',
                  message: 'Buffer se nahradí verzí z disku. Změny lze vrátit přes Ctrl+Z.',
                  confirmLabel: 'Načíst z disku',
                  danger: true,
                })
              )
                acceptDisk(file.key);
            }}
          >
            Načíst z disku
          </button>
          <button
            class="btn btn-small btn-danger"
            onClick={async () => {
              if (
                await confirmDialog({
                  title: 'Přepsat soubor na disku?',
                  message: 'Verze na disku (např. změna od agenta nebo jiného editoru) bude nahrazena tvým bufferem.',
                  confirmLabel: 'Přepsat disk',
                  danger: true,
                })
              )
                await saveFile(file.key, { overwriteRevision: file.conflict!.diskRevision });
            }}
          >
            Přepsat disk mou verzí
          </button>
          <button class="btn btn-small" onClick={() => hideConflict(file.key)}>
            Později
          </button>
        </span>
      </div>
    );
  }
  if (file.deletedOnDisk) {
    return (
      <div class="ed-banner warn" role="alert">
        <span>
          <b>{file.path}</b> byl smazán na disku.{file.kind === 'text' ? ' Uložením (Ctrl+S) ho znovu vytvoříš.' : ''}
        </span>
        <span class="banner-actions">
          <button class="btn btn-small" onClick={() => void closeTab(file.key)}>
            Zavřít záložku
          </button>
        </span>
      </div>
    );
  }
  return null;
}

function ImageViewer({ file }: { file: OpenFileState }) {
  const [dims, setDims] = useState<string | null>(null);
  const src = `/api/projects/${file.projectId}/raw?path=${encodeURIComponent(file.path)}&v=${file.revision ?? ''}`;
  return (
    <div class="image-viewer">
      <div class="image-frame">
        <img
          src={src}
          alt={file.path}
          onLoad={(e) => setDims(`${(e.target as HTMLImageElement).naturalWidth} × ${(e.target as HTMLImageElement).naturalHeight} px`)}
        />
      </div>
      <div class="muted small">
        <ImageIcon size={12} /> {file.path} · {file.mime} · {fmtSize(file.size)}
        {dims && ` · ${dims}`}
      </div>
    </div>
  );
}

/* ---------------- Monaco editor ---------------- */

function MonacoHost({ visible, fileKey }: { visible: boolean; fileKey: string | null }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<MonacoEditorNs.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<MonacoModule | null>(null);
  const currentKey = useRef<string | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let disposed = false;
    let ro: ResizeObserver | null = null;
    void loadMonaco().then((m) => {
      if (disposed || !hostRef.current) return;
      monacoRef.current = m;
      const ed = m.monaco.editor.create(hostRef.current, {
        model: null,
        theme: 'wsl-studio-dark',
        fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, "JetBrains Mono", monospace',
        fontSize: 13,
        fontLigatures: false,
        minimap: { enabled: true },
        automaticLayout: false,
        scrollBeyondLastLine: false,
        renderWhitespace: 'selection',
        fixedOverflowWidgets: true,
        smoothScrolling: true,
        tabSize: 2,
        detectIndentation: true,
        unicodeHighlight: { ambiguousCharacters: false },
      });
      editorRef.current = ed;
      ed.addCommand(m.monaco.KeyMod.CtrlCmd | m.monaco.KeyCode.KeyS, () => {
        if (currentKey.current) void saveFile(currentKey.current);
      });
      const updateCursor = () => {
        const model = ed.getModel();
        const pos = ed.getPosition();
        if (!model || !pos) {
          cursorInfo.value = null;
          return;
        }
        const sel = ed.getSelection();
        const opts = model.getOptions();
        cursorInfo.value = {
          line: pos.lineNumber,
          col: pos.column,
          selected: sel ? model.getValueInRange(sel).length : 0,
          indent: opts.insertSpaces ? `Mezery: ${opts.tabSize}` : `Tabulátor: ${opts.tabSize}`,
        };
      };
      ed.onDidChangeCursorSelection(updateCursor);
      ed.onDidChangeModel(updateCursor);
      ro = new ResizeObserver(() => {
        const el = hostRef.current;
        if (el && el.clientWidth > 0 && el.clientHeight > 0) ed.layout();
      });
      ro.observe(hostRef.current);
      setReady(true);
    });
    return () => {
      disposed = true;
      ro?.disconnect();
      if (currentKey.current) setViewState(currentKey.current, editorRef.current?.saveViewState() ?? null);
      editorRef.current?.dispose();
      editorRef.current = null;
      cursorInfo.value = null;
    };
  }, []);

  // Přepnutí modelu při změně aktivní záložky.
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed || !ready) return;
    if (currentKey.current === fileKey) return;
    if (currentKey.current) setViewState(currentKey.current, ed.saveViewState());
    currentKey.current = fileKey;
    const model = fileKey ? getModel(fileKey) : null;
    ed.setModel(model);
    if (fileKey && model) {
      const vs = getViewState(fileKey);
      if (vs) ed.restoreViewState(vs);
      requestAnimationFrame(() => {
        ed.layout();
        ed.focus();
      });
    }
  }, [fileKey, ready, openFiles.value[fileKey ?? '']?.kind]);

  // Skok na řádek (Problémy, výsledky hledání).
  const reveal = revealRequest.value;
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed || !reveal || reveal.key !== currentKey.current) return;
    if (reveal.length) {
      // výsledek hledání: vybrat shodu
      ed.setSelection({ startLineNumber: reveal.line, startColumn: reveal.col, endLineNumber: reveal.line, endColumn: reveal.col + reveal.length });
    } else ed.setPosition({ lineNumber: reveal.line, column: reveal.col });
    ed.revealLineInCenter(reveal.line);
    ed.focus();
  }, [reveal?.seq, ready, fileKey]);

  useEffect(() => {
    if (visible) requestAnimationFrame(() => editorRef.current?.layout());
  }, [visible]);

  return <div class="monaco-host" ref={hostRef} style={{ display: visible ? 'block' : 'none' }} />;
}

/* ---------------- porovnání disk ↔ buffer ---------------- */

function DiffView({ file }: { file: OpenFileState }) {
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let disposed = false;
    let cleanup = () => undefined as void;
    void loadMonaco().then((m) => {
      const modified = getModel(file.key);
      if (disposed || !hostRef.current || !modified || !file.conflict) return;
      const original = m.monaco.editor.createModel(file.conflict.diskContent, modified.getLanguageId());
      const diff = m.monaco.editor.createDiffEditor(hostRef.current, {
        theme: 'wsl-studio-dark',
        automaticLayout: true,
        renderSideBySide: true,
        originalEditable: false,
        readOnly: false,
        fontFamily: '"Cascadia Code", Consolas, monospace',
        fontSize: 13,
      });
      diff.setModel({ original, modified });
      diff.getModifiedEditor().addCommand(m.monaco.KeyMod.CtrlCmd | m.monaco.KeyCode.KeyS, () => {
        notify('info', 'V porovnání použij „Přepsat disk mou verzí“ nebo „Načíst z disku“.');
      });
      cleanup = () => {
        diff.setModel(null);
        diff.dispose();
        original.dispose();
      };
    });
    return () => {
      disposed = true;
      cleanup();
    };
  }, [file.key, file.conflict?.diskRevision]);

  return (
    <div class="diff-view">
      <div class="diff-header">
        <span class="muted small">Vlevo: verze na disku (jen ke čtení) · Vpravo: tvůj buffer (editovatelný)</span>
        <button class="btn btn-small" onClick={() => (diffKey.value = null)}>
          Zavřít porovnání
        </button>
      </div>
      <div class="diff-host" ref={hostRef} />
    </div>
  );
}
