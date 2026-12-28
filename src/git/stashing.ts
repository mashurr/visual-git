import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { captureFiles, restoreFiles, untrackedFiles, withFiles } from './files';
import { splitNames, type Git } from './git';
import { clashing, type Objects } from './objects';
import { currentBranch } from './refs';
import { listStashes, type StashEntry } from './stashes';
import type { Worktree } from '../shared/model';

/** Sets all changes aside. All folders share one list, so this finds out which new stash is the one. */
export async function pushStash(git: Git, name?: string): Promise<StashEntry> {
    const before = new Set((await listStashes(git)).map(s => s.id));
    await git.write(['stash', 'push', '--include-untracked', ...(name ? ['-m', name] : [])]);
    const [branch, head] = await Promise.all([branchName(git), git.read(['rev-parse', 'HEAD'])]);
    const from = `${branch}: `;
    const added = (await listStashes(git)).filter(s => !before.has(s.id) && s.title.replace(/^(WIP on|On) /, '').startsWith(from));
    for (const stash of added) {
        if ((await git.value(['rev-parse', `${stash.id}^1`])) === head.trim()) { return stash; }
    }
    throw new Error('There are no changes to set aside any more');
}

/**
 * Sets some files aside, in a stash like git makes them. Git's own command can't take a file whose deletion is staged, and
 * adds everything else that is staged, which would come back twice.
 */
export async function pushFiles(git: Git, files: readonly string[], name?: string): Promise<StashEntry> {
    const [branch, head, about, user, email, now] = await Promise.all([
        branchName(git),
        git.read(['rev-parse', 'HEAD']),
        git.read(['log', '-1', '--format=%h %s']),
        git.value(['config', 'user.name']),
        git.value(['config', 'user.email']),
        captureFiles(git, files),
    ]);
    const base = head.trim(),
        where = `${branch}: ${about.trim()}`;
    const [work, index] = await Promise.all([now.work, now.index].map(tree => listFiles(git, tree)));
    const untracked = files.filter(file => work.has(file) && !index.has(file));

    const commit = async (tree: string, message: string, parents: readonly string[]) => {
        const env = Object.fromEntries(
            ['AUTHOR', 'COMMITTER'].flatMap(role => [
                [`GIT_${role}_NAME`, user || 'git stash'],
                [`GIT_${role}_EMAIL`, email || 'git@stash'],
            ]),
        );
        const args = ['commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-m', message];
        return (await git.write(args, { env, quiet: true })).stdout.trim();
    };
    const parents = [base, await commit(await withFiles(git, base, now.index, files), `index on ${where}`, [base])];
    if (untracked.length) {
        parents.push(await commit(await withFiles(git, undefined, now.work, untracked), `untracked files on ${where}`, []));
    }
    const known = await withFiles(git, await withFiles(git, base, now.work, files), now.index, untracked),
        title = name ? `On ${branch}: ${name}` : `WIP on ${where}`;
    const stash = { id: await commit(known, title, parents), title };
    await storeStash(git, stash);
    await restoreFiles(git, { ...now, work: base, index: base }, now);
    return stash;
}

/** How git calls the branch in the name of a stash. */
async function branchName(git: Git): Promise<string> {
    return (await currentBranch(git)) ?? '(no branch)';
}

async function listFiles(git: Git, tree: string): Promise<ReadonlySet<string>> {
    return new Set(splitNames(await git.read(['ls-tree', '-r', '-z', '--name-only', '--full-tree', tree])));
}

/**
 * Brings the files of a stash back; with `staged`, those that were staged are again. Goes by its commit, because its number
 * changes when others come and go.
 */
export async function applyStash(git: Git, id: string, { staged = false } = {}): Promise<void> {
    await git.write(['stash', 'apply', ...(staged ? ['--index'] : []), id]);
}

/** Puts a stash on top of the list. */
export async function storeStash(git: Git, { id, title }: StashEntry): Promise<void> {
    await git.write(['stash', 'store', '-m', title, id]);
}

/** Takes a stash off the list. Git only does that by number, so if another one was hit, it goes back and this tries again. */
export async function dropStash(git: Git, id: string): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
        const stashes = await listStashes(git),
            at = stashes.findIndex(s => s.id === id);
        if (at < 0) { throw new Error('That stash isn’t there any more'); }
        const { stdout } = await git.write(['stash', 'drop', `stash@{${at}}`]);
        const dropped = /\(([0-9a-f]{40,})\)/.exec(stdout)?.[1];
        if (!dropped || dropped === id) { return; }
        await storeStash(git, stashes.find(s => s.id === dropped) ?? { id: dropped, title: await git.subject(dropped) });
    }
    throw new Error('The stash keeps changing. Try again in a moment');
}

/** Changes that nobody has committed, on their way to another commit. */
export interface Loose {
    /** The trees they started from, and what they made of it. */
    readonly base: string;
    readonly work: string;
    /** Files that git doesn't know. */
    readonly added: readonly string[];
}

export async function readStash(git: Git, objects: Objects, stash: string): Promise<Loose> {
    const [base, work, added] = await Promise.all([objects.tree(`${stash}^1`), objects.tree(stash), untrackedFiles(git, stash)]);
    return { base, work, added };
}

/**
 * Works out which files change if loose changes come out on a commit. Renamed files get theirs under the new name. If git
 * would leave conflicts, or stop halfway through the files, this says `why`.
 */
export async function fit(
    git: Git,
    objects: Objects,
    { base, work, added }: Loose,
    commit: string,
    folder?: Worktree,
): Promise<{ readonly why?: string; readonly files: readonly string[] }> {
    const ours = await objects.tree(commit),
        merged = await clashing(() => objects.mergeChange(base, ours, work));
    const where = !folder || folder.current ? 'here' : `in ${folder.name}`;
    if (merged.clashes) { return { why: `${path.basename(merged.clashes[0])} is different ${where}`, files: [] }; }
    // Git won't write files it didn't know over ones that are there
    const there = added.length ? await listFiles(git, commit) : undefined;
    const taken = added.find(name => there?.has(name) || (folder && existsSync(path.join(folder.path, name))));
    return {
        why: taken && `There is a ${path.basename(taken)} ${where} already`,
        files: [...(await objects.changedFiles(ours, merged.result)), ...added],
    };
}
