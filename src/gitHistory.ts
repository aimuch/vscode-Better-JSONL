// Finds the Git repositories that are open in VS Code and reads their history.
import { execFile, spawn } from 'child_process';
import * as path from 'path';
import * as vscode from 'vscode';
import { GitLogParser, LOG_ARGS, type HeatCommit } from './shared/gitLog';

/** Older commits are left out: the view keeps every commit in memory. */
export const MAX_COMMITS = 100_000;

/** The part of the API of the built-in Git extension that is used here. */
interface GitApi {
  git: { path: string };
  repositories: { rootUri: vscode.Uri }[];
}

async function gitApi(): Promise<GitApi | undefined> {
  try {
    const ext = vscode.extensions.getExtension<{ getAPI(v: 1): GitApi }>('vscode.git');
    return ext && (ext.isActive ? ext.exports : await ext.activate()).getAPI(1);
  } catch {
    // The Git extension is turned off (git.enabled).
    return undefined;
  }
}

let gitPath: string | undefined;

function env(): NodeJS.ProcessEnv {
  // Reading must not take locks that a commit of the user waits for, or ask for a password.
  return { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(gitPath ?? 'git', args, { cwd, env: env(), maxBuffer: 1 << 20, windowsHide: true }, (e, out, err) => (e ? reject(new Error(err.trim() || e.message)) : resolve(out.trim())));
  });
}

/** Root folders of the open repositories. */
export async function openRepositories(): Promise<string[]> {
  const api = await gitApi();
  gitPath = api?.git.path;
  const roots = new Set((api?.repositories ?? []).map((r) => r.rootUri.fsPath));
  // The Git extension finds repositories in the background, and it may be off.
  if (!roots.size) {
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      if (f.uri.scheme !== 'file') continue;
      const root = await git(f.uri.fsPath, ['rev-parse', '--show-toplevel']).catch(() => '');
      if (root) roots.add(path.normalize(root));
    }
  }
  return [...roots];
}

/** The repository that holds this file: the innermost one. */
export function repositoryOf(file: string, roots: readonly string[]): string | undefined {
  return roots
    .filter((r) => {
      const rel = path.relative(r, file);
      return !rel.startsWith('..') && !path.isAbsolute(rel);
    })
    .sort((a, b) => b.length - a.length)[0];
}

export async function branchName(root: string): Promise<string> {
  const name = await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '');
  return name === 'HEAD' ? git(root, ['rev-parse', '--short', 'HEAD']).catch(() => '') : name;
}

/**
 * Reads the history of the checked-out branch, newest commit first. `take` gets the commits in pieces;
 * reading waits until it is done with each one. The result says whether older commits were left out.
 */
export async function readHistory(
  root: string,
  take: (commits: HeatCommit[], progress: number) => PromiseLike<unknown>,
  signal: AbortSignal,
  max = MAX_COMMITS,
): Promise<{ capped: boolean }> {
  // A new repository has no commit yet: that is not an error.
  if (!(await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => ''))) return { capped: false };
  const total = Number(await git(root, ['rev-list', '--count', 'HEAD']));
  const goal = Math.max(1, Math.min(total, max));
  const child = spawn(gitPath ?? 'git', [...LOG_ARGS, `--max-count=${max}`, 'HEAD', '--'], { cwd: root, env: env(), signal, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', (s: string) => (errors = (errors + s).slice(0, 2000)));
  const closed = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  // Without this, an early end would count as an unhandled rejection.
  closed.catch(() => {});
  const parser = new GitLogParser();
  let seen = 0;
  child.stdout.setEncoding('utf8');
  for await (const text of child.stdout) {
    const commits = parser.push(text as string);
    seen += commits.length;
    if (commits.length) await take(commits, seen / goal);
  }
  const code = await closed;
  if (code !== 0) throw new Error(errors.trim() || `git log: ${code}`);
  const last = parser.end();
  if (last.length) await take(last, 1);
  return { capped: total > max };
}
