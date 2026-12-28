import type { Git } from './git';
import type { Branch } from '../shared/model';

/** Where branches are among git's refs. */
export const HEADS = 'refs/heads/';
const REMOTES = 'refs/remotes/',
    TAGS = 'refs/tags/';
const FORMAT = ['refname', 'objectname', '*objectname', 'committerdate:unix', 'authorname', 'authoremail:trim', 'upstream', 'symref']
    .map(f => `%(${f})`)
    .join('%00');

export interface Refs {
    /** By name; a branch on this machine and its copy on the remote are one entry. */
    readonly branches: ReadonlyMap<string, Branch>;
    /** Every branch on this machine, by name. */
    readonly heads: Readonly<Record<string, string>>;
    /** Every branch on a remote, by a name such as `origin/main`. */
    readonly remotes: Readonly<Record<string, string>>;
    /** The commits that tags point at. */
    readonly tags: Readonly<Record<string, string>>;
    readonly remoteNames: readonly string[];
    readonly mainline?: string;
}

interface Row {
    readonly ref: string;
    readonly id: string;
    readonly time: number;
    readonly author: string;
    readonly email: string;
    readonly upstream: string;
}

/** Reads every branch and tag, in a few quick commands however many there are. `email` tells which are yours. */
export async function readRefs(git: Git, email: string): Promise<Refs> {
    const [listing, remoteList, pushDefault] = await Promise.all([
        git.read(['for-each-ref', `--format=${FORMAT}`, HEADS, REMOTES, TAGS]),
        git.read(['remote']),
        git.value(['config', 'remote.pushDefault']),
    ]);
    // Where someone pushes to comes first, then the one that a clone has
    const rank = (name: string) => (name === pushDefault ? 2 : name === 'origin' ? 1 : 0);
    const remoteNames = remoteList
        .split('\n')
        .filter(Boolean)
        .sort((a, b) => rank(b) - rank(a));
    const rows: Row[] = [];
    // Without a prototype, because a branch may be called `constructor`
    const [heads, remotes, tags] = [1, 2, 3].map(() => Object.create(null) as Record<string, string>);
    const mainOf: Record<string, string> = {};
    for (const entry of listing.split('\n').filter(Boolean)) {
        const [ref, id, peeled, time, author, mail, upstream, symref] = entry.split('\0');
        if (ref.startsWith(TAGS)) {
            tags[ref.slice(TAGS.length)] = peeled || id;
        } else if (symref) {
            // For example origin/HEAD, which says what the remote considers its main branch
            mainOf[ref.slice(REMOTES.length).replace(/\/HEAD$/, '')] = symref.slice(REMOTES.length);
        } else {
            (ref.startsWith(HEADS) ? heads : remotes)[ref.slice((ref.startsWith(HEADS) ? HEADS : REMOTES).length)] = id;
            rows.push({ ref, id, time: Number(time) * 1000, author, email: mail, upstream });
        }
    }

    const nameOn = (remoteRef: string) => {
        // The longest remote that fits, because a remote's own name may contain a slash
        const remote = remoteNames.filter(r => remoteRef.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
        return remote && remoteRef.slice(remote.length + 1);
    };
    const copyOf = (name: string) => remoteNames.map(r => `${r}/${name}`).find(ref => remotes[ref]);
    const chosen = remoteNames.map(r => mainOf[r]).find(Boolean);
    const mainline =
        (chosen && nameOn(chosen)) ??
        ['main', 'master', 'trunk', 'develop'].find(name => heads[name] || copyOf(name)) ??
        Object.keys(heads)[0];
    const merged = await readMerged(git, mainline ? [heads[mainline], remotes[copyOf(mainline) ?? '']] : []);

    const branches = new Map<string, Branch>(),
        claimed = new Map<string, string>();
    for (const { ref, id, time, author, upstream } of rows.filter(r => r.ref.startsWith(HEADS))) {
        const name = ref.slice(HEADS.length);
        const tracked = upstream.startsWith(REMOTES) ? upstream.slice(REMOTES.length) : undefined;
        const trackedName = tracked && nameOn(tracked);
        // A branch made from origin/main tracks that at first. That is where it came from, not its own copy
        const ownCopy = tracked && (trackedName === name || (trackedName !== mainline && !heads[trackedName ?? '']));
        const remoteRef = ownCopy && remotes[tracked] ? tracked : copyOf(name);
        if (remoteRef) { claimed.set(remoteRef, name); }
        branches.set(name, {
            name,
            local: id,
            remoteRef,
            remote: remoteRef && remotes[remoteRef],
            time,
            author,
            own: true,
            gone: (ownCopy && !remotes[tracked]) || undefined,
            merged: (name !== mainline && merged.has(ref)) || undefined,
        });
    }
    for (const { ref, id, time, author, email: mail } of rows.filter(r => r.ref.startsWith(REMOTES))) {
        const remoteRef = ref.slice(REMOTES.length),
            name = claimed.get(remoteRef) ?? nameOn(remoteRef);
        const known = name && branches.get(name);
        if (known && claimed.has(remoteRef)) {
            if (time > known.time) { branches.set(name, { ...known, time, author }); }
        } else if (name && !known) {
            branches.set(name, {
                name,
                remoteRef,
                remote: id,
                time,
                author,
                own: !!email && mail === email,
                merged: (name !== mainline && merged.has(ref)) || undefined,
            });
        }
    }
    return { branches, heads, remotes, tags, remoteNames, mainline };
}

/** The full names of the branches that one of these commits contains. */
async function readMerged(git: Git, into: readonly (string | undefined)[]): Promise<Set<string>> {
    const lists = await Promise.all(
        [...new Set(into.filter(Boolean))].map(id => git.read(['for-each-ref', `--merged=${id}`, '--format=%(refname)', HEADS, REMOTES])),
    );
    return new Set(lists.flatMap(list => list.split('\n')));
}

/** Whether a commit is part of what a tip contains. */
export function isIn(git: Git, commit: string, tip: string): Promise<boolean> {
    return git.read(['merge-base', '--is-ancestor', commit, tip]).then(
        () => true,
        () => false,
    );
}

/** The commits that a tip doesn't contain. */
export async function missingFrom(git: Git, tip: string, commits: readonly string[]): Promise<string[]> {
    const there = await Promise.all(commits.map(id => isIn(git, id, tip)));
    return commits.filter((_, i) => !there[i]);
}

/** The branch that is checked out in a folder. */
export async function currentBranch(git: Git): Promise<string | undefined> {
    return (await git.value(['symbolic-ref', '--quiet', 'HEAD'])).replace(HEADS, '') || undefined;
}
