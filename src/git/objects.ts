import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { captureFiles, changedFiles } from './files';
import { splitNames, type Git, type RunOptions } from './git';
import type { Step } from '../shared/rewrite';

/** Two sides changed the same lines, so the result needs a person. */
export class Clash extends Error {
    constructor(readonly files: readonly string[]) {
        super(
            `This would clash in ${files
                .map(f => f.split('/').pop())
                .slice(0, 3)
                .join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''}`,
        );
    }
}

/** What came out, or the files that clash. */
type Clashing<T> =
    { readonly result: T; readonly clashes?: undefined } | { readonly result?: undefined; readonly clashes: readonly string[] };

/** Tries something that may clash, and tells which files do. */
export async function clashing<T>(work: () => Promise<T>): Promise<Clashing<T>> {
    try {
        return { result: await work() };
    } catch (error) {
        if (error instanceof Clash) { return { clashes: error.files }; }
        throw error;
    }
}

export interface Replayed {
    readonly tip: string;
    /** What became of each commit. */
    readonly became: ReadonlyMap<string, string>;
}

/** Merges and copies commits inside git's database. No file and no branch changes. */
export class Objects {
    private readonly trees = new Map<string, Promise<string>>();

    private constructor(
        private readonly git: Git,
        private readonly env: Record<string, string>,
        private readonly sign: boolean,
        private readonly takesTrees: boolean,
    ) {}

    /** Works in the repository's own database. */
    static async open(git: Git): Promise<Objects> {
        const [sign, version] = await Promise.all([git.value(['config', '--type=bool', 'commit.gpgSign']), gitVersion(git)]);
        return new Objects(git, {}, sign === 'true', mergesTrees(version));
    }

    /** Works in a database that is thrown away, so that looking ahead leaves nothing behind. */
    static async tryOut<T>(git: Git, work: (objects: Objects) => Promise<T>): Promise<T> {
        const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'visual-git-'));
        try {
            const real = (await git.read(['rev-parse', '--path-format=absolute', '--git-path', 'objects'])).trimEnd();
            const env = { GIT_OBJECT_DIRECTORY: folder, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(real) };
            return await work(new Objects(git, env, false, mergesTrees(await gitVersion(git))));
        } finally {
            await fs.rm(folder, { recursive: true, force: true });
        }
    }

    /** Merges two commits like `git merge` would, and returns the merge commit. */
    async merge(ours: string, theirs: string, message: string): Promise<string> {
        const tree = await this.mergeTrees([ours, theirs]);
        return this.commit(tree, [ours, theirs], message);
    }

    /** Copies commits on top of another one, like a rebase. Commits that have nothing left to change are skipped. */
    async replay(onto: string, steps: readonly Step[]): Promise<Replayed> {
        const became = new Map<string, string>();
        let tip = onto;
        for (const { commits, keeps = commits[0], message } of steps) {
            const before = await this.tree(tip);
            let tree = before;
            for (const id of commits) { tree = await this.apply(tree, id); }
            const wasEmpty = commits.length === 1 && (await this.changesNothing(commits[0]));
            if (tree !== before || wasEmpty) { tip = await this.copy(keeps, tree, tip, message); }
            commits.forEach(id => became.set(id, tip));
        }
        return { tip, became };
    }

    /** What a tree looks like with the changes of one commit added, or taken away. */
    async apply(tree: string, commit: string, { backwards = false } = {}): Promise<string> {
        const parent = await this.git.value(['rev-parse', '--verify', '--quiet', `${commit}^`]);
        const before = parent ? await this.tree(parent) : await this.emptyTree(),
            after = await this.tree(commit);
        return backwards ? this.mergeChange(after, tree, before) : this.mergeChange(before, tree, after);
    }

    changedFiles(from: string, to: string): Promise<string[]> {
        return changedFiles(this.git, from, to, this.env);
    }

    /** The tree of a folder with its uncommitted changes to some files. */
    async uncommitted(folder: Git, files: readonly string[]): Promise<string> {
        return (await captureFiles(folder, files, [], this.env)).work;
    }

    /** Adds the difference between two trees to a third one. */
    async mergeChange(base: string, ours: string, theirs: string): Promise<string> {
        if (ours === base) { return theirs; }
        if (theirs === base || theirs === ours) { return ours; }
        return this.mergeTrees(this.takesTrees ? [`--merge-base=${base}`, ours, theirs] : await this.asCommits(base, ours, theirs));
    }

    tree(commit: string): Promise<string> {
        const known = this.trees.get(commit) ?? this.git.read(['rev-parse', `${commit}^{tree}`], { env: this.env }).then(s => s.trim());
        this.trees.set(commit, known);
        return known;
    }

    async commit(tree: string, parents: readonly string[], message: string, author: Record<string, string> = {}): Promise<string> {
        const args = [
            '-c',
            'i18n.commitEncoding=UTF-8',
            'commit-tree',
            tree,
            ...parents.flatMap(p => ['-p', p]),
            ...(this.sign ? ['-S'] : []),
            '-F',
            '-',
        ];
        return this.run(args, { input: message, env: author });
    }

    private async changesNothing(commit: string): Promise<boolean> {
        const parent = await this.git.value(['rev-parse', '--verify', '--quiet', `${commit}^`]);
        return !!parent && (await this.tree(parent)) === (await this.tree(commit));
    }

    /** The same commit with another tree and parent. A new subject replaces the first paragraph; the rest stays. */
    private async copy(commit: string, tree: string, parent: string, subject?: string): Promise<string> {
        const [name, email, date, ...body] = (
            await this.git.read([
                'log',
                '-1',
                '--no-show-signature',
                '--date=raw',
                '--encoding=UTF-8',
                '--format=%an%x00%ae%x00%ad%x00%B',
                commit,
            ])
        ).split('\0');
        const message = body.join('\0').trimEnd();
        const text = subject === undefined ? message : subject + (/\n[ \t]*\n[^]*/.exec(message)?.[0] ?? '');
        return this.commit(tree, [parent], `${text}\n`, { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: `@${date}` });
    }

    private async mergeTrees(sides: readonly string[]): Promise<string> {
        const { code, stdout } = await this.git.write(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ...sides], {
            env: this.env,
            ok: [0, 1],
            quiet: true,
        });
        const [tree, ...files] = splitNames(stdout);
        if (code === 1) { throw new Clash([...new Set(files)]); }
        return tree;
    }

    /** Two commits whose common parent is the base, for a git that only merges commits. */
    private async asCommits(base: string, ours: string, theirs: string): Promise<string[]> {
        const wrap = (tree: string, ...parents: string[]) =>
            this.run(['commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-m', 'visual-git'], { env: NOBODY });
        const parent = await wrap(base);
        return Promise.all([wrap(ours, parent), wrap(theirs, parent)]);
    }

    private emptyTree(): Promise<string> {
        return this.run(['hash-object', '-t', 'tree', '-w', '--stdin'], {});
    }

    private async run(args: readonly string[], { env, ...options }: RunOptions): Promise<string> {
        return (await this.git.write(args, { ...options, env: { ...this.env, ...env }, quiet: true })).stdout.trim();
    }
}

const NOBODY = Object.fromEntries(
    ['AUTHOR', 'COMMITTER'].flatMap(who => [
        [`GIT_${who}_NAME`, 'visual-git'],
        [`GIT_${who}_EMAIL`, 'visual-git'],
        [`GIT_${who}_DATE`, '@0 +0000'],
    ]),
);

/** Since Git 2.45, `git merge-tree` takes trees as well as commits. */
function mergesTrees(version: readonly number[]): boolean {
    return atLeast(version, 2, 45);
}

export async function gitVersion(git: Git): Promise<readonly number[]> {
    return (/(\d+)\.(\d+)/.exec(await git.read(['version'])) ?? []).slice(1).map(Number);
}

export function atLeast([major = 0, minor = 0]: readonly number[], wantedMajor: number, wantedMinor: number): boolean {
    return major > wantedMajor || (major === wantedMajor && minor >= wantedMinor);
}
