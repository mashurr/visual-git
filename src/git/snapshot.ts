import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Git } from './git';
import { readFolder, readFolders, type Folder } from './folders';
import { HistoryReader } from './history';
import { currentBranch, HEADS, readRefs, type Refs } from './refs';
import { StashReader } from './stashes';
import { readSubmodules, submodulePaths } from './submodules';
import { pickLanes, type LaneChoices } from '../shared/lanes';
import type { Outer, Repo, Worktree } from '../shared/model';

/** What someone chose to see, on top of what the graph shows by itself. */
export interface ViewChoices extends LaneChoices {
    /** How many lanes fit on the screen. */
    readonly room: number;
    /** Commits to show that would otherwise be folded away. */
    readonly keep: ReadonlySet<string>;
    /** How many more old commits of the main branch to show. */
    readonly older: number;
}

export interface Snapshot {
    readonly repo: Repo;
    readonly refs: Refs;
}

/** Asks git for everything the graph shows. Folders are only looked at again when something changed in them. */
export class SnapshotReader {
    private folders = new Map<string, Worktree>();
    /** Folders to look at again. */
    private stale: string[] = [];
    private allStale = false;
    private readonly history: HistoryReader;
    private readonly stashes: StashReader;
    private gitDir?: Promise<string>;

    constructor(
        private readonly git: Git,
        private readonly kind: Repo['kind'],
        readonly email: string,
    ) {
        this.history = new HistoryReader(git, email);
        this.stashes = new StashReader(git);
    }

    /** Something may have changed in a folder, or in all of them. */
    invalidate(folder?: string): void {
        if (folder) {
            this.stale.push(folder);
        } else {
            this.allStale = true;
        }
    }

    async read(view: ViewChoices): Promise<Snapshot> {
        const [refs, folders, stashes, submodules, outer, fetchedAt] = await Promise.all([
            readRefs(this.git, this.email),
            readFolders(this.git),
            this.stashes.read(),
            submodulePaths(this.git).then(paths => readSubmodules(this.git, paths)),
            this.kind === 'submodule' ? readOuter(this.git) : undefined,
            this.fetchedAt(),
        ]);
        const worktrees = await this.readWorktrees(folders);
        const current = worktrees.find(w => w.current);
        const head = { branch: current?.branch, id: current?.head ?? '' };
        const picked = pickLanes({
            branches: refs.branches,
            worktrees,
            head: head.branch,
            mainline: refs.mainline,
            choices: view,
            room: view.room,
            now: Date.now(),
        });
        const history = await this.history.read({
            refs,
            names: picked.lanes,
            head,
            keep: view.keep,
            older: view.older,
            submodules: submodules.map(s => s.path),
        });
        const known = new Set([...history.lanes.map(l => l.name), refs.mainline, ...worktrees.map(w => w.branch)]);
        return {
            refs,
            repo: {
                root: this.git.root,
                name: path.basename(this.git.root),
                kind: this.kind,
                outer,
                mainline: refs.mainline,
                head,
                commits: history.commits,
                lanes: history.lanes,
                older: history.older,
                branches: Object.fromEntries(
                    [...known].flatMap(name => {
                        const branch = name && refs.branches.get(name);
                        return branch ? [[name, branch]] : [];
                    }),
                ),
                tags: Object.fromEntries(Object.entries(refs.tags).filter(([, id]) => history.commits[id])),
                worktrees,
                stashes,
                submodules,
                remotes: refs.remoteNames,
                more: picked.more,
                total: refs.branches.size,
                fetchedAt,
            },
        };
    }

    private async readWorktrees(folders: readonly Folder[]): Promise<Worktree[]> {
        const { stale, allStale } = this;
        // What changes from here on has to wait for the next look
        this.stale = [];
        this.allStale = false;
        const read = await Promise.all(
            folders.map(async folder => {
                const known = allStale ? undefined : this.folders.get(folder.path);
                // Compared as paths, because Windows doesn't care about case
                const isStale = stale.some(changed => !path.relative(changed, folder.path));
                if (known && !isStale && known.head === folder.head && known.branch === folder.branch) { return known; }
                // A folder may be on its way out, or on a drive that isn't there
                return readFolder(this.git, folder, folder.path === this.git.root).catch(() => undefined);
            }),
        );
        const found = read.filter(folder => folder !== undefined);
        this.folders = new Map(found.map(folder => [folder.path, folder]));
        return found;
    }

    /** When the remotes were last asked. Git writes this file every time it fetches. */
    private async fetchedAt(): Promise<number | undefined> {
        this.gitDir ??= this.git.read(['rev-parse', '--path-format=absolute', '--git-common-dir']).then(s => s.trimEnd());
        const file = path.join(await this.gitDir, 'FETCH_HEAD');
        return fs.stat(file).then(
            s => s.mtimeMs,
            () => undefined,
        );
    }
}

/** What the repository around a submodule uses of it. */
async function readOuter(git: Git): Promise<Outer | undefined> {
    const root = await git.value(['rev-parse', '--show-superproject-working-tree']);
    if (!root) { return undefined; }
    const outer = git.at(path.normalize(root)),
        name = path.relative(root, git.root).split(path.sep).join('/');
    const pinOf = async (ref: string) => /^160000 commit (\w+)/.exec(await outer.value(['ls-tree', ref, '--', name]))?.[1];
    const [branch, pinned, index, folders] = await Promise.all([
        currentBranch(outer),
        pinOf('HEAD'),
        outer.value(['ls-files', '--stage', '--', name]),
        readFolders(outer),
    ]);
    const others: Record<string, string[]> = {};
    for (const other of folders.flatMap(f => (f.branch && f.branch !== branch ? f.branch : []))) {
        const pin = await pinOf(HEADS + other);
        if (pin) { (others[pin] ??= []).push(other); }
    }
    return { root: outer.root, path: name, branch, pinned, staged: /^160000 (\w+)/.exec(index)?.[1], others };
}
