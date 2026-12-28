import { count } from '../src/shared/model';
import { grownBranch, seenBy, type Operation } from '../src/shared/operations';
import type { Done, Requests } from '../src/shared/protocol';
import { ClashPanel } from './clash';
import type { Graph } from './graph';
import { showFetch } from './strips';

/** A step that takes longer than this says that it is still going on. */
const SLOW = 400;

/** Does things in the repository, and tells what came of them. */
export class Steps {
    readonly clash: ClashPanel;
    isFetching = false;
    /** The folder where a step stopped, or that someone pointed at. The graph may not show yet that something waits there. */
    private stoppedIn?: string;
    /** The folder whose conflicts are shown. */
    private shown?: string;

    constructor(private readonly graph: Graph) {
        const folder = () => this.shown!;
        this.clash = new ClashPanel(graph.page.clash, {
            settle: (file, side) => this.onConflict('settle', { folder: folder(), file, side }),
            finish: () => this.onConflict('finish', { folder: folder() }),
            abort: () => this.onConflict('abort', { folder: folder() }),
            openEditor: file => graph.open({ kind: 'merge', folder: folder(), file }),
        });
    }

    /** Does a step, and says why if it isn't possible. */
    async run(op: Operation): Promise<void> {
        const { error } = await this.do(op);
        if (error) { this.graph.notes.say({ text: error }); }
    }

    /** Does a step. Whoever asked says what went wrong. */
    async do(op: Operation): Promise<Done> {
        const { host, notes, repo } = this.graph,
            slow = window.setTimeout(() => notes.busy('Working…'), SLOW);
        try {
            const done = await host.ask('do', { op, saw: seenBy(repo, op) });
            if (!done.error) { this.finished(done, grownBranch(repo, op)); }
            return done;
        } catch (error) {
            return { error: String(error) };
        } finally {
            clearTimeout(slow);
            notes.hideBusy();
        }
    }

    /** Takes back the last step, or everything down to a given one. */
    async undo(to?: number): Promise<void> {
        this.graph.popups.closeAll();
        this.tell(await this.graph.host.ask('undo', { to }));
    }

    async redo(): Promise<void> {
        this.graph.popups.closeAll();
        this.tell(await this.graph.host.ask('redo', {}));
    }

    async fetch(): Promise<void> {
        if (this.isFetching) { return; }
        const { host, notes } = this.graph;
        this.showFetching(true);
        const { error, title }: Done = await host.ask('fetch', {}).catch(e => ({ error: String(e) }));
        this.showFetching(false);
        const said = error ?? (title && `${title} on ${this.graph.repo.remotes.join(' and ')}`);
        if (said) { notes.say({ text: said }); }
    }

    /** Shows the conflicts of the folder in use, or else of `folder` or the one where a step stopped. */
    async followClash(folder = this.stoppedIn): Promise<void> {
        const { graph } = this,
            { repo } = graph;
        this.stoppedIn = folder;
        const stopped = repo.worktrees.find(w => w.stopped && w.current) ?? repo.worktrees.find(w => w.stopped && w.path === folder);
        if (!stopped && this.shown === folder) { this.stoppedIn = undefined; }
        this.shown = stopped?.path;
        const conflict = stopped && (await graph.host.ask('conflict', { folder: stopped.path }));
        this.clash.show(repo, stopped, conflict, graph.colorOf);
        graph.camera.clamp(graph.layout);
        graph.redraw();
    }

    private showFetching(on: boolean): void {
        this.isFetching = on;
        showFetch(this.graph.page.fetch, this.graph.repo, on);
    }

    private tell(done: Done): void {
        if (done.error) {
            this.graph.notes.say({ text: done.error });
        } else {
            this.finished({ ...done, canUndo: false });
        }
    }

    /** Says what was done. `grown` is the branch that has something new at its end. */
    private finished({ title, canUndo, note, left, stoppedIn }: Done, grown?: string): void {
        const { graph } = this,
            { popups, notes, choices } = graph,
            stash = graph.state!.repo.stashes.find(s => s.id === left);
        popups.closeAll();
        graph.selected = [];
        graph.catchUp();
        this.followClash(stoppedIn);
        if (!title) { return; }
        if (grown) { graph.showEnd(grown); }
        const [back] = stash ? choices.check([choices.unstash(stash.id, false)]).items : [];
        notes.say({
            text: note ? `${title}. ${note}` : title,
            undo: canUndo,
            offer: stash &&
                back && {
                    label: `Bring back ${count(stash.files.length, 'file')}`,
                    run: () => popups.choose(back, { x: 0, y: 0 }),
                    preview: on => popups.preview(on ? back : undefined),
                },
        });
    }

    private async onConflict<K extends 'settle' | 'finish' | 'abort'>(what: K, ask: Requests[K]['ask']): Promise<void> {
        const done: Done = await this.graph.host.ask(what, ask);
        if (done.error) {
            this.graph.notes.say({ text: done.error });
        } else if (what !== 'settle') {
            this.finished(done, this.graph.repo.worktrees.find(w => w.path === ask.folder)?.branch);
        }
        await this.followClash();
    }
}
