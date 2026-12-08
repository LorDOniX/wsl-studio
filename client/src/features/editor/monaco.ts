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
import type { ProjectTypings } from '@wsls/shared';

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
 * IntelliSense: standardní TS worker Monaca (bez LSP). Deklarace z node_modules a volby z tsconfigu aktivního
 * projektu se doplní přes applyTypings(); úplné to není (limity, vzory v exports), proto dál ignorujeme
 * chyby "modul nenalezen" (jinak by Problémy hlásily nepravdivé chyby).
 */
const ts = monaco.typescript;
type CompilerOptions = Parameters<typeof ts.typescriptDefaults.setCompilerOptions>[0];
const compilerOptions: CompilerOptions = {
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

/* ---------------- typy projektu (node_modules + tsconfig) ---------------- */

const TARGETS: Record<string, number> = {
  es3: 0,
  es5: 1,
  es6: 2,
  es2015: 2,
  es2016: 3,
  es2017: 4,
  es2018: 5,
  es2019: 6,
  es2020: 7,
  es2021: 8,
  es2022: 9,
  es2023: 10,
  es2024: 11,
  esnext: 99,
};
const JSX: Record<string, number> = { preserve: 1, react: 2, 'react-native': 3, 'react-jsx': 4, 'react-jsxdev': 5 };
/** Volby, které ovlivňují kontrolu typů v editoru a dají se převzít beze změny. */
const COPY_OPTIONS = [
  'strict',
  'noImplicitAny',
  'strictNullChecks',
  'strictFunctionTypes',
  'strictBindCallApply',
  'strictPropertyInitialization',
  'strictBuiltinIteratorReturn',
  'noImplicitThis',
  'useUnknownInCatchVariables',
  'alwaysStrict',
  'noUnusedLocals',
  'noUnusedParameters',
  'exactOptionalPropertyTypes',
  'noImplicitReturns',
  'noFallthroughCasesInSwitch',
  'noUncheckedIndexedAccess',
  'noImplicitOverride',
  'noPropertyAccessFromIndexSignature',
  'allowUnreachableCode',
  'allowUnusedLabels',
  'experimentalDecorators',
  'emitDecoratorMetadata',
  'useDefineForClassFields',
  'esModuleInterop',
  'allowSyntheticDefaultImports',
  'checkJs',
  'resolveJsonModule',
  'allowImportingTsExtensions',
  'allowArbitraryExtensions',
  'verbatimModuleSyntax',
  'jsxImportSource',
  'types',
];

/**
 * compilerOptions z tsconfigu (tvar tsconfigu, viz ProjectTypings) → volby TS workeru Monaca.
 * Modulová resoluce je vždy `bundler` (ESNext): v editoru neznáme package.json "type" ani přípony jako tsc,
 * takže node16/nodenext by hlásily nepravdivé chyby.
 */
export function mapCompilerOptions(projectId: string, opts: Record<string, unknown> | null): CompilerOptions {
  // 100 = ModuleResolutionKind.Bundler (TS 5.x v Monacu; enum v API Monaca zná jen Classic/NodeJs)
  const out: CompilerOptions = { ...compilerOptions, module: ts.ModuleKind.ESNext, moduleResolution: 100 as CompilerOptions['moduleResolution'] };
  if (!opts) return out;
  const target = typeof opts.target === 'string' ? TARGETS[opts.target.toLowerCase()] : undefined;
  if (target !== undefined) out.target = target;
  const jsx = typeof opts.jsx === 'string' ? JSX[opts.jsx.toLowerCase()] : undefined;
  if (jsx !== undefined) out.jsx = jsx;
  if (Array.isArray(opts.lib)) out.lib = opts.lib.filter((l): l is string => typeof l === 'string').map((l) => `lib.${l.toLowerCase()}.d.ts`);
  for (const k of COPY_OPTIONS) if (opts[k] !== undefined) out[k] = opts[k] as CompilerOptions[string];
  if (opts.paths && typeof opts.paths === 'object') {
    out.paths = opts.paths as CompilerOptions['paths'];
    const base = typeof opts.baseUrl === 'string' ? opts.baseUrl.replace(/^\.?\/?/, '').replace(/\/?$/, '/') : '';
    out.baseUrl = `file:///wsls/${projectId}/${base === '/' ? '' : base}`;
  }
  return out;
}

let appliedTypings: string | null = null;

/** Nastaví deklarace a volby aktivního projektu (předchozí projekt se odebere – globální typy se nesmí míchat). */
export function applyTypings(projectId: string | null, t: ProjectTypings | null): void {
  const key = projectId && t ? `${projectId}:${t.elapsedMs}:${t.totalBytes}:${t.files.length}` : null;
  if (key === appliedTypings) return;
  appliedTypings = key;
  const libs = projectId && t ? t.files.map((f) => ({ content: f.content, filePath: `file:///wsls/${projectId}/${f.path}` })) : [];
  const opts = projectId && t ? mapCompilerOptions(projectId, t.compilerOptions) : compilerOptions;
  for (const defaults of [ts.typescriptDefaults, ts.javascriptDefaults]) {
    defaults.setExtraLibs(libs);
    defaults.setCompilerOptions(opts);
  }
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
  dockerfile: 'dockerfile',
  makefile: 'plaintext',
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
