// What the graph knows about a repository. Plain data: it travels between the extension and the view as JSON.

export interface Commit {
    /** For a folded stretch, the newest commit in it. */
    readonly id: string;
    readonly parents: readonly string[];
    readonly subject: string;
    readonly author: string;
    readonly mine: boolean;
    /** When it was committed, in milliseconds. */
    readonly time: number;
    /** This entry stands for a stretch of this many commits. */
    readonly run?: number;
    /** Some remote has it. */
    readonly pushed?: boolean;
    /** It is part of the main branch: the one on this machine, the one on the remote, or both. */
    readonly landed?: 'here' | 'there' | 'both';
    /** Submodules it moves, by path: from which commit to which. */
    readonly moves?: Readonly<Record<string, { readonly from?: string; readonly to?: string }>>;
    /** Only in a prediction: the commits this one replaces or copies, oldest first. */
    readonly from?: readonly string[];
}

/** A folder this repository is checked out in. */
export interface Worktree {
    readonly path: string;
    /** The folder's name. */
    readonly name: string;
    /** The branch checked out there, unless it is detached. */
    readonly branch?: string;
    /** Empty before the first commit. */
    readonly head: string;
    /** The folder the graph was opened from. */
    readonly current: boolean;
    /** The folder the repository was cloned into; git doesn't let you remove it. */
    readonly primary: boolean;
    readonly locked?: boolean;
    /** Files with uncommitted changes. */
    readonly changed: readonly Change[];
    /** How many more there are, when there are too many to list. */
    readonly unlisted?: number;
    /** When one of those files was last saved, in milliseconds. */
    readonly editedAt?: number;
    /** A merge, rebase, cherry-pick or revert that waits for someone to finish it. */
    readonly stopped?: Stopped;
}

/** Git's letters, plus `?` for a file git doesn't know yet and `U` for one both sides changed. */
export type ChangeKind = 'M' | 'A' | 'D' | 'R' | 'T' | '?' | 'U';

export interface Change {
    /** Relative to the folder, with forward slashes. */
    readonly path: string;
    readonly kind: ChangeKind;
    /** Its name before it was renamed. */
    readonly was?: string;
    readonly submodule?: boolean;
}

export type StoppedKind = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

export interface Stopped {
    readonly kind: StoppedKind;
    /** Files both sides changed that nobody has settled yet, relative to the folder. */
    readonly clashes: readonly string[];
    /** The commit that is being brought in. */
    readonly theirs?: string;
    /** For a rebase: the branch, where it goes, and how far it got. */
    readonly branch?: string;
    readonly onto?: string;
    readonly step?: number;
    readonly steps?: number;
}

/** A branch, on this machine, on its remote or both, under one name. */
export interface Branch {
    readonly name: string;
    /** Where it is on this machine. */
    readonly local?: string;
    /** Where it was on its remote at the last fetch. */
    readonly remote?: string;
    /** For example `origin/feature/login`. */
    readonly remoteRef?: string;
    /** It had a branch on the remote, which is gone. */
    readonly gone?: boolean;
    /** Everything on it is in the main branch. */
    readonly merged?: boolean;
    /** When its last commit was made, and by whom. */
    readonly time: number;
    readonly author: string;
    /** Its last commit is yours, or it exists on this machine. */
    readonly own: boolean;
}

/** A row of the graph: a branch with its commits loaded. */
export interface Lane {
    /** The branch's name; empty for commits without a branch. */
    readonly name: string;
    /** Commits only on this machine, and commits only on the remote. */
    readonly ahead: number;
    readonly behind: number;
    /** The remote's extra commits are ones this branch had before its history was changed. */
    readonly rewritten?: boolean;
    /** When it was made, if another branch in the graph ends on the same commit. */
    readonly madeAt?: number;
}

export interface Stash {
    /** Its commit. */
    readonly id: string;
    /** The commit it was taken from. */
    readonly base: string;
    readonly branch?: string;
    /** What someone called it, or git's own `WIP on …`. */
    readonly message: string;
    readonly time: number;
    /** The file that changed most first. */
    readonly files: readonly string[];
}

export interface Submodule {
    readonly path: string;
    /** Its files are on this machine. */
    readonly ready: boolean;
    /** The commit the branch expects. */
    readonly pinned?: string;
    /** The commit that is checked out in it. */
    readonly checkedOut?: string;
    /** The new commit is staged for the next commit. */
    readonly staged?: boolean;
    /** Files changed inside it. */
    readonly changed: number;
    /** Its checked-out commit is on none of its remotes. */
    readonly unpushed?: boolean;
}

/** For a submodule's own graph: what the repository around it uses. */
export interface Outer {
    readonly root: string;
    /** The submodule's path in it. */
    readonly path: string;
    /** The branch checked out around it. */
    readonly branch?: string;
    /** The commit recorded there, and the one staged for the next commit. */
    readonly pinned?: string;
    readonly staged?: string;
    /** Commits that other branches there record. */
    readonly others: Readonly<Record<string, readonly string[]>>;
}

export interface Repo {
    /** The folder the graph shows. */
    readonly root: string;
    /** That folder's name. */
    readonly name: string;
    readonly kind: 'folder' | 'worktree' | 'submodule';
    readonly outer?: Outer;
    /** The branch everything goes back into, usually `main`. */
    readonly mainline?: string;
    /** Without a branch, git calls it detached. The id is empty before the first commit. */
    readonly head: { readonly branch?: string; readonly id: string };
    readonly commits: Readonly<Record<string, Commit>>;
    /** The branches whose commits are loaded, and those that are open in a folder. */
    readonly branches: Readonly<Record<string, Branch>>;
    /** Rows, top to bottom. */
    readonly lanes: readonly Lane[];
    /** Tags on loaded commits. */
    readonly tags: Readonly<Record<string, string>>;
    readonly worktrees: readonly Worktree[];
    readonly stashes: readonly Stash[];
    readonly submodules: readonly Submodule[];
    readonly remotes: readonly string[];
    /** Commits of the main branch before the oldest one shown. */
    readonly older: number;
    /** Branches being worked on that found no room. */
    readonly more: number;
    /** How many branches there are in all. */
    readonly total: number;
    /** When the remotes were last asked, in milliseconds. */
    readonly fetchedAt?: number;
}

export type Commits = Repo['commits'];

/** The last part of a branch's name, or two parts when the last is only a number: `release/1.7`, not `1.7`. */
export function shortName(branch: string | undefined): string {
    if (!branch) { return 'no branch'; }
    const parts = branch.split('/');
    return parts.slice(/^v?\d[\d.]*$/.test(parts[parts.length - 1]) ? -2 : -1).join('/');
}

/** `origin’s main` for a remote branch, else its short name. */
export function spokenName(repo: Pick<Repo, 'remotes'>, ref: string): string {
    const remote = repo.remotes.find(r => ref.startsWith(`${r}/`));
    return remote ? `${remote}’s ${shortName(ref.slice(remote.length + 1))}` : shortName(ref);
}

export function shortId(id: string): string {
    return id.slice(0, 7);
}

/** `1 commit`, `2 commits`. */
export function count(n: number, one: string, many = `${one}s`): string {
    return `${n.toLocaleString('en')} ${n === 1 ? one : many}`;
}

/** The loaded commits reachable from some others, themselves included. */
export function reachable(commits: Commits, from: Iterable<string | undefined>): Set<string> {
    const seen = new Set<string>();
    const stack = [...from];
    while (stack.length) {
        const id = stack.pop();
        if (id && commits[id] && !seen.has(id)) {
            seen.add(id);
            stack.push(...commits[id].parents);
        }
    }
    return seen;
}

/** Everything a commit contains, including what the main branch got through merges that aren't loaded. */
export function history(repo: Repo, tip: string | undefined): Set<string> {
    const seen = reachable(repo.commits, [tip]);
    const main = repo.mainline ? repo.branches[repo.mainline] : undefined;
    const here = !!main?.local && seen.has(main.local),
        there = !!main?.remote && seen.has(main.remote);
    for (const { id, landed } of here || there ? Object.values(repo.commits) : []) {
        if (landed === 'both' || (landed === 'here' && here) || (landed === 'there' && there)) { seen.add(id); }
    }
    return seen;
}

/** Whether `tip` contains `commit`, as far as the loaded commits tell. */
export function contains(repo: Repo, tip: string, commit: string): boolean {
    return tip === commit || history(repo, tip).has(commit);
}

/** The commits `tip` has and `other` doesn't, oldest first, along the branch's own line. */
export function onlyIn(repo: Repo, tip: string | undefined, other: string | undefined): string[] {
    const theirs = history(repo, other);
    return line(repo.commits, tip).filter(id => !theirs.has(id));
}

/** From the oldest loaded commit to `tip`, following first parents. */
export function line(commits: Commits, tip: string | undefined): string[] {
    const ids: string[] = [];
    for (let id = tip; id && commits[id]; id = commits[id].parents[0]) { ids.push(id); }
    return ids.reverse();
}

/** How many commits these entries stand for. */
export function weigh(commits: Commits, ids: readonly string[]): number {
    return ids.reduce((n, id) => n + (commits[id]?.run ?? 1), 0);
}

/** The folder a branch is open in. */
export function worktreeOf(repo: Pick<Repo, 'worktrees'>, branch: string | undefined): Worktree | undefined {
    return branch ? repo.worktrees.find(w => w.branch === branch) : undefined;
}

/** The folder the graph shows. */
export function here(repo: Pick<Repo, 'worktrees'>): Worktree | undefined {
    return repo.worktrees.find(w => w.current);
}

/** How many files are changed in a folder. */
export function changes(folder: Worktree | undefined): number {
    return folder ? folder.changed.length + (folder.unlisted ?? 0) : 0;
}

/** Which of these files are changed in a folder, under the name they have now or the one before. */
export function alsoChanged(folder: Worktree | undefined, files: readonly string[]): string[] {
    const names = new Set(folder?.changed.flatMap(c => [c.path, c.was]));
    return files.filter(file => names.has(file));
}

/** Where a name points: a branch on this machine, or `origin/name`. */
export function tipOf(repo: Repo, ref: string): string | undefined {
    return repo.branches[ref]?.local ?? Object.values(repo.branches).find(b => b.remoteRef === ref)?.remote;
}

/** The branch a name belongs to: `main` for both `main` and `origin/main`. */
export function branchOf(repo: Repo, ref: string): Branch | undefined {
    return repo.branches[ref] ?? Object.values(repo.branches).find(b => b.remoteRef === ref);
}

/** The branches on this machine whose own line has this commit; the given one first, then the one you're on. */
export function ownerOf(repo: Repo, commit: string, preferred?: string): string | undefined {
    const rank = (b: Branch) => Number(b.name === preferred) * 2 + Number(b.name === repo.head.branch);
    return Object.values(repo.branches)
        .filter(b => b.local && line(repo.commits, b.local).includes(commit))
        .sort((a, b) => rank(b) - rank(a))[0]?.name;
}
