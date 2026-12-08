import { EventEmitter } from 'node:events';
import type { OutputEntry, OutputLevel } from '@wsls/shared';
import { redact } from '../log.js';

const PER_PROJECT = 300;

/**
 * Panel Výstup: události úloh a Gitu per projekt (ring buffer posledních 300 záznamů).
 * Úplný výstup procesů zůstává v jejich terminálech. Událost 'output' (OutputEntry).
 */
export class OutputLog extends EventEmitter {
  private entries = new Map<string, OutputEntry[]>();
  private seq = 0;

  add(projectId: string, level: OutputLevel, source: OutputEntry['source'], message: string, runId?: string): OutputEntry {
    const entry: OutputEntry = { seq: ++this.seq, ts: new Date().toISOString(), projectId, level, source, message: redact(message) };
    if (runId) entry.runId = runId;
    const list = this.entries.get(projectId) ?? [];
    list.push(entry);
    if (list.length > PER_PROJECT) list.splice(0, list.length - PER_PROJECT);
    this.entries.set(projectId, list);
    this.emit('output', entry);
    return entry;
  }

  of(projectId: string): OutputEntry[] {
    return this.entries.get(projectId) ?? [];
  }

  forget(projectId: string): void {
    this.entries.delete(projectId);
  }
}
