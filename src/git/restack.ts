import type { Git } from './git';
import { clashing, type Objects } from './objects';
import { HEADS, missingFrom, type Refs } from './refs';
import { worktreeOf, type Repo } from '../shared/model';

export interface BranchMove {
    readonly name: string;
    /** Missing for a branch that is new. */
    readonly from?: string;
    readonly to: string;
}

interface Place {
    readonly git: Git;
    readonly objects: Objects;
    readonly repo: Repo;
    readonly refs: Refs;
}

/**
 * Works out where branches go that start from replaced commits: onto the new ones, with what they have on top. Commits
 * that the main branch has too are everybody's, so whoever starts from those stays. `stuck` are branches that would clash,
 * or that a merge keeps from moving.
 */
export async function restack(
    { git, objects, repo, refs }: Place,
    replaced: ReadonlyMap<string, string>,
    old: string,
    changed: readonly string[],
): Promise<{ moves: BranchMove[]; stuck: string[] }> {
    const moves: BranchMove[] = [],
        stuck: string[] = [];
    const lines = await stackedOn(git, refs, [...replaced.keys()], old, changed);
    // The shortest first: a branch on top of another one finds the other's new commits
    const became = new Map(replaced);
    for (const { name, tip, commits } of lines.sort((a, b) => a.commits.length - b.commits.length)) {
        const start = commits.findLastIndex(([id]) => became.has(id)),
            rest = commits.slice(start + 1);
        const fixed = worktreeOf(repo, name)?.stopped || rest.some(ids => ids.length > 2);
        const moved = fixed
            ? undefined
            : await clashing(() =>
                  objects.replay(
                      became.get(commits[start][0])!,
                      rest.map(([id]) => ({ commits: [id] })),
                  ),
              );
        if (moved?.result) {
            moved.result.became.forEach((copy, id) => became.set(id, copy));
            moves.push({ name, from: tip, to: moved.result.tip });
        } else {
            stuck.push(name);
        }
    }
    return { moves, stuck };
}

/** A branch that starts from commits that were replaced. */
interface Stacked {
    readonly name: string;
    readonly tip: string;
    /** From the first replaced one on, oldest first, each with its parents. */
    readonly commits: readonly (readonly string[])[];
}

/** Finds the branches that start from commits that are going to be replaced, or were. */
export async function stackedOn(
    git: Git,
    { mainline = '', branches }: Refs,
    replaced: readonly string[],
    old: string,
    changed: readonly string[],
): Promise<Stacked[]> {
    const main = changed.includes(mainline) ? undefined : branches.get(mainline);
    let own = replaced;
    for (const tip of [main?.local, main?.remote]) { own = tip ? await missingFrom(git, tip, own) : own; }
    const [first] = own;
    if (!first) { return []; }
    const names = await git.read(['for-each-ref', `--contains=${first}`, '--format=%(refname:lstrip=2) %(objectname)', HEADS]);
    const others = names
        .split('\n')
        .filter(Boolean)
        .map(l => l.split(' '))
        // A branch at the very end of the old commits is somebody's way back to them
        .filter(([name, tip]) => tip !== old && name !== mainline && !changed.includes(name));
    return Promise.all(
        others.map(async ([name, tip]) => {
            const listing = await git.read(['rev-list', '--reverse', '--topo-order', '--parents', tip, '--not', `${first}^@`]);
            return {
                name,
                tip,
                commits: listing
                    .trim()
                    .split('\n')
                    .map(l => l.split(' ')),
            };
        }),
    );
}
