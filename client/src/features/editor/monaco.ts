/**
 * Inicializace Monaca (načítá se líně – až při otevření prvního souboru).
 * Workery přes Vite `?worker` → samostatné soubory ze stejného originu (CSP worker-src 'self').
 */
import * as monaco from 'monaco-editor';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/language/json/json.worker?worker';
import CssWorker from 'monaco-editor/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/language/html/html.worker?worker';
import TsWorker from 'monaco-editor/language/typescript/ts.worker?worker';

self.MonacoEnvironment = {
  getWorker(_id: string, label: string) {
    switch (label) {
      case 'json':
        return new JsonWorker();
      case 'css':
      case 'scss':
      case 'less':
        return new CssWorker();
      case 'html':
      case 'handlebars':
      case 'razor':
        return new HtmlWorker();
      case 'typescript':
      case 'javascript':
        return new TsWorker();
      default:
        return new EditorWorker();
    }
  },
};

monaco.editor.defineTheme('wsl-studio-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [],
  colors: {
    'editor.background': '#15181C',
    'editor.foreground': '#D5D9E0',
    'editorLineNumber.foreground': '#5C6370',
    'editorLineNumber.activeForeground': '#D5D9E0',
    'editor.lineHighlightBackground': '#1B1F24',
    'editor.selectionBackground': '#8267E855',
    'editorCursor.foreground': '#D5D9E0',
    'editorWidget.background': '#1B1F24',
    'editorWidget.border': '#30353D',
    'minimap.background': '#15181C',
    'editorGutter.background': '#15181C',
    'scrollbarSlider.background': '#30353D99',
    'diffEditor.insertedTextBackground': '#52D38B22',
    'diffEditor.removedTextBackground': '#E46B7522',
  },
});

/*
 * IntelliSense: standardní TS worker Monaca. Nezná node_modules ani tsconfig projektu,
 * proto ignorujeme chyby "modul nenalezen" (jinak by Problémy hlásily nepravdivé chyby).
 */
const ts = monaco.typescript;
const compilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.NodeJs,
  jsx: ts.JsxEmit.ReactJSX,
  allowJs: true,
  allowNonTsExtensions: true,
  allowSyntheticDefaultImports: true,
  esModuleInterop: true,
  strict: true,
  skipLibCheck: true,
  isolatedModules: true,
};
const ignoredDiagnostics = [2307, 2792, 7016, 2875, 1259, 2686];
for (const defaults of [ts.typescriptDefaults, ts.javascriptDefaults]) {
  defaults.setCompilerOptions(compilerOptions);
  defaults.setDiagnosticsOptions({ noSemanticValidation: false, noSyntaxValidation: false, diagnosticCodesToIgnore: ignoredDiagnostics });
  defaults.setEagerModelSync(true);
}

export { monaco };
export const typescriptVersion = ts.typescriptVersion;

const NAME_LANG: Record<string, string> = {
  '.bashrc': 'shell',
  '.bash_profile': 'shell',
  '.profile': 'shell',
  '.zshrc': 'shell',
  '.env': 'ini',
  '.npmrc': 'ini',
  '.editorconfig': 'ini',
  '.gitignore': 'plaintext',
  'dockerfile': 'dockerfile',
  'makefile': 'plaintext',
};

/** Jazyk podle názvu souboru (Monaco jinak hádá podle přípony URI). */
export function languageFor(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  if (NAME_LANG[name]) return NAME_LANG[name];
  if (name.startsWith('.env.')) return 'ini';
  if (name.endsWith('.mts') || name.endsWith('.cts')) return 'typescript';
  if (name.endsWith('.mjs') || name.endsWith('.cjs')) return 'javascript';
  if (name.endsWith('.jsonc') || name === 'tsconfig.json' || name.startsWith('tsconfig.')) return 'json';
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
  const lang = monaco.languages.getLanguages().find((l) => l.extensions?.includes(ext) || l.filenames?.some((f) => f.toLowerCase() === name));
  return lang?.id;
}

export function modelUri(projectId: string, path: string): monaco.Uri {
  return monaco.Uri.from({ scheme: 'file', path: `/wsls/${projectId}/${path}` });
}

/** Opak modelUri – vrátí projectId a relativní cestu, nebo null pro cizí modely. */
export function parseModelUri(uri: monaco.Uri): { projectId: string; path: string } | null {
  if (uri.scheme !== 'file') return null;
  const m = /^\/wsls\/([a-z0-9]+)\/(.+)$/.exec(uri.path);
  return m ? { projectId: m[1]!, path: m[2]! } : null;
}
