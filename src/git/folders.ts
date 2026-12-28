import { existsSync, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { splitNames, type Git } from './git';
import { currentBranch, HEADS } from './refs';
import type { Change, ChangeKind, Stopped, StoppedKind, Worktree } from '../shared/model';

/** The most changed files the graph is told about by name. */
const LISTED = 500;

export type Folder = Pick<Worktree, 'path' | 'head' | 'branch' | 'primary' | 'locked'>;

/** What is checked out in a folder. */
export type Head = Pick<Folder, 'branch' | 'head'>;

/** The top folder of a repository, written the way git writes it. Every other path is compared with this one. */
export async function topFolder(git: Git): Promise<string> {
    return path.normalize((await git.read(['rev-parse', '--show-toplevel'])).trimEnd());
}

/** The folders a repository is checked out in. */
export async function readFolders(git: Git): Promise<Folder[]> {
    const listing = await git.read(['worktree', 'list', '--porcelain', '-z']);
    const folders = parseFolders(listing),
        [first] = folders;
    // For a submodule, git lists the folder where it keeps the repository, not the one with the files
    if (first?.primary && !existsSync(path.join(first.path, '.git'))) {
        const top = await topFolder(git);
        return folders.some(f => f.path === top) ? folders : [{ ...first, path: top }, ...folders.slice(1)];
    }
    return folders;
}

function parseFolders(listing: string): Folder[] {
    return listing
        .split('\0\0')
        .filter(Boolean)
        .flatMap((entry, index) => {
            const fields = new Map(
                splitNames(entry).map(field => {
                    const [name, ...value] = field.split(' ');
                    return [name, value.join(' ')];
                }),
            );
            if (!fields.has('worktree') || fields.has('bare') || fields.has('prunable')) { return []; }
            return {
                path: path.normalize(fields.get('worktree')!),
                head: (fields.get('HEAD') ?? '').replace(/^0+$/, ''),
                branch: fields.get('branch')?.replace(HEADS, ''),
                primary: index === 0,
                locked: fields.has('locked') || undefined,
            };
        });
}

/** What is changed in a folder, and whether a merge or rebase waits there. */
export async function readFolder(git: Git, folder: Folder, current: boolean): Promise<Worktree> {
    const at = git.at(folder.path);
    const [changes, waiting] = await Promise.all([readStatus(at), readStopped(at)]);
    const changed = changes.slice(0, LISTED);
    const times = await Promise.all(
        changed.slice(0, 100).map(c =>
            fs.stat(path.join(folder.path, c.path)).then(
                s => s.mtimeMs,
                () => 0,
            ),
        ),
    );
    const stopped = waiting && { ...waiting, clashes: changes.filter(c => c.kind === 'U').map(c => c.path) };
    return {
        ...folder,
        name: path.basename(folder.path),
        current,
        changed,
        stopped,
        // While rebasing git reports no branch, but the folder still belongs to it
        branch: folder.branch ?? stopped?.branch,
        unlisted: changes.length - changed.length || undefined,
        editedAt: changes.length ? Math.max(...times) : undefined,
    };
}

/** What a stash of a folder would hold. */
export interface Uncommitted {
    /** With the old names of renamed files. */
    readonly files: readonly string[];
    /** Submodules of which another commit is staged. */
    readonly pins: readonly string[];
}

export async function readUncommitted(git: Git): Promise<Uncommitted> {
    const changes = await readStatus(git);
    return {
        files: changes.filter(c => !c.submodule).flatMap(c => (c.was ? [c.path, c.was] : [c.path])),
        pins: changes.filter(c => c.submodule).map(c => c.path),
    };
}

/**
 * Runs a command that checks something out in a folder. When a hook fails after that, git reports an error, although
 * everything is in its place.
 */
export async function checkOut(git: Git, command: readonly string[], folder: string, { branch, head }: Head): Promise<void> {
    try {
        await git.write(command);
    } catch (error) {
        if (!existsSync(folder)) { throw error; }
        const at = git.at(folder),
            isDone = (await currentBranch(at)) === branch && (await at.value(['rev-parse', 'HEAD'])) === head;
        if (!isDone) { throw error; }
    }
}

/** Refuses if a folder waits for something: git would mix that up with whatever is checked out next. */
export async function refuseIfStopped(git: Git): Promise<void> {
    const stopped = await readStopped(git);
    if (stopped) { throw new Error(`Finish or abort the ${stopped.kind} in ${path.basename(git.root)} first`); }
}

async function readStatus(git: Git): Promise<Change[]> {
    const changes: Change[] = [];
    const entries = (await git.read(['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignore-submodules=dirty'])).split('\0');
    for (let i = 0; i < entries.length; i++) {
        const [type, state = '', submodule = '', ...rest] = entries[i].split(' ');
        if (type === '?') {
            changes.push({ path: entries[i].slice(2), kind: '?' });
        } else if (type === '1' || type === '2' || type === 'u') {
            // Field counts before the path, from git's description of the format
            const name = rest.slice(type === '1' ? 5 : type === '2' ? 6 : 7).join(' ');
            const letter = state.replace(/\./g, '')[0] as ChangeKind;
            // A renamed file's old name follows as an entry of its own
            const was = type === '2' ? entries[++i] : undefined;
            changes.push({ path: name, kind: type === 'u' ? 'U' : letter, submodule: submodule.startsWith('S') || undefined, was });
        }
    }
    return changes;
}

/** The merge, rebase, cherry-pick or revert that waits in a folder. */
export async function readStopped(git: Git): Promise<Omit<Stopped, 'clashes'> | undefined> {
    const gitDir = (await git.read(['rev-parse', '--absolute-git-dir'])).trimEnd();
    const file = (name: string) =>
        fs.readFile(path.join(gitDir, name), 'utf8').then(
            text => text.trim(),
            () => undefined,
        );
    // In a repository with git's newer way of keeping branches, these aren't files
    const ref = async (name: string) =>
        (await file(name)) ??
        (existsSync(path.join(gitDir, 'reftable'))
            ? (await git.value(['rev-parse', '--verify', '--quiet', name])) || undefined
            : undefined);
    for (const [dir, at, last] of [
        ['rebase-merge', 'msgnum', 'end'],
        ['rebase-apply', 'next', 'last'],
    ]) {
        const branch = await file(`${dir}/head-name`);
        if (branch) {
            const [step, steps, onto, theirs] = await Promise.all([
                file(`${dir}/${at}`),
                file(`${dir}/${last}`),
                file(`${dir}/onto`),
                ref('REBASE_HEAD'),
            ]);
            return {
                kind: 'rebase',
                theirs,
                onto,
                step: Number(step) || undefined,
                steps: Number(steps) || undefined,
                branch: branch.startsWith(HEADS) ? branch.slice(HEADS.length) : undefined,
            };
        }
    }
    const waiting: [string, StoppedKind][] = [
        ['MERGE_HEAD', 'merge'],
        ['CHERRY_PICK_HEAD', 'cherry-pick'],
        ['REVERT_HEAD', 'revert'],
    ];
    for (const [name, kind] of waiting) {
        const theirs = await ref(name);
        if (theirs) { return { kind, theirs: theirs.split('\n')[0] }; }
    }
    return undefined;
}
