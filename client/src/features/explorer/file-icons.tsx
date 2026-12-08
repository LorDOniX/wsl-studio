import { File, FileCode, FileJson, FileText, FileImage, FileTerminal, Folder, FolderOpen, Link2, Settings2, Lock } from 'lucide-preact';

/** Ikona a barevná třída podle typu souboru. */
export function FileIcon({ name, dir, open, symlink }: { name: string; dir?: boolean; open?: boolean; symlink?: boolean }) {
  const size = 15;
  if (dir) return open ? <FolderOpen size={size} class="fi fi-dir" /> : <Folder size={size} class="fi fi-dir" />;
  if (symlink) return <Link2 size={size} class="fi fi-link" />;
  const lower = name.toLowerCase();
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  if (['ts', 'tsx', 'mts', 'cts'].includes(ext)) return <FileCode size={size} class="fi fi-ts" />;
  if (['js', 'jsx', 'mjs', 'cjs'].includes(ext)) return <FileCode size={size} class="fi fi-js" />;
  if (['html', 'htm', 'vue', 'svelte'].includes(ext)) return <FileCode size={size} class="fi fi-html" />;
  if (['css', 'scss', 'less'].includes(ext)) return <FileCode size={size} class="fi fi-css" />;
  if (['json', 'jsonc'].includes(ext)) return <FileJson size={size} class="fi fi-json" />;
  if (['md', 'markdown', 'txt', 'rst'].includes(ext)) return <FileText size={size} class="fi fi-md" />;
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'avif'].includes(ext)) return <FileImage size={size} class="fi fi-img" />;
  if (['sh', 'bash', 'zsh'].includes(ext) || lower === '.bashrc' || lower === '.zshrc') return <FileTerminal size={size} class="fi fi-sh" />;
  if (['yml', 'yaml', 'toml', 'ini'].includes(ext) || lower.startsWith('.env') || lower.startsWith('.') ) return <Settings2 size={size} class="fi fi-cfg" />;
  if (lower.endsWith('lock') || lower.endsWith('-lock.json') || ext === 'lock') return <Lock size={size} class="fi fi-cfg" />;
  return <File size={size} class="fi" />;
}
