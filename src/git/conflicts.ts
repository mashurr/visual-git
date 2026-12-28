import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { readStopped } from './folders';
import { GitError, parseEntry, splitNames, type Git } from './git';
import { count, shortId, shortName, type StoppedKind, type Worktree } from '../shared/model';
import type { Clash, Conflict, Side } from '../shared/protocol';

/** Files that a program writes. Nobody reads them line by line; one version is as good as the other. */
const GENERATED = /(^|\/)(.*[-.]lock(\.\w+)?|.*-lock\.\w+|npm-shrinkwrap\.json|go\.sum)$/i;
/** The longest file that is searched for conflict marks. */
const SEARCHED = 5_000_000;

/** How git records a submodule: the entry is a commit, not a file. */
const SUBMODULE = '160000';
const STAGES = ['settled', 'base', 'ours', 'theirs'] as const;

interface Version {
    readonly mode: string;
    readonly id: string;
}

/** The versions of a file: where both sides started, and what each made of it. Or the one that was settled on. */
type Versions = { [S in (typeof STAGES)[number]]?: Version };

/** Describes a stopped merge or rebase, file by file, including the files that are settled already. */
export async function readConflict(git: Git, folder: Worktree): Promise<Conflict | undefined> {
    const { stopped } = folder;
    if (!stopped) { return undefined; }
    const [open, settled, index, changed, names] = await Promise.all([
        readVersions(git, ['--unmerged']),
        readVersions(git, ['--resolve-undo']),
        git.read(['ls-files', '--stage', '-z']),
        git.read(['diff', '--cached', '--name-only', '-z']),
        readNames(git, folder),
    ]);
    const staged = new Map(
        splitNames(index).map(entry => {
            const [info, name] = parseEntry(entry);
            return [name, info.split(' ')[1]] as const;
        }),
    );
    const files = await Promise.all(
        [...open, ...settled].map(async ([name, versions]): Promise<Clash> => {
            const [ours, theirs] = await Promise.all([describe(git, versions, 'ours'), describe(git, versions, 'theirs')]);
            const now = staged.get(name);
            const isFile = Object.values(versions).every(v => v.mode !== SUBMODULE);
            const lines = isFile && !!versions.ours && !!versions.theirs && !ours.binary && !theirs.binary;
            return {
                path: name,
                ours: ours.text,
                theirs: theirs.text,
                code: lines && !GENERATED.test(name),
                edited: (open.has(name) && lines && (await isEdited(path.join(git.root, name)))) || undefined,
                settled: open.has(name)
                    ? undefined
                    : now === versions.ours?.id
                      ? 'ours'
                      : now === versions.theirs?.id
                        ? 'theirs'
                        : 'edited',
            };
        }),
    );
    const automatic = splitNames(changed).filter(name => !open.has(name) && !settled.has(name)).length;
    return {
        folder: folder.path,
        files: files.sort((a, b) => Number(a.code) - Number(b.code) || a.path.localeCompare(b.path)),
        automatic,
        ...names,
    };
}

/** Keeps one version of a file, or opens the question up again. */
export async function settle(git: Git, file: string, side?: Side): Promise<void> {
    if (side === 'edited') {
        await git.write(['add', '--', file], { literal: true });
        return;
    }
    let versions = (await readVersions(git, ['--unmerged'])).get(file);
    if (!versions) {
        // Settled before. Git remembers the versions until the merge is finished
        versions = (await readVersions(git, ['--resolve-undo'])).get(file) ?? {};
        if (!Object.keys(versions).length) { throw new Error(`Git doesn’t remember the versions of ${path.basename(file)}`); }
        await putVersions(git, file, versions);
    }
    if (Object.values(versions).some(v => v.mode === SUBMODULE)) {
        // Only the recorded commit is settled here. What is checked out in the submodule stays
        if (side) { await putVersions(git, file, { settled: versions[side] }); }
        return;
    }
    if (!side) {
        const only = !versions.ours ? '--theirs' : !versions.theirs ? '--ours' : '--merge';
        await git.write(['checkout', only, '--', file], { literal: true });
    } else if (versions[side]) {
        await git.write(['checkout', `--${side}`, '--', file], { literal: true });
        await git.write(['add', '--', file], { literal: true });
    } else {
        await git.write(['rm', '--quiet', '--', file], { literal: true });
    }
}

/** Goes on with what was stopped. It may stop again, at the next commit of a rebase. */
export async function finish(git: Git, kind: StoppedKind): Promise<void> {
    await runUntilClash(git, [kind, isCopying(kind) && (await hasNothingStaged(git)) ? '--skip' : '--continue']);
}

/** Runs a command that may stop for someone to settle files, and returns whether it did. */
export async function runUntilClash(git: Git, command: readonly string[]): Promise<boolean> {
    try {
        await git.write(command);
        return false;
    } catch (error) {
        const stopped = error instanceof GitError ? await readStopped(git) : undefined;
        if (!stopped) { throw error; }
        // Git may have settled them all by itself, the way someone did before. It still waits for a look at them
        const remembered = /using previous resolution/.test((error as GitError).stdout + (error as GitError).stderr);
        if (remembered || (await openFiles(git)).length) { return true; }
        // A copied commit that has nothing left to add stops git too, for no good reason
        if (!isCopying(stopped.kind) || !(await hasNothingStaged(git))) { throw error; }
        return runUntilClash(git, [stopped.kind, '--skip']);
    }
}

function isCopying(kind: StoppedKind): boolean {
    return kind === 'cherry-pick' || kind === 'revert';
}

async function hasNothingStaged(git: Git): Promise<boolean> {
    return (await git.read(['diff', '--cached', '--name-only'])) === '';
}

export async function abort(git: Git, kind: StoppedKind): Promise<void> {
    await git.write([kind, '--abort']);
}

/** The files that nobody has settled yet. */
export async function openFiles(git: Git): Promise<string[]> {
    return [...(await readVersions(git, ['--unmerged'])).keys()];
}

async function readVersions(git: Git, which: readonly string[]): Promise<Map<string, Versions>> {
    const files = new Map<string, Versions>();
    for (const entry of splitNames(await git.read(['ls-files', '-z', ...which]))) {
        const [info, name] = parseEntry(entry),
            [mode, id, stage] = info.split(' ');
        const versions = files.get(name) ?? {};
        versions[STAGES[Number(stage)]] = { mode, id };
        files.set(name, versions);
    }
    return files;
}

/** Writes the versions of a file into the index, in place of what is there. Two sides make it a conflict, one settles it. */
async function putVersions(git: Git, file: string, versions: Versions): Promise<void> {
    const known = STAGES.flatMap((name, stage) => (versions[name] ? { ...versions[name], stage } : []));
    const zero = '0'.repeat(known[0]?.id.length ?? 40),
        entries = [`0 ${zero}\t${file}`, ...known.map(v => `${v.mode} ${v.id} ${v.stage}\t${file}`)];
    await git.write(['update-index', '-z', '--index-info'], { input: entries.map(e => `${e}\0`).join('') });
}

/** What one side did to a file, in a few words. */
async function describe(git: Git, versions: Versions, side: 'ours' | 'theirs'): Promise<{ text: string; binary?: boolean }> {
    const { base } = versions,
        version = versions[side];
    if (version?.mode === SUBMODULE) { return { text: `Uses ${shortId(version.id)}` }; }
    if (!version) { return { text: 'Deleted the file' }; }
    if (!base) { return { text: 'Added the file' }; }
    const [added, removed] = (await git.read(['diff', '--numstat', base.id, version.id])).split('\t');
    if (added === '-') { return { text: size(Number(await git.read(['cat-file', '-s', version.id]))), binary: true }; }
    const parts = [
        Number(added) && `${count(Number(added), 'line')} added`,
        Number(removed) && `${Number(removed).toLocaleString('en')} removed`,
    ];
    return { text: parts.filter(Boolean).join(', ') || 'Unchanged' };
}

function size(bytes: number): string {
    return bytes < 1024
        ? count(bytes, 'byte')
        : bytes < 1024 ** 2
          ? `${Math.round(bytes / 1024)} kB`
          : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

async function isEdited(file: string): Promise<boolean> {
    const stat = await fs.stat(file).catch(() => undefined);
    return !!stat && stat.size < SEARCHED && !/^(<{7}|>{7})( |$)/m.test(await fs.readFile(file, 'utf8'));
}

/** What to call the two sides. */
async function readNames(git: Git, { branch, stopped }: Worktree): Promise<{ ours: string; theirs: string }> {
    const subject = async (commit: string | undefined) => (commit ? `“${await git.subject(commit)}”` : 'the other side');
    const nameOf = async (commit: string | undefined) => {
        const refs = commit
            ? await git.value([
                  'for-each-ref',
                  `--points-at=${commit}`,
                  '--format=%(refname:lstrip=2)',
                  '--count=1',
                  'refs/heads',
                  'refs/remotes',
              ])
            : '';
        return refs ? shortName(refs) : subject(commit);
    };
    if (stopped?.kind === 'rebase') { return { ours: await nameOf(stopped.onto), theirs: shortName(branch) }; }
    return { ours: shortName(branch), theirs: await (stopped?.kind === 'merge' ? nameOf : subject)(stopped?.theirs) };
}
