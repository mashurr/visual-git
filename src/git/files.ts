import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitError, parseEntry, splitNames, type Git } from './git';

/** What some files of a folder looked like: on disk, and staged. Both are kept as trees in git's database. */
export interface FilesState {
    readonly paths: readonly string[];
    /** Submodules whose staged commit counts. What is checked out in them stays as it is. */
    readonly pins: readonly string[];
    /** Files that a sparse checkout left out. */
    readonly skipped: readonly string[];
    readonly work: string;
    readonly index: string;
}

/** Remembers uncommitted files, so that they can be put back exactly as they were. */
export async function captureFiles(
    git: Git,
    paths: readonly string[],
    pins: readonly string[] = [],
    settings: Record<string, string> = {},
): Promise<FilesState> {
    const skipped = await skippedFiles(git, paths);
    return withIndexCopy(git, async copy => {
        const env = { ...settings, ...copy };
        const index = await writeTree(git, env);
        await stage(git, env, paths);
        return { paths, pins, skipped, index, work: await writeTree(git, env) };
    });
}

/** Refuses if someone has changed, staged or committed these files since they were remembered. */
export async function checkFiles(git: Git, state: FilesState): Promise<void> {
    await withIndexCopy(git, async env => {
        await expect(git, await writeTree(git, env), state.index, [...state.paths, ...state.pins]);
        await stage(git, env, state.paths);
        await expect(git, await writeTree(git, env), state.work, state.paths);
    });
}

/**
 * Makes files what they were, on disk and staged. What is there now is overwritten, unless something else is `expected`.
 * Calls `begins` right before the first file changes.
 */
export async function restoreFiles(git: Git, state: FilesState, expected?: FilesState, begins?: () => void): Promise<void> {
    await withIndexCopy(git, async env => {
        await stage(git, env, state.paths);
        const now = await writeTree(git, env);
        if (expected) { await expect(git, now, expected.work, state.paths); }
        await replaceEntries(git, env, state.work, state.paths);
        const target = await writeTree(git, env);
        // Back to what is on disk now, so that git compares it with the files and then writes the target
        await git.write(['read-tree', now], { env, quiet: true });
        await git.write(['update-index', '-q', '--refresh'], { env, ok: [0, 1], quiet: true });
        begins?.();
        await git.write(['read-tree', '-m', '-u', '--no-recurse-submodules', '--no-sparse-checkout', now, target], { env, quiet: true });
    });
    await replaceEntries(git, {}, state.index, [...state.paths, ...state.pins]);
    await updateIndex(git, {}, '--skip-worktree', state.skipped);
    await refreshIndex(git);
}

/** What was set aside, going by the stash itself: someone may have edited files after they were `remembered`. */
export async function stashedFiles(git: Git, stash: string, remembered: FilesState): Promise<FilesState> {
    const added = await untrackedFiles(git, stash);
    const [work, index, changed] = await Promise.all([
        added.length ? withFiles(git, stash, `${stash}^3`, added) : git.value(['rev-parse', `${stash}^{tree}`]),
        git.value(['rev-parse', `${stash}^2^{tree}`]),
        changedFiles(git, `${stash}^1`, stash),
    ]);
    const paths = [...new Set([...remembered.paths, ...changed, ...added])];
    // A stash forgets that a staged file wasn't on disk any more
    const [then, now, staged] = await Promise.all([remembered.work, work, index].map(tree => readTree(git, tree)));
    const gone = remembered.paths.filter(name => !then.has(name) && now.has(name) && now.get(name) === staged.get(name));
    return { ...remembered, paths, index, work: gone.length ? await withFiles(git, work, remembered.work, gone) : work };
}

/** The files in a stash that git didn't know. They are in a third parent, if there were any. */
export async function untrackedFiles(git: Git, stash: string): Promise<string[]> {
    const added = await git.value(['rev-parse', '--verify', '--quiet', `${stash}^3`]);
    return added ? splitNames(await git.read(['ls-tree', '-r', '-z', '--name-only', added])) : [];
}

/** The files that differ between two commits or trees. */
export async function changedFiles(git: Git, from: string, to: string, env?: Record<string, string>): Promise<string[]> {
    const args = ['diff-tree', '-r', '-z', '--name-only', '--no-renames', '--ignore-submodules=all', from, to];
    return splitNames(await git.read(args, { env }));
}

/** A tree in which some files are what they are in another one. It starts out empty if there is no `tree`. */
export async function withFiles(git: Git, tree: string | undefined, other: string, paths: readonly string[]): Promise<string> {
    return withIndexCopy(git, async env => {
        await git.write(['read-tree', tree ?? '--empty'], { env, quiet: true });
        await replaceEntries(git, env, other, paths);
        return writeTree(git, env);
    });
}

export interface FilesMove {
    /** Runs in the folder. */
    readonly git: Git;
    readonly from: string;
    readonly to: string;
}

/**
 * Takes the files of some folders from one commit to another, then does `next`. Uncommitted changes stay, and if one is in
 * the way, or `next` fails, every folder is put back.
 */
export async function moveFiles(moves: readonly FilesMove[], next: () => Promise<void>): Promise<void> {
    const done: FilesMove[] = [];
    try {
        for (const move of moves) {
            await moveFolder(move);
            done.push(move);
        }
        await next();
    } catch (error) {
        for (const { git, from, to } of done.reverse()) { await moveFolder({ git, from: to, to: from }); }
        throw error;
    }
}

/** Submodules move along if git is set up to do that everywhere. */
async function moveFolder({ git, from, to }: FilesMove): Promise<void> {
    await refreshIndex(git);
    await git.write(['read-tree', '-m', '-u', from, to], { quiet: true });
}

/** Lets git look at the files again, or it takes ones that were only touched for changed. */
async function refreshIndex(git: Git): Promise<void> {
    await git.write(['update-index', '-q', '--refresh'], { ok: [0, 1], quiet: true });
}

async function withIndexCopy<T>(git: Git, work: (env: Record<string, string>) => Promise<T>): Promise<T> {
    const real = (await git.read(['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trimEnd();
    const copy = path.join(os.tmpdir(), `visual-git-index-${randomUUID()}`);
    try {
        await fs.copyFile(real, copy).catch(() => { /* nothing was ever staged */ });
        return await work({ GIT_INDEX_FILE: copy });
    } finally {
        await fs.rm(copy, { force: true });
        await fs.rm(`${copy}.lock`, { force: true });
    }
}

async function writeTree(git: Git, env: Record<string, string>): Promise<string> {
    try {
        return (await git.write(['write-tree'], { env, quiet: true })).stdout.trim();
    } catch (error) {
        throw error instanceof GitError && /unmerged/.test(error.stderr)
            ? new Error('Some files still have conflicts. Settle those first')
            : error;
    }
}

/** Takes files into an index as they are on disk. */
async function stage(git: Git, env: Record<string, string>, paths: readonly string[]): Promise<void> {
    const isFolder = await Promise.all(
        paths.map(name =>
            fs.lstat(path.join(git.root, name)).then(
                stat => stat.isDirectory(),
                () => false,
            ),
        ),
    );
    // Where a folder has taken the place of a file, the file is gone
    await updateIndex(
        git,
        env,
        '--force-remove',
        paths.filter((_, i) => isFolder[i]),
    );
    const input = joinNames(paths.filter((_, i) => !isFolder[i])),
        args = ['update-index', '--add', '--remove', '--replace', '-z', '--stdin'];
    await git.write(args, { env, input, quiet: true });
}

/** Refuses if one of these files isn't what it should be. */
async function expect(git: Git, now: string, then: string, paths: readonly string[]): Promise<void> {
    const wanted = new Set(paths),
        names = splitNames(await git.read(['diff-tree', '-r', '-z', '--name-only', '--no-renames', now, then]));
    const touched = names.find(name => wanted.has(name));
    if (touched) { throw new Error(`${path.basename(touched)} changed in ${path.basename(git.root)} in the meantime`); }
}

/** Makes some entries of an index what they are in a tree. Ones that aren't in the tree leave the index. */
async function replaceEntries(git: Git, env: Record<string, string>, tree: string, paths: readonly string[]): Promise<void> {
    const entries = await readTree(git, tree);
    // Leaving first makes room for a folder where a file was, and clears the versions of a file that has conflicts
    await updateIndex(git, env, '--force-remove', paths);
    const input = joinNames(paths.filter(name => entries.has(name)).map(name => `${entries.get(name)}\t${name}`));
    await git.write(['update-index', '-z', '--index-info'], { env, input, quiet: true });
}

/** The files in a tree, each with its mode and the id of its content. */
async function readTree(git: Git, tree: string): Promise<ReadonlyMap<string, string>> {
    const listing = splitNames(await git.read(['ls-tree', '-r', '-z', '--full-tree', tree]));
    return new Map(
        listing.map(entry => {
            const [info, name] = parseEntry(entry),
                [mode, , id] = info.split(' ');
            return [name, `${mode} ${id}`];
        }),
    );
}

/** Changes how an index lists some files. */
async function updateIndex(git: Git, env: Record<string, string>, how: string, paths: readonly string[]): Promise<void> {
    if (paths.length) { await git.write(['update-index', how, '-z', '--stdin'], { env, input: joinNames(paths), quiet: true }); }
}

/** Which of these files a sparse checkout has left out. */
async function skippedFiles(git: Git, paths: readonly string[]): Promise<string[]> {
    if ((await git.value(['config', '--type=bool', 'core.sparseCheckout'])) !== 'true') { return []; }
    const wanted = new Set(paths);
    return splitNames(await git.read(['ls-files', '-t', '-z'])).flatMap(entry =>
        entry.startsWith('S ') && wanted.has(entry.slice(2)) ? entry.slice(2) : [],
    );
}

function joinNames(names: readonly string[]): string {
    return names.map(name => `${name}\0`).join('');
}
