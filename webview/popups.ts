import { changes, count, here, shortName } from '../src/shared/model';
import { stashTitle } from '../src/shared/names';
import type { Operation } from '../src/shared/operations';
import { plan } from '../src/shared/plan';
import type { Fetched, Foreseen, Listed } from '../src/shared/protocol';
import { ChoiceBox, Menu, place, Prompt, type Chooser, type Opened } from './box';
import { RULER } from './camera';
import type { Offer } from './choices';
import { describeBranch, describeFiles, describeMoves, describeSelection } from './describe';
import { ago } from './format';
import type { Graph } from './graph';
import { Finder, historyList, stashList } from './lists';
import { fill, html } from './markup';
import { clashOf, overlay, type Overlay } from './overlay';
import { SHELF } from './shelf';

/** How many choices a box shows before the rest goes behind a button. */
const OFFERED = 5;

type PanelKind = 'prompt' | 'finder' | 'history' | 'stashes';

/** Everything that opens over the graph: choices, menus, questions and lists. One at a time, and each shows what it would do. */
export class Popups implements Chooser {
    readonly box: ChoiceBox;
    readonly menu: Menu;
    readonly finder: Finder;
    /** What is shown in the graph for the choice that is pointed at. */
    previewed?: { readonly offer: Offer; readonly overlay: Overlay };
    /** What the last fetch brought. */
    fetched?: Fetched;
    private readonly prompt: Prompt;
    private readonly answers = new WeakMap<Offer, Foreseen>();
    private panel?: PanelKind;

    constructor(private readonly graph: Graph) {
        const { page, host, steps, colorOf } = graph;
        this.menu = new Menu(page.menu, this);
        this.box = new ChoiceBox(page.choices, this, (items, x, y) => this.openMenu(items, x, y));
        this.prompt = new Prompt(page.panel, () => this.closeAll());
        this.finder = new Finder(page.panel, colorOf, {
            toggle: (branch, show) => graph.showLane(branch, show),
            suggested: () => host.send({ type: 'choose', choice: { kind: 'suggested' } }),
            remove: branches => steps.run({ kind: 'delete', branches }),
        });
    }

    /** Whether someone is in the middle of choosing. Lists of what there is don't count. */
    get isChoosing(): boolean {
        return this.box.isOpen || this.menu.isOpen || this.panel === 'prompt' || this.panel === 'stashes';
    }

    shows(panel: PanelKind): boolean {
        return this.panel === panel;
    }

    closeAll(): void {
        this.box.close();
        this.menu.close();
        this.closePanel();
        this.graph.page.card.hidden = true;
        this.graph.hoveredStash = undefined;
        this.preview(undefined);
    }

    // Choosing

    async choose(offer: Offer, at: { readonly x: number; readonly y: number }): Promise<void> {
        const { graph } = this,
            { open, run, ask, op } = offer;
        if (ask) {
            this.closeAll();
            this.panel = 'prompt';
            this.preview(offer);
            this.prompt.open(
                offer,
                ask,
                at,
                made => this.preview({ ...offer, op: made, plan: this.planFor(made) }),
                async made => (await graph.steps.do(made)).error,
            );
            return;
        }
        const isPreviewed = this.previewed?.offer === offer;
        this.closeAll();
        if (op) {
            // Stays until the step is done, or the graph would jump back and forth
            if (isPreviewed) { this.preview(offer); }
            await graph.steps.run(op);
            if (this.previewed?.offer === offer) { this.preview(undefined); }
            return;
        }
        if (open) { graph.open(open); }
        if (run?.kind === 'copy') {
            graph.host.send({ type: 'copy', text: run.text });
            graph.notes.say({ text: 'Copied' });
        } else if (run) {
            graph.host.send({ type: 'choose', choice: run });
        }
    }

    preview(offer: Offer | undefined): void {
        const { layout, repo } = this.graph;
        if (offer?.plan && offer.op) {
            const answer = this.answers.get(offer),
                clash = answer?.clashes.length ? clashOf(repo, offer.op, answer.clashes.length) : undefined;
            this.previewed = { offer, overlay: overlay(layout, repo, offer.plan, clash) };
            if (!answer) { this.askAhead(offer, offer.op); }
        } else {
            this.previewed = undefined;
        }
        this.graph.redraw();
    }

    foreseen(offer: Offer): Foreseen | undefined {
        return this.answers.get(offer);
    }

    /** Asks git whether it would really go like that. */
    private async askAhead(offer: Offer, op: Operation): Promise<void> {
        const answer = await this.graph.host.ask('foresee', { op }).catch(() => undefined);
        if (!answer) { return; }
        this.answers.set(offer, answer);
        if (this.previewed?.offer === offer && (answer.clashes.length || answer.error)) {
            this.preview(offer);
            this.box.explainPicked();
        }
    }

    private planFor(op: Operation) {
        const planned = plan(this.graph.repo, op);
        return typeof planned === 'string' ? undefined : planned;
    }

    // What there is to do with something

    openMenu(items: readonly Offer[], x: number, y: number): void {
        this.box.close();
        this.closePanel();
        this.graph.notes.hideResult();
        this.menu.open(items, x, y);
    }

    openCommits(ids: readonly string[]): void {
        const { graph } = this,
            [first] = ids,
            idle = ids.length > 1 ? describeSelection(ids.length) : graph.describe(first);
        this.openBox(graph.choices.forCommits(ids), this.nextTo(first, graph.camera.dot + 8), idle);
        if (ids.length === 1) {
            graph.details.of(first, () => {
                if (graph.selected[0] === first) { this.box.say(graph.describe(first)); }
            });
        }
    }

    openBranch(name: string): void {
        const { graph } = this;
        graph.selected = [];
        this.openBox(graph.choices.forBranch(name), this.nextToLane(name), describeBranch(graph.repo, graph.layout, name));
    }

    /** Does what a lane's button says. If there is more than one way, it asks. */
    nextStep(name: string, y: number): void {
        const { graph } = this,
            offers = graph.lanes.stepOf(name)?.offers ?? [];
        if (offers.length === 1) {
            this.choose(offers[0], { x: graph.camera.gutter + 10, y });
        } else {
            this.closeAll();
            this.box.open({ items: offers, first: true, anchor: this.nextToLane(name) });
        }
    }

    /** Shows what a lane's button would do. */
    previewStep(name: string | undefined): void {
        const offers = name === undefined ? [] : (this.graph.lanes.stepOf(name)?.offers ?? []);
        if (!this.graph.isBusy && (offers.length === 1 || name === undefined)) { this.preview(offers[0]); }
    }

    openFolder(path: string): void {
        const { graph } = this,
            folder = graph.repo.worktrees.find(w => w.path === path);
        if (!folder) { return; }
        if (folder.stopped) {
            graph.steps.followClash(path);
            return;
        }
        graph.selected = [];
        const files = folder.changed.slice(0, 5).map(c => c.path.split('/').pop()),
            more = changes(folder) - files.length;
        const uncommitted = files.length
            ? `Uncommitted: ${files.join(', ')}${more > 0 ? ` and ${more} more` : ''}.`
            : 'No uncommitted changes.';
        this.openBox(
            graph.choices.forFolder(folder),
            this.nextTo(`folder:${path}`),
            html`<p><b>${folder.name}</b></p>
            <p class="quiet">Another folder of this repository, on ${shortName(folder.branch)}. ${uncommitted}</p>`,
        );
    }

    /** The files changed in the folder the graph shows. */
    openFiles(): void {
        const { graph } = this,
            folder = here(graph.repo)!;
        graph.selected = [];
        this.openBox(
            graph.choices.forFiles(),
            this.nextTo(`files:${folder.path}`),
            html`<p><b>${count(changes(folder), 'changed file')}, not committed yet</b></p>
            ${describeFiles(
                folder.changed.map(c => c.path),
                'change',
            )}<p class="quiet">Drag the pill to the stash, or to another branch to take them there.</p>`,
        );
    }

    openStash(id: string): void {
        const { graph } = this,
            { repo } = graph,
            stash = repo.stashes.find(s => s.id === id),
            spot = graph.shelf.spotOf(id);
        if (!stash) { return; }
        const clash = graph.choices.clashOf(id);
        this.closeAll();
        graph.selected = [];
        this.openBox(
            graph.choices.forStash(id),
            () => (spot ? [spot[0] - 50, spot[1] - 2, SHELF - 16] : [graph.camera.gutter + 20, 60, 0]),
            html`<p><b>${stashTitle(repo, id)}</b></p>
            <p class="quiet">Set aside ${ago(stash.time)} on ${shortName(stash.branch)}${!stash.message && ', without a name'}.${clash && html` <span class="careful">${clash}, so commit first or swap.</span>`}</p>
            ${describeFiles(stash.files, 'stashed')}`,
        );
        graph.hoveredStash = id;
    }

    /** The square on a commit: which submodules it moves, from where to where, and the way in. */
    async openSquare(id: string): Promise<void> {
        const { graph } = this,
            moves = await graph.host.ask('moves', { commit: id });
        const items = [...moves]
            .sort((a, b) => Number(b.ready) - Number(a.ready))
            .slice(0, 3)
            .map(({ path, ready, toId }): Offer =>
                ready
                    ? {
                          picture: 'submodule',
                          label: `Open ${shortName(path)}`,
                          say: 'Its own graph, in its own tab.',
                          open: { kind: 'submodule', path, commit: toId },
                      }
                    : { picture: 'pull', label: `Get ${shortName(path)}`, op: { kind: 'getSubmodules', paths: [path] } },
            );
        graph.selected = [id];
        graph.dock.show(moves.map(m => m.path));
        this.box.open({
            items,
            all: graph.choices.forCommits([id]),
            anchor: this.nextTo(id, graph.camera.dot + 8),
            idle: describeMoves(moves),
        });
        graph.redraw();
    }

    /** A box with the most likely choices, and a button for the rest. */
    private openBox(all: readonly Offer[], anchor: Opened['anchor'], idle: Opened['idle']): void {
        this.menu.close();
        this.closePanel();
        this.graph.notes.hideResult();
        this.graph.focus(undefined);
        this.box.open({ items: all.filter(o => o.picture).slice(0, OFFERED), all, idle, anchor });
    }

    /** Below something in the graph, wherever that goes. */
    private nextTo(key: string, around = 12): Opened['anchor'] {
        const { graph } = this;
        return () => {
            const place = graph.places[key] ?? graph.layout.places[key];
            if (!place) { return [graph.camera.gutter + 20, 60, 0]; }
            const [x, y] = graph.camera.point(place);
            return [x - around - 4, y - around, 2 * around + 20];
        };
    }

    private nextToLane(name: string): Opened['anchor'] {
        const { graph } = this;
        return () => {
            const { l, t } = graph.places[`lane:${name}`] ?? { l: graph.layout.height, t: 1 };
            return [graph.camera.gutter + 10, graph.camera.top(l), t * graph.camera.row - 4];
        };
    }

    // Lists

    openHistory(): void {
        const { graph } = this,
            { page, state, repo } = graph;
        if (this.panel !== 'history') { this.closeAll(); }
        this.panel = 'history';
        fill(page.panel, historyList(state!.history, state!.undone, repo.name));
        page.panel.hidden = false;
        place(page.panel, graph.width, RULER + 6);
    }

    async openFinder(filter?: 'fetched' | 'merged'): Promise<void> {
        const { graph } = this,
            branches = await graph.host.ask('branches', {});
        this.closeAll();
        this.panel = 'finder';
        this.finder.open(graph.repo, branches, this.fetched, filter);
        place(graph.page.panel, 8, RULER + 6);
    }

    openStashes(branch?: string): void {
        this.closeAll();
        const { graph } = this,
            { panel } = graph.page,
            low = graph.height - graph.covered;
        this.panel = 'stashes';
        fill(panel, stashList(graph.repo, graph.colorOf, branch));
        panel.classList.add('wide');
        panel.style.maxHeight = `${low - RULER - 16}px`;
        panel.hidden = false;
        place(panel, graph.camera.gutter + 8, low - panel.offsetHeight - 6);
        panel.querySelector<HTMLElement>('.branch')?.focus({ preventScroll: true });
    }

    /** Shows what changed in a list that is open. */
    async update(): Promise<void> {
        if (this.panel === 'history') { this.openHistory(); }
        if (this.panel !== 'finder') { return; }
        const branches: readonly Listed[] = await this.graph.host.ask('branches', {});
        if (this.panel === 'finder') { this.finder.update(this.graph.repo, branches); }
    }

    private closePanel(): void {
        const { panel } = this.graph.page;
        this.panel = undefined;
        panel.hidden = true;
        panel.classList.remove('wide');
        panel.style.maxHeight = '';
    }
}
