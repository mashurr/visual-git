import {
    history,
    line,
    reachable,
    shortId,
    worktreeOf,
    type Branch,
    type Change,
    type Commit,
    type Repo,
    type Stash,
    type Worktree,
} from './model';
import type { Step } from './rewrite';

/** Why a step can't be done, in words for the person who tried it. */
export class Refusal extends Error {}

/** A commit that would come into being, and the branch it would be on. */
export interface Fresh {
    readonly id: string;
    readonly branch: string;
}

/** Draws what a repository would look like after a step, without touching git. */
export class Sketch {
    readonly fresh: Fresh[] = [];
    private readonly commits: Record<string, Commit>;
    private readonly branches: Record<string, Branch>;
    private readonly tags: Record<string, string>;
    private head: Repo['head'];
    private worktrees: readonly Worktree[];
    private stashes: readonly Stash[];
    private outer: Repo['outer'];

    constructor(readonly repo: Repo) {
        this.commits = { ...repo.commits };
        this.branches = { ...repo.branches };
        this.tags = { ...repo.tags };
        ({ head: this.head, worktrees: this.worktrees, stashes: this.stashes, outer: this.outer } = repo);
    }

    /** Adds a commit on top of a branch, and moves the branch there. */
    commit(branch: string, parents: readonly string[], subject: string, from: readonly string[] = []): string {
        const id = `new-${this.fresh.length + 1}`;
        const first = this.commits[from[0]];
        this.commits[id] = {
            id,
            parents,
            subject,
            from,
            author: first?.author ?? 'You',
            mine: first?.mine ?? true,
            time: Date.now(),
            run: from.length === 1 ? first?.run : undefined,
        };
        this.fresh.push({ id, branch });
        this.move(branch, id);
        return id;
    }

    /** Makes copies of commits on top of another one. Returns what became of each. */
    replay(branch: string, onto: string, steps: readonly Step[]): Map<string, string> {
        const became = new Map<string, string>();
        this.move(branch, onto);
        let tip = onto;
        for (const { commits, keeps, message } of steps) {
            tip = this.commit(branch, [tip], message?.split('\n')[0] ?? this.commits[keeps ?? commits[0]].subject, commits);
            commits.forEach(id => became.set(id, tip));
        }
        return became;
    }

    /**
     * Branches that start from replaced commits go along with the new ones. Returns their names. Commits that the main
     * branch has too are everybody's, so whoever starts from those stays.
     */
    bringAlong(replaced: ReadonlyMap<string, string>, old: string, changed: readonly string[]): string[] {
        const { mainline = '' } = this.repo,
            except = [...changed, mainline];
        const main = changed.includes(mainline) ? undefined : this.repo.branches[mainline];
        const here = history(this.repo, main?.local),
            there = history(this.repo, main?.remote);
        const became = new Map([...replaced].filter(([id]) => !here.has(id) && !there.has(id)));
        const along: string[] = [];
        const others = Object.values(this.repo.branches)
            // A branch at the very end of the old commits is somebody's way back to them
            .filter(b => b.local && b.local !== old && !except.includes(b.name) && !worktreeOf(this.repo, b.name)?.stopped)
            .map(b => ({ name: b.name, own: line(this.repo.commits, b.local) }))
            .sort((a, b) => a.own.length - b.own.length);
        for (const { name, own } of others) {
            const start = own.findLastIndex(id => became.has(id)),
                rest = own.slice(start + 1);
            if (start < 0 || rest.some(id => this.repo.commits[id].parents.length > 1)) { continue; }
            this.replay(
                name,
                became.get(own[start])!,
                rest.map(id => ({ commits: [id] })),
            ).forEach((copy, id) => became.set(id, copy));
            along.push(name);
        }
        return along;
    }

    /** Moves a branch, and makes it if there is none. Its folder follows. */
    move(name: string, id: string): void {
        this.branches[name] = { ...(this.branches[name] ?? { name, author: 'You', time: Date.now(), own: true }), local: id };
        if (name === this.head.branch) { this.head = { branch: name, id }; }
        this.worktrees = this.worktrees.map(w => (w.branch === name ? { ...w, head: id } : w));
    }

    deleteBranch(name: string): void {
        const { local: _, ...rest } = this.branches[name];
        if (rest.remote) {
            this.branches[name] = rest;
        } else {
            delete this.branches[name];
        }
    }

    setRemote(name: string, remoteRef: string, remote: string): void {
        this.branches[name] = { ...this.branches[name], remoteRef, remote };
    }

    /** Checks out a branch, or a commit without one, in the folder the graph shows. */
    checkOut(to: { branch: string } | { commit: string }): void {
        this.head = 'branch' in to ? { branch: to.branch, id: this.branches[to.branch].local! } : { id: to.commit };
        this.worktrees = this.worktrees.map(w => (w.current ? { ...w, branch: this.head.branch, head: this.head.id } : w));
    }

    checkOutIn(folder: string, branch: string): void {
        this.worktrees = this.worktrees.map(w => (w.path === folder ? { ...w, branch, head: this.branches[branch].local! } : w));
    }

    addFolder(path: string, name: string, branch: string): void {
        this.worktrees = [
            ...this.worktrees,
            { path, name, branch, head: this.branches[branch].local!, current: false, primary: false, changed: [] },
        ];
    }

    removeFolder(path: string): void {
        this.worktrees = this.worktrees.filter(w => w.path !== path);
    }

    setTag(name: string, commit: string | undefined): void {
        if (commit) {
            this.tags[name] = commit;
        } else {
            delete this.tags[name];
        }
    }

    setPin(commit: string): void {
        this.outer = this.outer && { ...this.outer, staged: commit };
    }

    /** The folder with this path, or the one the graph shows. */
    folder(path?: string): Worktree {
        const found = this.worktrees.find(w => (path ? w.path === path : w.current));
        if (!found) { throw new Refusal('That folder isn’t there any more'); }
        return found;
    }

    /** Takes uncommitted changes out of a folder. */
    takeChanges(folder: Worktree, files: (change: Change) => boolean = () => true): readonly Change[] {
        const taken = folder.changed.filter(c => !c.submodule && files(c));
        this.worktrees = this.worktrees.map(w =>
            w.path === folder.path ? { ...w, changed: w.changed.filter(c => !taken.includes(c)), unlisted: undefined } : w,
        );
        return taken;
    }

    putChanges(folder: Worktree, files: readonly Change[]): void {
        this.worktrees = this.worktrees.map(w => (w.path === folder.path ? { ...w, changed: [...w.changed, ...files] } : w));
    }

    addStash(folder: Worktree, files: readonly Change[], message = ''): void {
        this.stashes = [
            { id: 'new-stash', base: folder.head, branch: folder.branch, message, time: Date.now(), files: files.map(f => f.path) },
            ...this.stashes,
        ];
    }

    removeStash(id: string): void {
        this.stashes = this.stashes.filter(s => s.id !== id);
    }

    /** The repository as drawn so far. Branches that weren't shown and changed get a lane below the others. */
    done(): Repo {
        const shown = new Set(this.repo.lanes.map(l => l.name));
        const changed = Object.values(this.branches).filter(
            b => !shown.has(b.name) && (b.local !== this.repo.branches[b.name]?.local || b.name === this.head.branch),
        );
        const lanes = this.repo.lanes.filter(l => !l.name || this.branches[l.name]);
        return {
            ...this.repo,
            head: this.head,
            commits: this.commits,
            branches: this.branches,
            tags: this.tags,
            worktrees: this.worktrees,
            stashes: this.stashes,
            outer: this.outer,
            lanes: [...lanes, ...changed.map(({ name }) => ({ name, ahead: 0, behind: 0 }))],
        };
    }
}

/** The loaded commits that are on this machine: on a branch, or checked out in a folder. */
export function onThisMachine(repo: Repo): Set<string> {
    return reachable(repo.commits, [repo.head.id, ...Object.values(repo.branches).map(b => b.local), ...repo.worktrees.map(w => w.head)]);
}

/** The commits that rebuilding a branch on top of another commit would copy, oldest first. Merges are left out. */
export function replayed(repo: Repo, tip: string, onto: string): string[] {
    const there = history(repo, onto),
        order: string[] = [],
        seen = new Set<string>();
    const visit = (id: string) => {
        if (seen.has(id) || there.has(id) || !repo.commits[id]) { return; }
        seen.add(id);
        repo.commits[id].parents.forEach(visit);
        order.push(id);
    };
    visit(tip);
    return order.filter(id => repo.commits[id].parents.length < 2);
}

/** `1a2b3c`, or `1a2b3c^..4d5e6f` for several. */
export function range(ids: readonly string[]): string {
    return ids.length > 1 ? `${shortId(ids[0])}^..${shortId(ids[ids.length - 1])}` : shortId(ids[0]);
}
