import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { captureFiles, checkFiles, moveFiles, restoreFiles, stashedFiles, type FilesMove, type FilesState } from './files';
import { readFolders, refuseIfStopped, type Folder, type Head, type Uncommitted } from './folders';
import { GitError, splitNames, type Git } from './git';
import { UNDO_NOTE } from './history';
import { HEADS } from './refs';
import { addFolder, removeFolder } from './removal';
import { listStashes, type StashEntry } from './stashes';
import { dropStash, storeStash } from './stashing';
import type { StoppedKind } from '../shared/model';

type When = 'before' | 'after';

/** The two ends of something a step changed. Undefined means it wasn't there. */
export interface Change<T> {
    readonly before?: T;
    readonly after?: T;
}

interface FilesChange {
    readonly folder: string;
    readonly before: FilesState;
    readonly after: FilesState;
    /** Which side has the uncommitted changes. */
    readonly dirty: When;
}

/** The commit that a repository records for a submodule, staged for its next commit. */
interface Pin extends Change<string> {
    readonly root: string;
    readonly path: string;
}

/** One step, with everything it changed, so that it can be taken back and done again. */
export interface Entry {
    readonly title: string;
    readonly commands: readonly string[];
    /** Branches and tags, by full name. */
    readonly refs: ReadonlyMap<string, Change<string>>;
    /** What was checked out where. Folders that came or went are missing on one side. */
    readonly folders: ReadonlyMap<string, Change<Head>>;
    readonly files: readonly FilesChange[];
    /** Stashes that came or went, with their messages. */
    readonly stashes: ReadonlyMap<string, Change<string>>;
    /** Settings of branches that came or went, such as where they are pushed to. */
    readonly settings: ReadonlyMap<string, Change<string>>;
    readonly pin?: Pin;
    /** Why it can't be taken back. */
    readonly stuck?: string;
}

/** The same step the other way round. */
export function reversed(entry: Entry): Entry {
    const swap = <T>(changes: ReadonlyMap<string, Change<T>>) =>
        new Map([...changes].map(([key, { before, after }]) => [key, { before: after, after: before }]));
    return { ...entry, refs: swap(entry.refs), folders: swap(entry.folders), stashes: swap(entry.stashes), settings: swap(entry.settings) };
}

/** A command that git runs on a checked-out branch, and that may stop on the way. */
interface Running {
    readonly kind: StoppedKind;
    readonly folder: string;
    readonly branch: string;
    readonly from: string;
    /** How many commits it adds one by one. Other commands move the branch once. */
    readonly picks: number;
}

/** How git notes in its record of a branch that a command moved it, also when someone else finished what had stopped. */
const NOTES: Record<StoppedKind, RegExp> = {
    merge: /^(merge |commit \(merge\))/,
    rebase: /^rebase/,
    'cherry-pick': /cherry-pick/,
    revert: /revert/i,
};

/**
 * Notes what a step changes, as the step does it. What is there afterwards doesn't count: someone else may have gone on
 * from it already.
 */
export class Recorder {
    private readonly refs = new Map<string, Change<string>>();
    private readonly folders = new Map<string, Change<Head>>();
    private readonly stashes = new Map<string, Change<string>>();
    private readonly files: { readonly git: Git; readonly dirty: When; before: FilesState; after?: FilesState }[] = [];
    private running?: Running & { readonly known: number };
    private pin?: Pin;
    private stuck?: string;

    private constructor(
        private readonly git: Git,
        private readonly settings: ReadonlyMap<string, string>,
    ) {}

    static async start(git: Git): Promise<Recorder> {
        return new Recorder(git, await readSettings(git));
    }

    /** Branches or tags went from one commit to another, came, or went. */
    moved(...moves: readonly RefMove[]): void {
        moves.forEach(({ ref, from, to }) => note(this.refs, ref, from, to));
    }

    /** Something else is checked out in a folder now. A folder that came or went is missing on one side. */
    checkedOut(folder: string, before: Head | undefined, after: Head | undefined): void {
        if (before && !before.head) { this.cannotUndo('there was no commit before it'); }
        note(this.folders, folder, before, after);
    }

    stashed({ id, title }: StashEntry): void {
        note(this.stashes, id, undefined, title);
    }

    unstashed({ id, title }: StashEntry): void {
        note(this.stashes, id, title, undefined);
    }

    /** The step is about to take uncommitted files away, or to bring some back. */
    async uncommitted(git: Git, { files, pins }: Uncommitted, dirty: When): Promise<void> {
        this.files.push({ git, dirty, before: await captureFiles(git, files, pins) });
    }

    /** The files that were just remembered are in a stash now. */
    async setAside(git: Git, stash: StashEntry): Promise<void> {
        this.stashed(stash);
        const change = this.files.findLast(f => f.git.root === git.root);
        if (change) { change.before = await stashedFiles(git, stash.id, change.before); }
    }

    /** Remembers a folder's files as they are now, for a step that goes on to remove the folder. */
    async settle(git: Git): Promise<void> {
        for (const change of this.files.filter(f => f.git.root === git.root)) {
            change.after = await captureFiles(git, change.before.paths, change.before.pins);
        }
    }

    /** Git is about to run a command on a branch. Where that ends is looked up when it is done. */
    async runs(running: Running): Promise<void> {
        this.running = { ...running, known: (await readMoves(this.git, running.branch)).length };
    }

    /** Notes where the command took the branch. That is nowhere while it waits for someone, or if they gave up on it. */
    async landed(): Promise<string | undefined> {
        const { running } = this,
            to = running && (await this.resultOf(running));
        if (!to) { return undefined; }
        this.running = undefined;
        const { folder, branch, from } = running;
        this.moved({ ref: HEADS + branch, from, to });
        this.checkedOut(folder, { branch, head: from }, { branch, head: to });
        return to;
    }

    /** The commit that the repository around a submodule records is another one now. */
    pinned(pin: Pin): void {
        this.pin = pin;
    }

    cannotUndo(why: string): void {
        this.stuck = why;
    }

    async finish(title: string, commands: readonly string[]): Promise<Entry> {
        await this.landed();
        const files = this.files.map(async ({ git, dirty, before, after }) => ({
            folder: git.root,
            dirty,
            before,
            after: after ?? (await captureFiles(git, before.paths, before.pins)),
        }));
        return { ...(await this.withoutFiles(title, commands)), files: await Promise.all(files) };
    }

    /** Takes back what was done of a step that went wrong halfway. */
    async rollBack(): Promise<void> {
        const entry = await this.withoutFiles('', []);
        const files = this.files.map(({ git, dirty, before }) => ({ folder: git.root, dirty, before, after: before }));
        await travel(this.git, { ...entry, files }, 'before', true);
    }

    private async withoutFiles(title: string, commands: readonly string[]): Promise<Entry> {
        const { refs, folders, stashes, pin, stuck } = this;
        // Branches that only moved keep their settings
        const cameOrWent = [...refs].filter(([, { before, after }]) => !before || !after).map(([ref]) => ref.slice(HEADS.length));
        const now = await readSettings(this.git),
            settings = new Map<string, Change<string>>();
        for (const key of new Set([...this.settings.keys(), ...now.keys()])) {
            const before = this.settings.get(key),
                after = now.get(key);
            if (before !== after && cameOrWent.some(name => key.startsWith(`branch.${name}.`))) { settings.set(key, { before, after }); }
        }
        return { title, commands, refs, folders, stashes, settings, pin, stuck, files: [] };
    }

    /** Goes by git's own record of the branch's moves: someone else may have gone on from the result already. */
    private async resultOf({ kind, branch, from, picks, known }: Running & { readonly known: number }): Promise<string | undefined> {
        const moves = await readMoves(this.git, branch);
        if (!moves.length) {
            // Some repositories keep no record
            const tip = await this.git.value(['rev-parse', '--verify', '--quiet', HEADS + branch]);
            return tip === from ? undefined : tip;
        }
        // Git forgets old moves now and then, so counting them is only the second choice
        const start = moves.findIndex(m => m.to === from),
            since = moves.slice(0, start < 0 ? Math.max(0, moves.length - known) : start).reverse();
        const other = since.findIndex(({ why }) => !NOTES[kind].test(why));
        return since.slice(0, Math.min(picks, other < 0 ? picks : other)).at(-1)?.to;
    }
}

/** Git's record of where a branch went and why, newest first. */
async function readMoves(git: Git, branch: string): Promise<{ to: string; why: string }[]> {
    const listing = await git.value(['log', '-g', '-z', '--format=%H %gs', HEADS + branch, '--']);
    return splitNames(listing).map(entry => {
        const space = entry.indexOf(' ');
        return { to: entry.slice(0, space), why: entry.slice(space + 1) };
    });
}

/** Adds a change to what was noted before: the first beginning and the last end count. */
function note<T>(changes: Map<string, Change<T>>, key: string, before: T | undefined, after: T | undefined): void {
    const known = changes.get(key),
        first = known ? known.before : before;
    if (JSON.stringify(first) === JSON.stringify(after)) {
        changes.delete(key);
    } else {
        changes.set(key, { before: first, after });
    }
}

async function readSettings(git: Git): Promise<Map<string, string>> {
    const listing = await git.value(['config', '--local', '-z', '--get-regexp', '^branch\\.']);
    return new Map(
        splitNames(listing).map(entry => {
            const [key, ...value] = entry.split('\n');
            return [key, value.join('\n')] as const;
        }),
    );
}

/**
 * Takes a step back, or does it again: all of it or nothing. Refuses if anything it touched has changed since, unless the
 * step has only just gone wrong and is `trusted`.
 */
export async function travel(git: Git, entry: Entry, to: When, trusted = false): Promise<void> {
    const moves = trusted ? [] : await check(git, entry, to);
    // How to get back to where this started, latest first
    const back: (() => Promise<unknown>)[] = [];
    try {
        await go(git, entry, to, { moves, trusted, onFailure: step => back.unshift(step) });
    } catch (error) {
        for (const step of back) {
            await step().catch(() => { /* the first error says more */ });
        }
        throw error;
    }
}

/**
 * Refuses if something isn't the way the step left it. Returns the folders that have one of its branches checked out by now
 * and didn't then: their files have to come along.
 */
async function check(git: Git, entry: Entry, to: When): Promise<FilesMove[]> {
    const from = to === 'before' ? 'after' : 'before';
    const [listing, folders, stashes] = await Promise.all([
        git.read(['for-each-ref', '--format=%(refname) %(objectname)', HEADS, 'refs/tags/']),
        readFolders(git),
        listStashes(git),
    ]);
    const refs = new Map(
        listing
            .split('\n')
            .filter(Boolean)
            .map(l => l.split(' ') as [string, string]),
    );
    for (const [ref, change] of entry.refs) {
        if (refs.get(ref) !== change[from]) { throw new Error(`${shortRef(ref)} changed in the meantime`); }
    }
    for (const [folder, change] of entry.folders) {
        const there = folders.find(f => f.path === folder),
            then = change[from];
        if (there?.head !== then?.head || there?.branch !== then?.branch) {
            throw new Error(`Something else is checked out in ${path.basename(folder)} by now`);
        }
        if (!then && existsSync(folder)) { throw new Error(`There is a folder at ${path.basename(folder)} again`); }
    }
    for (const [id, change] of entry.stashes) {
        if (stashes.some(s => s.id === id) !== (change[from] !== undefined)) { throw new Error('The stash changed in the meantime'); }
    }
    const { pin } = entry;
    if (pin && (await readPin(git, pin)) !== pin[from]) { throw new Error(`${path.basename(pin.path)} changed in the meantime`); }

    const others = folders.filter(f => !entry.folders.has(f.path));
    const moves = checkOthers(git, entry, others, to);
    const touched = new Set([...entry.folders.keys(), ...entry.files.map(f => f.folder), ...moves.map(m => m.git.root)]);
    await Promise.all(folders.filter(f => touched.has(f.path)).map(f => refuseIfStopped(git.at(f.path))));
    await Promise.all(entry.files.filter(f => folders.some(o => o.path === f.folder)).map(f => checkFiles(git.at(f.folder), f[from])));
    return moves;
}

/** Looks at the folders that the step had nothing to do with. Someone may have checked out one of its branches there. */
function checkOthers(git: Git, entry: Entry, others: readonly Folder[], to: When): FilesMove[] {
    const inOther = (branch: string | undefined) => others.find(f => branch && f.branch === branch);
    const moves: FilesMove[] = [];
    for (const [ref, change] of entry.refs) {
        const folder = ref.startsWith(HEADS) ? inOther(ref.slice(HEADS.length)) : undefined;
        if (!folder) { continue; }
        const next = change[to];
        if (!next) { throw new Error(`${folder.branch} is checked out in ${path.basename(folder.path)} by now`); }
        moves.push({ git: git.at(folder.path), from: folder.head, to: next });
    }
    for (const [name, { before, after }] of entry.folders) {
        const next = to === 'before' ? before : after,
            folder = before?.branch === after?.branch ? undefined : inOther(next?.branch);
        if (folder) {
            throw new Error(`${next!.branch} is checked out in ${path.basename(folder.path)} by now, not in ${path.basename(name)}`);
        }
    }
    return moves;
}

interface Trip {
    /** Files of other folders that move with their branch. */
    readonly moves: readonly FilesMove[];
    readonly trusted: boolean;
    /** Takes what undoes the part that comes next. */
    readonly onFailure: (step: () => Promise<unknown>) => void;
}

async function go(git: Git, entry: Entry, to: When, { moves: others, trusted, onFailure }: Trip): Promise<void> {
    const from = to === 'before' ? 'after' : 'before';
    // A folder may be inside another one, so what is outside comes first
    const folders = [...entry.folders]
        .map(([folder, change]) => ({ at: git.at(folder), then: change[from], next: change[to] }))
        .sort((a, b) => a.at.root.length - b.at.root.length);
    const putFiles = async (when: When) => {
        for (const change of entry.files.filter(f => f.dirty === when)) {
            const at = git.at(change.folder),
                moved = when === to && folders.find(f => f.at.root === at.root && f.next && f.then?.head !== f.next.head);
            // Once another commit is checked out, the files are what they are there
            const expected = moved ? { ...change[from], work: moved.next!.head } : change[from];
            await restoreFiles(at, change[to], trusted ? undefined : expected, () => onFailure(() => restoreFiles(at, change[from])));
        }
    };
    const refs = [...entry.refs].map(([ref, change]) => ({ ref, from: change[from], to: change[to] }));

    // What comes back to the stash is there before any file changes: from then on nothing can get lost
    for (const [id, { [to]: title }] of entry.stashes) {
        if (title === undefined) { continue; }
        await storeStash(git, { id, title });
        onFailure(() => dropStash(git, id));
    }
    // Uncommitted files leave before another commit is checked out, and come back after
    await putFiles(from);
    const own = folders.flatMap(({ at, then, next }) =>
        then && next && then.head !== next.head ? { git: at, from: then.head, to: next.head } : [],
    );
    const moves = [...own, ...others];
    await moveFiles(moves, async () => {
        for (const { at, then, next } of folders.toReversed()) {
            if (!then || next) { continue; }
            await removeFolder(git, at.root);
            onFailure(() => addFolder(git, at.root, then));
        }
        await updateRefs(git, refs, UNDO_NOTE);
    });
    onFailure(() =>
        moveFiles(
            moves.map(m => ({ ...m, from: m.to, to: m.from })),
            () =>
                updateRefs(
                    git,
                    refs.map(r => ({ ...r, from: r.to, to: r.from })),
                    UNDO_NOTE,
                ),
        ),
    );
    for (const { at, then, next } of folders) {
        if (!next) { continue; }
        if (then) {
            await setHead(at, next);
            onFailure(() => setHead(at, then));
        } else {
            await addFolder(git, at.root, next);
            onFailure(() => removeFolder(git, at.root));
        }
    }
    await putFiles(to);
    const { pin } = entry;
    if (pin) {
        await writePin(git, pin, pin[to]);
        onFailure(() => writePin(git, pin, pin[from]));
    }
    for (const [key, { [to]: value }] of entry.settings) {
        await git.write(['config', '--local', ...(value === undefined ? ['--unset-all', key] : [key, value])], { ok: [0, 5], quiet: true });
    }
    for (const [id, { [to]: title }] of entry.stashes) {
        if (title === undefined) { await dropStash(git, id); }
    }
}

/** Makes a folder's HEAD point somewhere else. The files are moved separately. */
async function setHead(at: Git, { branch, head }: Head): Promise<void> {
    await at.write(
        branch ? ['symbolic-ref', '-m', UNDO_NOTE, 'HEAD', HEADS + branch] : ['update-ref', '--no-deref', '-m', UNDO_NOTE, 'HEAD', head],
    );
}

/** The commit staged for a submodule in the repository around it. */
export async function readPin(git: Git, { root, path: name }: Pick<Pin, 'root' | 'path'>): Promise<string | undefined> {
    return /^160000 (\w+)/.exec(await git.at(root).read(['ls-files', '--stage', '--', name], { literal: true }))?.[1];
}

async function writePin(git: Git, { root, path: name }: Pin, commit: string | undefined): Promise<void> {
    if (commit) { await git.at(root).write(['update-index', '--cacheinfo', `160000,${commit},${name}`]); }
}

export interface RefMove {
    /** The full name. */
    readonly ref: string;
    readonly from?: string;
    readonly to?: string;
}

/** Moves several branches or tags at once: all of them, or none if one isn't where it was. */
export async function updateRefs(git: Git, moves: readonly RefMove[], reason: string): Promise<void> {
    if (!moves.length) { return; }
    const none = '0'.repeat((moves[0].from ?? moves[0].to ?? '').length);
    const commands = moves.map(({ ref, from = none, to }) => (to ? `update ${ref}\0${to}\0${from}\0` : `delete ${ref}\0${from}\0`));
    try {
        await git.write(['update-ref', '--stdin', '-z', '-m', reason], { input: ['start\0', ...commands, 'commit\0'].join('') });
    } catch (error) {
        const ref =
            error instanceof GitError
                ? /ref '([^']+)': (?:is at .* but expected|reference already exists|unable to resolve)/.exec(error.stderr)?.[1]
                : undefined;
        throw ref ? new Error(`${shortRef(ref)} changed in the meantime`) : error;
    }
}

function shortRef(ref: string): string {
    return ref.replace(/^refs\/(heads|tags)\//, '');
}
