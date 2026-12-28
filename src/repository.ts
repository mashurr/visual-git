import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { abort, finish, openFiles, readConflict, settle } from './git/conflicts';
import { readFolders, readStopped } from './git/folders';
import type { Git } from './git/git';
import { whatHappened, type News, type Outside } from './git/happenings';
import { reversed, travel, type Entry } from './git/journal';
import { Performer, type Network, type Paused } from './git/perform';
import { HEADS, isIn, readRefs } from './git/refs';
import { ignoredFiles } from './git/removal';
import type { Snapshot } from './git/snapshot';
import { listStashes } from './git/stashes';
import { Colors } from './shared/colors';
import { count, type StoppedKind } from './shared/model';
import { usesHead, type Operation, type Seen } from './shared/operations';
import { plan } from './shared/plan';
import type { Conflict, Done, Fetched, Foreseen, Happening, Side } from './shared/protocol';

/** How many steps are remembered. */
const REMEMBERED = 200;
/** Changes that come in quick succession are looked at together. */
const SETTLE = 120;
/** While a graph is in sight, git is asked this often even if no file watcher said anything. */
const HEARTBEAT = 4000;

/** A graph that shows this repository. */
export interface Viewer {
    /** The folder it shows. */
    readonly root: string;
    readonly visible: boolean;
    /** The state it shows. */
    readonly shown?: Snapshot;
    /** Reads what git says now, and tells the view. */
    refresh(news: readonly Happening[], fetched?: Fetched): Promise<Snapshot>;
    /** Folders that may have changed. */
    invalidate(folder?: string): void;
    /** Its folder isn't there any more. */
    lost(): void;
}

export interface Editor extends Network {
    /** Gets everything from every remote. */
    fetch(folder: string): Promise<void>;
    /** Asks before something that Undo can't bring back. */
    confirm(question: string, detail: string, button: string): Promise<boolean>;
}

/** Something someone did here, and how to take it back. */
interface Step {
    readonly happening: Happening;
    readonly entry: Entry;
}

let lastId = 0;

/**
 * One repository, however many graphs show it. Does steps one at a time, remembers them for Undo, and notices what others
 * do. Git is the only truth: after every change it is asked again.
 */
export class Repository {
    readonly colors = new Colors();
    private readonly viewers = new Set<Viewer>();
    private happenings: Happening[] = [];
    private done: Step[] = [];
    private undone: Step[] = [];
    /** A step that waits for someone, and the one that was done before it. */
    private paused?: Paused & { readonly after?: Step };
    private seen?: Outside;
    private queue: Promise<unknown> = Promise.resolve();
    private beats = 0;
    private settling?: NodeJS.Timeout;
    private readonly heart: NodeJS.Timeout;

    constructor(
        private readonly opened: Git,
        private readonly editor: Editor,
        private readonly email: string,
    ) {
        this.heart = setInterval(() => this.beat(), HEARTBEAT);
        this.heart.unref();
    }

    dispose(): void {
        clearInterval(this.heart);
        clearTimeout(this.settling);
    }

    get isShown(): boolean {
        return this.viewers.size > 0;
    }

    get history(): readonly Happening[] {
        return this.happenings;
    }

    get undoneSteps(): readonly Happening[] {
        return this.undone.map(s => s.happening).reverse();
    }

    async add(viewer: Viewer): Promise<void> {
        this.viewers.add(viewer);
        await this.inTurn(async () => {
            this.seen ??= await this.look();
            await viewer.refresh([]);
        });
    }

    remove(viewer: Viewer): void {
        this.viewers.delete(viewer);
    }

    /** Looks at the folder in use and at one of the others, in turn: with thirty of them, all at once would keep the disk busy. */
    private beat(): void {
        const shown = [...this.viewers].filter(v => v.visible).flatMap(v => v.shown?.repo.worktrees ?? []);
        if (!shown.length) { return; }
        this.beats++;
        shown.filter(w => w.current).forEach(w => this.poke(w.path));
        this.poke(shown[this.beats % shown.length].path);
    }

    /** Something may have changed, in one folder or anywhere. Asks git soon. */
    poke(folder?: string): void {
        this.viewers.forEach(v => v.invalidate(folder));
        this.settling ??= setTimeout(() => {
            this.settling = undefined;
            this.inTurn(() => this.catchUp()).catch(() => { /* asked again with the next change */ });
        }, SETTLE);
    }

    /** What would happen, without doing it. */
    foresee(viewer: Viewer, op: Operation): Promise<Foreseen> {
        return this.inTurn(async () => {
            try {
                return { clashes: await this.performer(viewer).foresee(op) };
            } catch (error) {
                return { clashes: [], error: messageOf(error) };
            }
        });
    }

    /** Does a step, if everything it builds on is still where the person saw it. */
    async act(viewer: Viewer, op: Operation, saw: Seen): Promise<Done> {
        if (!(await this.agreed(viewer, op))) { return {}; }
        return this.inTurn(async () => {
            await this.catchUp();
            const { repo, refs } = viewer.shown!;
            const moved = this.movedSince(viewer, op, saw);
            if (moved) { return { error: `Nothing was done: ${this.whoMoved(moved)}` }; }
            // The graph only knows the branches it shows, but a list may offer any of them
            const planned = plan({ ...repo, branches: Object.fromEntries(refs.branches) }, op);
            if (typeof planned === 'string') { return { error: planned }; }
            try {
                const { entry, paused, leftBehind } = await this.performer(viewer).perform(op, planned);
                if (paused) {
                    this.paused = { ...paused, after: this.done.at(-1) };
                    await this.afterStep(await paused.record.finish(planned.title, planned.commands));
                    return { title: 'Stopped halfway: some files clash', stoppedIn: paused.folder };
                }
                if (entry) {
                    this.remember(entry);
                    await this.afterStep(entry);
                }
                const left = op.kind === 'switch' ? viewer.shown?.repo.stashes.find(s => s.branch === op.branch)?.id : undefined;
                return { title: planned.title, canUndo: !entry?.stuck, note: noteOn(leftBehind), left };
            } catch (error) {
                await this.afterStep();
                return { error: messageOf(error) };
            }
        });
    }

    /** Asks before a step that Undo can't take back completely. */
    private async agreed(viewer: Viewer, op: Operation): Promise<boolean> {
        if (op.kind === 'push') {
            const { local, remote, remoteRef } = viewer.shown!.refs.branches.get(op.branch) ?? {},
                target = op.upTo ?? local;
            if (!remote || !target || (await isIn(this.git, remote, target))) { return true; }
            const detail = 'Commits that are only there are lost for everyone who doesn’t have them. This can’t be undone.';
            return this.editor.confirm(`Replace ${remoteRef} with your version?`, detail, 'Force-Push');
        }
        return op.kind !== 'removeFolders' || this.mayRemove(op.folders);
    }

    /** Files that git ignores, such as `.env` or installed packages, can't be brought back when a folder goes. */
    private async mayRemove(folders: readonly string[]): Promise<boolean> {
        const ignored = (await Promise.all(folders.map(f => ignoredFiles(this.git.at(f)).catch(() => [])))).flat();
        if (!ignored.length) { return true; }
        const names = [...new Set(ignored)],
            some = names.slice(0, 3).join(', '),
            more = names.length > 3 ? ` and ${names.length - 3} more` : '';
        const what = folders.length > 1 ? count(folders.length, 'folder') : path.basename(folders[0]);
        return this.editor.confirm(
            `Remove ${what}?`,
            `Files that git ignores are deleted for good: ${some}${more}. Commits and other changes stay.`,
            'Remove',
        );
    }

    /** The name of something a step builds on that isn't where it was. */
    private movedSince(viewer: Viewer, op: Operation, saw: Seen): string | undefined {
        const { repo, refs } = viewer.shown!;
        const branch = Object.keys(saw.branches).find(name => {
            const was = saw.branches[name],
                now = refs.branches.get(name);
            return was.local !== now?.local || was.remote !== now?.remote;
        });
        const switched = usesHead(op) && (saw.head.id !== repo.head.id || saw.head.branch !== repo.head.branch);
        return branch ?? (switched ? (repo.head.branch ?? 'HEAD') : undefined);
    }

    /** Takes back the last step, or everything down to a given one. Steps that others did stay. */
    async undo(to?: number): Promise<Done> {
        const { paused } = this;
        if (paused && !to && paused.after === this.done.at(-1)) { return this.abort(paused.folder); }
        const target = this.done.find(s => s.happening.id === to) ?? this.done.at(-1);
        if (!target) { return { error: 'Nothing to undo' }; }
        const steps = this.done.slice(this.done.indexOf(target)).reverse();
        if (!(await this.mayRemove(steps.flatMap(s => foldersWithout(s.entry, 'before'))))) { return {}; }
        return this.inTurn(async () => {
            const taken: Entry[] = [];
            let error: string | undefined;
            for (const step of steps) {
                const { entry, happening } = step,
                    why = entry.stuck ?? (await this.travel(entry, 'before'));
                if (why) {
                    error = `Can’t undo “${entry.title}”: ${why}`;
                    break;
                }
                this.done = this.done.filter(s => s !== step);
                this.undone.push(step);
                this.happenings = this.happenings.filter(h => h !== happening);
                taken.push(reversed(entry));
            }
            await this.afterStep(...taken);
            return error ? { error } : { title: `Undone: ${target.entry.title}` };
        });
    }

    async redo(): Promise<Done> {
        const step = this.undone.at(-1);
        if (!step) { return { error: 'Nothing to redo' }; }
        if (!(await this.mayRemove(foldersWithout(step.entry, 'after')))) { return {}; }
        return this.inTurn(async () => {
            if (step !== this.undone.at(-1)) { return { error: 'Something else happened in the meantime' }; }
            const why = await this.travel(step.entry, 'after');
            if (why) {
                await this.afterStep();
                return { error: `Can’t redo “${step.entry.title}”: ${why}` };
            }
            this.undone.pop();
            this.done.push(step);
            this.happenings = [step.happening, ...this.happenings];
            await this.afterStep(step.entry);
            return { title: `Redone: ${step.entry.title}` };
        });
    }

    async fetch(folder: string): Promise<Done> {
        try {
            await this.editor.fetch(folder);
        } catch (error) {
            return { error: messageOf(error) };
        }
        return this.inTurn(async () => ({ title: (await this.catchUp()) ? undefined : 'Nothing new' }));
    }

    // Merges and rebases that wait for someone

    async conflict(folder: string): Promise<Conflict | undefined> {
        const worktree = this.worktree(folder);
        return worktree && readConflict(this.git.at(folder), worktree);
    }

    settle(folder: string, file: string, side?: Side): Promise<Done> {
        return this.whileStopped(folder, () => settle(this.git.at(folder), file, side));
    }

    /** Goes on with a stopped merge or rebase. */
    finish(folder: string): Promise<Done> {
        return this.whileStopped(folder, async kind => {
            const git = this.git.at(folder),
                open = await openFiles(git);
            if (open.length) { throw new Error(`${count(open.length, 'file')} ${open.length > 1 ? 'aren’t' : 'isn’t'} settled yet`); }
            await finish(git, kind);
        });
    }

    /** Gives up on a stopped merge or rebase, and goes back to where the step started. */
    async abort(folder: string): Promise<Done> {
        const settled = (await this.conflict(folder))?.files.some(f => f.settled || f.edited);
        if (
            settled &&
            !(await this.editor.confirm(
                'Give up on this?',
                'The files you settled so far go back to how they were. This can’t be undone.',
                'Give Up',
            ))
        ) {
            return {};
        }
        return this.whileStopped(folder, async kind => {
            await abort(this.git.at(folder), kind);
            const title = `Stopped the ${kind}`,
                { paused } = this;
            if (paused?.folder !== folder) { return { title: `${title}. Everything is as it was` }; }
            this.paused = undefined;
            const entry = await paused.record.finish(paused.plan.title, paused.plan.commands),
                why = await this.travel(entry, 'before');
            return why
                ? { title: `${title}, but couldn’t go all the way back: ${why}` }
                : { title: `${title}. Everything is as it was`, entry: reversed(entry) };
        });
    }

    private whileStopped(folder: string, work: (kind: StoppedKind) => Promise<{ title: string; entry?: Entry } | void>): Promise<Done> {
        return this.inTurn(async () => {
            const kind = this.worktree(folder)?.stopped?.kind;
            if (!kind) { return { error: 'Nothing is waiting there any more' }; }
            try {
                const given = await work(kind),
                    finished = await this.finishPaused(),
                    entry = finished?.entry ?? given?.entry;
                await this.afterStep(...(entry ? [entry] : []));
                return { title: given?.title ?? entry?.title, canUndo: !!finished, note: finished?.note };
            } catch (error) {
                await this.afterStep();
                return { error: messageOf(error) };
            }
        });
    }

    /** A step that had stopped becomes one that can be undone, once nothing waits in its folder any more. */
    private async finishPaused(): Promise<{ readonly entry: Entry; readonly note?: string } | undefined> {
        const { paused } = this;
        if (!paused || (existsSync(paused.folder) && (await readStopped(this.git.at(paused.folder))))) { return undefined; }
        this.paused = undefined;
        const leftBehind = await paused.complete(),
            entry = await paused.record.finish(paused.plan.title, paused.plan.commands);
        if (!entry.refs.size) { return undefined; }
        this.remember(entry);
        return { entry, note: noteOn(leftBehind) };
    }

    // What happened

    private remember(entry: Entry): void {
        const happening = this.happened(
            { title: entry.title, where: '', commits: [], commands: entry.commands, stuck: entry.stuck },
            false,
        );
        this.done = [...this.done, { happening, entry }].slice(-REMEMBERED);
        this.undone = [];
    }

    private happened(news: News, outside: boolean): Happening {
        const happening = { ...news, outside, id: ++lastId, time: Date.now() };
        this.happenings = [happening, ...this.happenings].slice(0, REMEMBERED);
        return happening;
    }

    /** Takes a step back or does it again. Returns why that isn't possible. */
    private async travel(entry: Entry, to: 'before' | 'after'): Promise<string | undefined> {
        try {
            await travel(this.git, entry, to);
            return undefined;
        } catch (error) {
            return messageOf(error);
        }
    }

    /** Shows the result of steps. Any folder may look different after one. */
    private async afterStep(...entries: Entry[]): Promise<void> {
        this.viewers.forEach(v => v.invalidate());
        await this.catchUp(...entries);
    }

    /** Asks git what is true now, and tells every graph. What `own` steps explain wasn't somebody else. Returns whether there was news. */
    private async catchUp(...own: Entry[]): Promise<boolean> {
        const finished = own.length ? undefined : await this.finishPaused(),
            now = await this.look();
        const before = this.seen && (finished ? [finished.entry] : own).reduce((seen, entry) => explain(seen, now, entry), this.seen);
        const { news, fetched } = before ? await whatHappened(this.git, before, now) : { news: [] };
        this.seen = now;
        const happenings = news.map(n => this.happened(n, true));
        // One graph that can't go on must not stop the others
        const viewers = [...this.viewers],
            results = await Promise.allSettled(viewers.map(v => v.refresh(happenings, fetched)));
        for (const viewer of viewers.filter((v, i) => results[i].status === 'rejected' && !existsSync(v.root))) {
            this.viewers.delete(viewer);
            viewer.lost();
        }
        const failed = results.find((r, i) => r.status === 'rejected' && this.viewers.has(viewers[i]));
        if (failed?.status === 'rejected') { throw failed.reason; }
        return news.length > 0;
    }

    private async look(): Promise<Outside> {
        const [refs, folders, stashes] = await Promise.all([readRefs(this.git, this.email), readFolders(this.git), listStashes(this.git)]);
        return { refs, folders, stashes: stashes.map(s => s.id) };
    }

    private whoMoved(name: string): string {
        const news = this.happenings.find(h => h.outside && h.branch === name);
        return `${news?.where || 'something'} changed ${name} in the meantime`;
    }

    // What the parts share

    /** Runs git for the repository as a whole, from a folder that exists: any of them can be removed. */
    private get git(): Git {
        const root = [this.opened.root, ...[...this.viewers].map(v => v.root)].find(folder => existsSync(folder));
        return root ? this.opened.at(root) : this.opened;
    }

    private worktree(folder: string) {
        return [...this.viewers].flatMap(v => v.shown?.repo.worktrees ?? []).find(w => w.path === folder);
    }

    private performer({ root, shown }: Viewer): Performer {
        return new Performer(this.git.at(root), shown!.repo, shown!.refs, this.editor);
    }

    /** Runs one thing at a time, so that nobody reads a repository that is half changed. */
    private inTurn<T>(work: () => Promise<T>): Promise<T> {
        const turn = this.queue.then(work);
        this.queue = turn.catch(() => { /* whoever asked is told */ });
        return turn;
    }
}

/** The folders that go when a step is taken back, or done again. */
function foldersWithout(entry: Entry, side: 'before' | 'after'): string[] {
    return [...entry.folders].filter(([, change]) => !change[side]).map(([folder]) => folder);
}

/** Says which branches should have come along with a step and didn't. */
function noteOn(leftBehind: readonly string[]): string | undefined {
    if (!leftBehind.length) { return undefined; }
    return `${leftBehind.join(' and ')} ${leftBehind.length > 1 ? 'stay' : 'stays'} on the old version`;
}

/** An earlier look at the repository, with what a step of the graph changed since filled in. */
function explain(before: Outside, now: Outside, own: Entry): Outside {
    const heads = { ...before.refs.heads },
        tags = { ...before.refs.tags };
    for (const [ref, { after }] of own.refs) {
        const isBranch = ref.startsWith(HEADS),
            name = ref.slice((isBranch ? HEADS : 'refs/tags/').length),
            all = isBranch ? heads : tags;
        // A tag may be an object of its own; the graph only knows the commit it leads to
        const to = isBranch ? after : after && now.refs.tags[name];
        if (to) {
            all[name] = to;
        } else {
            delete all[name];
        }
    }
    const folders = new Map(before.folders.map(f => [f.path, f]));
    for (const [folder, { after }] of own.folders) {
        const known = folders.get(folder) ?? now.folders.find(f => f.path === folder);
        if (after && known) {
            folders.set(folder, { ...known, branch: after.branch, head: after.head });
        } else {
            folders.delete(folder);
        }
    }
    const stashes = before.stashes.filter(id => !own.stashes.has(id));
    own.stashes.forEach(({ after }, id) => {
        if (after !== undefined) { stashes.push(id); }
    });
    // A push moves the remote's branches as git knows them here
    const remotes = own.stuck ? now.refs.remotes : before.refs.remotes;
    return { refs: { ...before.refs, heads, tags, remotes }, folders: [...folders.values()], stashes };
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
