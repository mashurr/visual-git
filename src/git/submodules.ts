import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { parseEntry, splitNames, type Git } from './git';
import type { Submodule } from '../shared/model';

/** The paths of a repository's submodules, as its `.gitmodules` lists them. */
export async function submodulePaths(git: Git): Promise<string[]> {
    if (!existsSync(path.join(git.root, '.gitmodules'))) { return []; }
    const listing = await git.value(['config', '-z', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$']);
    return (
        splitNames(listing)
            .map(entry => entry.slice(entry.indexOf('\n') + 1))
            // The file comes with the repository, and could name any place
            .filter(name => name && !path.isAbsolute(name) && !name.split(/[\\/]/).includes('..'))
    );
}

/** Compares what is checked out in each submodule with what the branch around it expects. */
export async function readSubmodules(git: Git, paths: readonly string[]): Promise<Submodule[]> {
    if (!paths.length) { return []; }
    const [index, head] = await Promise.all([
        git.read(['ls-files', '--stage', '-z', '--', ...paths]),
        git.value(['ls-tree', '-z', 'HEAD', '--', ...paths]),
    ]);
    const pins = (listing: string) =>
        new Map(
            splitNames(listing).flatMap(entry => {
                const [info, name] = parseEntry(entry),
                    fields = info.split(' ');
                return fields[0] === '160000' ? [[name, fields.find(f => f.length >= 40)] as const] : [];
            }),
        );
    const staged = pins(index),
        committed = pins(head);
    return Promise.all(
        paths
            .filter(p => staged.has(p) || committed.has(p))
            .map(async (name): Promise<Submodule> => {
                const folder = path.join(git.root, name),
                    pinned = staged.get(name) ?? committed.get(name);
                const base = { path: name, pinned, staged: staged.get(name) !== committed.get(name) || undefined };
                if (!existsSync(path.join(folder, '.git'))) { return { ...base, ready: false, changed: 0 }; }
                const inside = git.at(folder);
                const [checkedOut, status, unpushed] = await Promise.all([
                    inside.value(['rev-parse', 'HEAD']),
                    inside.value(['status', '--porcelain', '-z', '--untracked-files=normal']),
                    inside.value(['rev-list', '--max-count=1', 'HEAD', '--not', '--remotes']),
                ]);
                return { ...base, ready: true, checkedOut, changed: splitNames(status).length, unpushed: !!unpushed || undefined };
            }),
    );
}
