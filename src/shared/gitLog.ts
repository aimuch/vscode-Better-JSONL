// Reads the output of `git log -z --numstat` and defines what the extension host sends to the heatmap.

export interface HeatCommit {
  hash: string;
  /** Day in the author's own time zone, as YYYY-MM-DD (GitHub counts days this way too). */
  day: string;
  author: string;
  subject: string;
  /** Tags on this commit. */
  tags?: string[];
  /** A merge: its changes belong to the merged commits, so it does not count. */
  merge?: true;
  /** Changed lines per folder (at most DIR_DEPTH levels deep, '' is the root): folder, added, deleted. */
  dirs: [dir: string, added: number, deleted: number][];
}

export interface HeatmapInit {
  type: 'init';
  repo: string;
  branch: string;
  lang: 'en' | 'zh-cn';
  theme: string;
  /** More than one repository is open: the view offers to change it. */
  several: boolean;
}

export type HeatmapHostMessage =
  | HeatmapInit
  | { type: 'commits'; commits: HeatCommit[]; progress: number }
  /** `capped`: older commits were left out. */
  | { type: 'done'; capped: boolean }
  | { type: 'failed'; message: string };

export type HeatmapWebviewMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'pickRepository' }
  | { type: 'openAsJsonl' }
  | { type: 'copy'; text: string };

export const DIR_DEPTH = 3;

/** Lock files are written by tools: their lines would hide the real work. */
const LOCK_FILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|go\.sum|flake\.lock)$/;

export const LOG_ARGS = [
  'log',
  '-z',
  '--numstat',
  '-M',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-show-signature',
  '--decorate-refs=refs/tags/*',
  '--format=%x01%H%x02%P%x02%aI%x02%aN%x02%D%x02%s',
];

const dirOf = (path: string): string => path.split('/').slice(0, -1).slice(0, DIR_DEPTH).join('/');

/** Takes the output in pieces of any size and returns the commits that are complete. */
export class GitLogParser {
  private rest = '';
  private commit: HeatCommit | undefined;
  private dirs = new Map<string, [number, number]>();
  /** Names still to come of a renamed file: the old one, then the new one. */
  private names = 0;
  private counts: [number, number] = [0, 0];

  push(text: string): HeatCommit[] {
    const parts = (this.rest + text).split('\0');
    this.rest = parts.pop() as string;
    const out: HeatCommit[] = [];
    for (const p of parts) this.token(p, out);
    return out;
  }

  /** The last commit. */
  end(): HeatCommit[] {
    const out: HeatCommit[] = [];
    if (this.rest) this.token(this.rest, out);
    this.rest = '';
    this.finish(out);
    return out;
  }

  private token(raw: string, out: HeatCommit[]): void {
    if (this.names) {
      this.names--;
      if (!this.names) this.add(raw);
      return;
    }
    if (raw.startsWith('\x01')) {
      this.finish(out);
      const [hash, parents, date, author, refs, ...subject] = raw.slice(1).split('\x02');
      const tags = refs
        .split(', ')
        .filter((r) => r.startsWith('tag: '))
        .map((r) => r.slice(5));
      this.commit = { hash, day: date.slice(0, 10), author, subject: subject.join('\x02'), dirs: [] };
      if (tags.length) this.commit.tags = tags;
      if (parents.includes(' ')) this.commit.merge = true;
      return;
    }
    // Git writes a line break between the commit and its files.
    const m = /^\n?(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(raw);
    if (!m) return;
    // "-" stands for a binary file.
    this.counts = [Number(m[1]) || 0, Number(m[2]) || 0];
    if (m[3]) this.add(m[3]);
    else this.names = 2;
  }

  private add(path: string): void {
    const [a, d] = this.counts;
    if ((!a && !d) || LOCK_FILE.test(path)) return;
    const dir = dirOf(path);
    const sum = this.dirs.get(dir);
    if (sum) {
      sum[0] += a;
      sum[1] += d;
    } else this.dirs.set(dir, [a, d]);
  }

  private finish(out: HeatCommit[]): void {
    if (!this.commit) return;
    this.commit.dirs = [...this.dirs].map(([dir, [a, d]]) => [dir, a, d]);
    this.dirs.clear();
    out.push(this.commit);
    this.commit = undefined;
  }
}

/** The history as JSON Lines, to look at it in the JSONL Next views. */
export function commitsToJsonl(commits: readonly HeatCommit[]): string {
  return commits
    .map((c) => {
      const sum = (k: 1 | 2) => c.dirs.reduce((n, d) => n + d[k], 0);
      return JSON.stringify({
        date: c.day,
        hash: c.hash,
        author: c.author,
        subject: c.subject,
        added: sum(1),
        deleted: sum(2),
        merge: !!c.merge,
        tags: c.tags ?? [],
        folders: c.dirs.map(([folder, added, deleted]) => ({ folder: folder || '.', added, deleted })),
      });
    })
    .join('\n');
}
