import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { checkOut, readFolders, type Head } from './folders';
import { splitNames, type Git } from './git';
import { submodulePaths } from './submodules';

/** Opens a branch or a commit in a new folder. Whoever calls this has seen to it that the branch isn't open elsewhere. */
export async function addFolder(git: Git, folder: string, head: Head): Promise<void> {
    // Git would also refuse for the sake of folders that are long gone
    await checkOut(git, ['worktree', 'add', '--force', folder, head.branch ?? head.head], folder, head);
}

/** Removes a folder. Refuses if that would lose something that is nowhere else. */
export async function removeFolder(git: Git, folder: string): Promise<void> {
    const name = path.basename(folder),
        at = git.at(folder);
    const inside = (await readFolders(git)).find(f => f.path.startsWith(folder + path.sep));
    if (inside) { throw new Error(`The folder ${path.basename(inside.path)} is inside ${name}. Remove that one first`); }
    if (!(await isNamed(at))) { throw new Error(`What is checked out in ${name} is on no branch, and would be lost. Make a branch first`); }

    // Git's own check goes by the user's settings, and it never removes a folder with submodules, however clean
    const submodules = await submodulesIn(at);
    for (const repository of [at, ...submodules]) {
        const changes = await repository.read(['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none']);
        if (changes.trim()) { throw new Error(`There are changes in ${pathIn(folder, repository)}`); }
    }
    for (const submodule of submodules) {
        const own = await onlyHere(submodule);
        if (own) { throw new Error(`${pathIn(folder, submodule)} has ${own} that nobody else has. Push or save them first`); }
    }
    await git.write(['worktree', 'remove', ...(submodules.length ? ['--force'] : []), folder]);
}

/** How to call a submodule of a folder, or the folder itself. */
function pathIn(folder: string, { root }: Git): string {
    const name = path.basename(folder);
    return root === folder ? name : `${path.relative(folder, root)} in ${name}`;
}

/** The submodules that are downloaded in a folder, with the ones inside those. */
async function submodulesIn(git: Git): Promise<Git[]> {
    const own = (await submodulePaths(git)).map(name => path.join(git.root, name)).filter(folder => existsSync(path.join(folder, '.git')));
    const nested = await Promise.all(own.map(folder => submodulesIn(git.at(folder))));
    return own.flatMap((folder, i) => [git.at(folder), ...nested[i]]);
}

/** What a repository has that isn't on any of its remotes. */
async function onlyHere(git: Git): Promise<string | undefined> {
    if (await git.value(['rev-list', '--max-count=1', 'HEAD', '--branches', '--tags', '--not', '--remotes'])) { return 'commits'; }
    return (await git.value(['rev-parse', '--verify', '--quiet', 'refs/stash'])) ? 'stashes' : undefined;
}

/** Whether what is checked out in a repository is on a branch or a tag. If not, leaving it makes it hard to find again. */
export async function isNamed(git: Git): Promise<boolean> {
    const refs = ['refs/heads', 'refs/remotes', 'refs/tags'],
        head = await git.value(['rev-parse', '--verify', '--quiet', 'HEAD']);
    return !head || !!(await git.value(['for-each-ref', `--contains=${head}`, '--count=1', '--format=%(refname)', ...refs]));
}

/** Files in a folder and its submodules that git ignores. They go with the folder, and nothing brings them back. */
export async function ignoredFiles(git: Git): Promise<string[]> {
    const repositories = [git, ...(await submodulesIn(git))];
    const listings = await Promise.all(
        repositories.map(async at => {
            const listing = await at.read(['status', '--porcelain', '--ignored', '--untracked-files=normal', '-z']);
            return splitNames(listing)
                .filter(entry => entry.startsWith('!! '))
                .map(entry => path.join(path.relative(git.root, at.root), entry.slice(3)));
        }),
    );
    return listings.flat();
}
