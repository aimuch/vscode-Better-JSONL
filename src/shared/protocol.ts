// Messages between the extension host and the JSONL Next webview.
import type { Lang, LanguageSetting } from './i18n';

export type ViewKind = 'formatted' | 'grid' | 'graph';
export type ExpandMode = 'focus' | 'all';
export type JsonPath = (string | number)[];
/** 'vscode' follows the VS Code color theme; 'system' follows the operating system. */
export type ThemeMode = 'vscode' | 'light' | 'dark' | 'system';
export type WrapSetting = 'followEditor' | 'on' | 'off';
export type ExportRowFormat = 'jsonl' | 'csv' | 'json' | 'md' | 'tsv' | 'sql';
export type ExportAssetFormat = 'svg' | 'png' | 'ts' | 'json' | 'py' | 'go' | 'rs' | 'sql';

export type LineMutation =
  | { op: 'insert'; after: number; text: string }
  | { op: 'delete'; lines: number[] }
  | { op: 'rewrite'; edits: { line: number; original: string; text: string }[] };

/** Settings the webview may change (keys under "jsonlNext."). */
export const SETTING_KEYS = [
  'theme',
  'wordWrap',
  'indent',
  'defaultView',
  'jsonl.expandMode',
  'graph.maxNodes',
  'syncSelection',
  'preview.followActiveEditor',
  'formatDocument.enabled',
  'expandLines.showReminder',
  'language',
] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

export interface ViewerConfig {
  defaultView: ViewKind;
  expandMode: ExpandMode;
  indent: number;
  graphMaxNodes: number;
  syncSelection: boolean;
  /** The side preview switches to the JSON/JSONL editor that becomes active. */
  followActiveEditor: boolean;
  theme: ThemeMode;
  wordWrap: WrapSetting;
  /** Word wrap resolved for this document (wordWrap, or editor.wordWrap when it is 'followEditor'). */
  wrap: boolean;
  formatDocument: boolean;
  expandReminder: boolean;
  /** The language setting, the language in use, and the VS Code display language. */
  language: LanguageSetting;
  lang: Lang;
  vscodeLanguage: string;
  /** The webview sends a "report" after each render. Only the tests turn this on. */
  reports: boolean;
}

/**
 * One change of a text document: the range it replaces (line and character, in the text
 * before the change) and the new text.
 */
export interface TextChange {
  sl: number;
  sc: number;
  el: number;
  ec: number;
  text: string;
}

export interface DocInfo {
  uri: string;
  fileName: string;
  languageId: string;
  isJsonl: boolean;
  /** 'editor' = custom editor (replaces the text editor). 'preview' = side panel. */
  host: 'editor' | 'preview';
  /**
   * The file is too large for VS Code to give to an extension. The host reads it from disk
   * and sends it as "chunk" messages (UTF-8 bytes). `bytes` is the file size.
   */
  large?: { bytes: number; gzip?: boolean };
  /** The view cannot write to the file (for example a remote large or compressed file). */
  readOnly?: boolean;
}

/** Explicit finite-state-machine snapshot exposed for E2E harnesses, developers, and AI agents (AX). */
export interface WebviewMachineSnapshot {
  lifecycle: 'booting' | 'streaming' | 'parsing-json' | 'scanning' | 'ready' | 'error';
  querySyntax: 'auto' | 'regex' | 'literal' | 'sql';
  projection: 'off' | 'projecting' | 'projected';
  search: 'idle' | 'running' | 'awaiting-modules';
  modal: string | null;
  popover: string | null;
  mutation: 'idle' | 'cell' | 'record' | 'insert-open' | 'batch';
  export: 'idle' | 'streaming';
}

/** A summary the webview reports after each render. The E2E tests read it. */
export interface RenderReport {
  fileName: string;
  view: ViewKind;
  expandMode: ExpandMode;
  isJsonl: boolean;
  active: number;
  selected: number[];
  stats: { lines: number; valid: number; errors: number; blank: number; parsed: number; jsonc: boolean };
  formatted?: { totalRows: number; expandedRecords: number; renderedRows: number; firstRecord: number };
  /** JSON Lines: the start of the raw text of the active line. */
  activeText?: string;
  /** `unfiltered`: rows before the column filters. `filters`: the active column filters (text, unticked value count). */
  grid?: { rows: number; columns: string[]; openCells: number; unfiltered: number; filters: Record<string, { text: string; exclude: number }> };
  graph?: { nodes: number; edges: number; truncated: boolean; selectedPath?: string };
  /** The search text. */
  query: string;
  matches: number;
  filterOnly: boolean;
  wrap: boolean;
  /** The theme in use: 'vscode' when the VS Code theme applies. */
  theme: 'vscode' | 'light' | 'dark';
  /** The file arrives as bytes; `loading` while chunks are still on the way. */
  large: boolean;
  loading: boolean;
  /** A search over a large file is still running. */
  searching: boolean;
  /** Limits that hide data right now (also shown in the status bar). */
  notes: string[];
  settingsOpen: boolean;
  lang: Lang;
  version: number;
  machines?: WebviewMachineSnapshot;
}

export type HostMessage =
  | { type: 'init'; doc: DocInfo; text: string; version: number; config: ViewerConfig; bytes?: number }
  | { type: 'update'; text: string; version: number; bytes?: number }
  /**
   * The changes since the text the webview has (version `base`), for JSON Lines documents.
   * They apply in order. `lineCount` and `chars` describe the document after them: when the
   * webview gets something else, it asks for the whole text ("resync").
   */
  | { type: 'edit'; base: number; version: number; lineCount: number; chars: number; eol: 1 | 2; changes: TextChange[] }
  /** A piece of a large file. `version` is the version of the "init" it belongs to. */
  | { type: 'chunk'; version: number; data: Uint8Array; done: boolean; read?: number }
  /** A large file grew: the new bytes at its end (follow mode, or "Load new lines"). */
  | { type: 'append'; version: number; data: Uint8Array }
  | { type: 'selection'; lines: number[]; active: number; truncated?: boolean }
  | { type: 'config'; config: ViewerConfig }
  | { type: 'setView'; view: ViewKind }
  | { type: 'toggleExpandMode' }
  | { type: 'toggleWrap' }
  | { type: 'exportRows'; which: 'rows' | 'selected'; format: ExportRowFormat }
  /** `line` and `text`: a large file, where the view shows the written line itself. */
  | { type: 'editResult'; ok: boolean; message?: string; line?: number; text?: string; cell?: boolean; batch?: boolean }
  /** jq module files, by "jq:path" or "json:path": their text, or null when there is none. */
  | { type: 'modules'; files: Record<string, string | null> }
  | { type: 'exportReady'; id: number; ok: boolean }
  | { type: 'exportDone'; id: number; ok: boolean; message: string }
  | { type: 'fileDiff'; otherName: string; otherText: string }
  | {
      type: 'streamFileDiff';
      otherName: string;
      mode: 'key' | 'line';
      keyField: string | null;
      added: number;
      removed: number;
      modified: number;
      unchanged: number;
      entries: { kind: 'added' | 'removed' | 'modified'; keyLabel: string; leftLine?: number; rightLine?: number; leftText?: string; rightText?: string }[];
    }
  | { type: 'schemaLoaded'; name: string; text: string }
  | { type: 'notice'; message: string; action?: 'reload' | 'append' };

export type WebviewMessage =
  | { type: 'ready' }
  /** What the webview shows the document as. A .json file with one value per line is JSON Lines. */
  | { type: 'docMode'; isJsonl: boolean; concatenated?: boolean }
  /** The changes did not fit: send the whole text again. */
  | { type: 'resync' }
  /** The last "update" or "edit" is on screen: the next one can come. */
  | { type: 'updated' }
  /** jq import / include: read these module files (paths relative to the document's folder). */
  | { type: 'readModules'; keys: string[] }
  /** Read the large file from disk again. */
  | { type: 'reload' }
  | { type: 'select'; line: number }
  | { type: 'reveal'; line: number; path: JsonPath }
  /** `exact`: write the text as it is (a cell edit); otherwise it is made compact. */
  | { type: 'editLine'; line: number; original: string; text: string; exact?: boolean; cell?: boolean }
  /** One JSON document: replace the value at `path` with the JSON `text`. `version` is the version the view has. */
  | { type: 'editValue'; path: JsonPath; version: number; text: string; cell?: boolean }
  /** Insert, delete, or batch-rewrite lines in a JSON Lines document. */
  | { type: 'mutateLines'; version: number; mutation: LineMutation }
  /** Large files: follow the end of the file (new bytes are added to the view as they come). */
  | { type: 'follow'; on: boolean }
  | { type: 'loadAppended' }
  /** Export rows: the host asks where to save, then the view sends the text in pieces. */
  | { type: 'exportStart'; id: number; format: ExportRowFormat; name: string; rows: number }
  | { type: 'exportData'; id: number; data: string; done: boolean; cancel?: boolean }
  /** Open two records side by side in the VS Code diff editor. */
  | { type: 'diff'; left: { title: string; text: string }; right: { title: string; text: string } }
  /** Ask the host to pick and read another JSON/JSONL file for cross-file diffing. */
  | { type: 'compareWithFile' }
  /** Ask the host to pick a .schema.json file from disk for JSON Schema validation. */
  | { type: 'pickSchema' }
  | { type: 'copy'; text: string }
  | { type: 'openAsText' }
  | { type: 'export'; format: ExportAssetFormat; data: string; name: string }
  | { type: 'setSetting'; key: SettingKey; value: unknown }
  | { type: 'openSettings' }
  | { type: 'report'; report: RenderReport };
