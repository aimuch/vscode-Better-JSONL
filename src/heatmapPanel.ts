// The panel with the commit heatmap of a repository that is open in VS Code.
import { randomBytes } from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { uiLanguage } from './config';
import { branchName, openRepositories, readHistory, repositoryOf } from './gitHistory';
import { commitsToJsonl, type HeatCommit, type HeatmapHostMessage, type HeatmapWebviewMessage } from './shared/gitLog';
import { t } from './shared/i18n';

export const HEATMAP_VIEW_TYPE = 'jsonlNext.commitHeatmap';

export class HeatmapPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private root = '';
  private several = false;
  private reading: AbortController | undefined;
  private commits: HeatCommit[] = [];
  private complete = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    /** Shows text as a JSON Lines document. */
    private readonly openJsonl: (title: string, text: string) => unknown,
  ) {}

  /** For the tests. */
  get state(): { root: string; commits: number; complete: boolean; visible: boolean } {
    return { root: this.root, commits: this.commits.length, complete: this.complete, visible: !!this.panel?.visible };
  }

  /** `from`: the repository of the Source Control view, whose menu holds this command too. */
  async show(from?: unknown): Promise<void> {
    const root = await this.chooseRepository(from);
    if (root) this.open(root);
  }

  private async chooseRepository(from?: unknown, ask = false): Promise<string | undefined> {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(t('JSONL Next: the commit heatmap runs Git, so it needs a trusted workspace.'));
      return undefined;
    }
    const given = (from as { rootUri?: unknown } | undefined)?.rootUri;
    const roots = await openRepositories();
    this.several = roots.length > 1;
    if (given instanceof vscode.Uri) return given.fsPath;
    if (!roots.length) {
      void vscode.window.showWarningMessage(t('JSONL Next: open a folder with a Git repository first.'));
      return undefined;
    }
    if (roots.length === 1) return roots[0];
    const file = vscode.window.activeTextEditor?.document.uri;
    const current = ask ? this.root : file?.scheme === 'file' ? repositoryOf(file.fsPath, roots) : undefined;
    const items = roots
      .map((r) => ({ label: path.basename(r), description: r }))
      .sort((a, b) => Number(b.description === current) - Number(a.description === current) || a.label.localeCompare(b.label));
    return (await vscode.window.showQuickPick(items, { placeHolder: t('Choose a repository for the commit heatmap'), matchOnDescription: true }))?.description;
  }

  private open(root: string): void {
    this.root = root;
    if (this.panel) {
      this.panel.reveal();
      void this.load();
      return;
    }
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel(HEATMAP_VIEW_TYPE, t('Commit heatmap'), vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [dist],
    });
    this.panel = panel;
    panel.webview.onDidReceiveMessage((m: HeatmapWebviewMessage) => this.onMessage(m));
    panel.onDidDispose(() => {
      this.reading?.abort();
      this.panel = undefined;
      this.commits = [];
    });
    panel.webview.html = this.html(panel.webview, dist);
  }

  private async onMessage(m: HeatmapWebviewMessage): Promise<void> {
    if (m.type === 'ready' || m.type === 'refresh') await this.load();
    else if (m.type === 'pickRepository') {
      const root = await this.chooseRepository(undefined, true);
      if (root) this.open(root);
    } else if (m.type === 'openAsJsonl') this.openAsJsonl();
    else if (m.type === 'copy') await vscode.env.clipboard.writeText(m.text);
  }

  openAsJsonl(): void {
    if (this.commits.length) this.openJsonl(`${path.basename(this.root)}-commits.jsonl`, commitsToJsonl(this.commits));
  }

  private async load(): Promise<void> {
    const panel = this.panel;
    if (!panel) return;
    this.reading?.abort();
    const reading = (this.reading = new AbortController());
    const current = () => !reading.signal.aborted && this.panel === panel;
    const post = async (m: HeatmapHostMessage) => (current() ? panel.webview.postMessage(m) : false);
    const root = this.root;
    const repo = path.basename(root);
    this.commits = [];
    this.complete = false;
    panel.title = t('Commit heatmap · {0}', repo);
    try {
      const branch = await branchName(root);
      const theme = vscode.workspace.getConfiguration('jsonlNext').get<string>('theme', 'vscode');
      await post({ type: 'init', repo, branch, lang: uiLanguage(), theme, several: this.several });
      const { capped } = await readHistory(
        root,
        (commits, progress) => {
          if (current()) for (const c of commits) this.commits.push(c);
          return post({ type: 'commits', commits, progress });
        },
        reading.signal,
      );
      if (!current()) return;
      this.complete = true;
      await post({ type: 'done', capped });
    } catch (e) {
      // Closing the panel or reading again ends the old run: nothing to report.
      await post({ type: 'failed', message: e instanceof Error ? e.message : String(e) });
    }
  }

  private html(webview: vscode.Webview, dist: vscode.Uri): string {
    const nonce = randomBytes(16).toString('hex');
    const file = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(dist, name));
    const csp = ["default-src 'none'", `style-src ${webview.cspSource} 'unsafe-inline'`, `script-src 'nonce-${nonce}'`].join('; ');
    return `<!DOCTYPE html>
<html lang="${uiLanguage() === 'zh-cn' ? 'zh-CN' : 'en'}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${file('webview.css')}">
<link rel="stylesheet" href="${file('heatmap.css')}">
<title>JSONL Next</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${file('heatmap.js')}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.panel?.dispose();
  }
}
