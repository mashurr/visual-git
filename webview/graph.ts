import { line, ownerOf, shortName, type Repo } from '../src/shared/model';
import type { Fetched, Happening, State, Target, ToView, ViewCommand } from '../src/shared/protocol';
import { place } from './box';
import { Camera, type Stage } from './camera';
import { Choices } from './choices';
import { Controls } from './controls';
import { describeCommit, describeOrigin, describeRun } from './describe';
import { DetailsCache } from './details';
import { Dock, submoduleOffers } from './dock';
import { draw, type Scene, type Spot } from './draw';
import { Host } from './host';
import { LaneList } from './lanes';
import { layOut, type Layout } from './layout';
import { fill, html, type Markup } from './markup';
import { Motion } from './motion';
import { Notes } from './notes';
import { Novelty } from './novelty';
import { keepOrder } from './order';
import type { Overlay } from './overlay';
import type { Page } from './page';
import { Popups } from './popups';
import { SHELF, Shelf } from './shelf';
import { Steps } from './steps';
import { showFetch, showTitle } from './strips';

/** Lanes only change places when the pointer has rested this long, and not more often than this. */
const RESTED = 1200,
    BETWEEN = 2500;
/** How long a branch stays lit up after the graph went to it. */
const LIT = 1100;
/** Room to the right of where a preview ends. */
const AFTER_PREVIEW = 175;

/** What is being dragged, as far as drawing goes. */
export type DragView = NonNullable<Scene['drag']> & {
    /** Whether it can be dropped on the stash, or on the main branch while that isn't in the graph. */
    readonly offersStash?: boolean;
    readonly offersMain?: boolean;
    readonly overStash?: boolean;
    readonly overMain?: boolean;
};

/** What the extension said while someone was busy. */
interface Waiting {
    readonly state: State;
    readonly news: readonly Happening[];
    readonly fetched?: Fetched;
    readonly changes: number;
}

/** The graph: brings what the extension says and what someone does together in one picture. */
export class Graph implements Stage {
    readonly host: Host;
    readonly camera: Camera;
    readonly notes: Notes;
    readonly novelty: Novelty;
    readonly details: DetailsCache;
    readonly lanes: LaneList;
    readonly shelf: Shelf;
    readonly dock: Dock;
    readonly steps: Steps;
    readonly popups: Popups;
    state?: State;
    repo!: Repo;
    layout!: Layout;
    choices!: Choices;
    selected: readonly string[] = [];
    hovered?: string;
    hoveredStash?: string;
    /** Set while something is dragged. */
    drag?: DragView;
    /** Whether a gesture is under way. */
    isHolding = false;
    /** Where the commits are on the screen. */
    spots: readonly Spot[] = [];
    /** When the pointer last moved. */
    lastMove = 0;
    private readonly controls: Controls;
    private readonly motion: Motion;
    private readonly still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    private waiting?: Waiting;
    private early?: ViewCommand;
    /** A branch to go to as soon as it is in the graph. */
    private goingTo?: string;
    private focused?: string;
    private ordered = 0;
    private shelfOpen = 0;
    /** How wide the names of the lanes are drawn. */
    private gutter = 0;
    private frame = 0;

    constructor(readonly page: Page) {
        const changed = () => this.redraw();
        this.host = new Host(message => this.receive(message));
        this.camera = new Camera(this, changed, this.still);
        this.motion = new Motion(changed, this.still);
        this.novelty = new Novelty(changed);
        this.details = new DetailsCache(this.host);
        this.lanes = new LaneList(page.lanes, page.lanesTop, page.below, page.above);
        this.shelf = new Shelf(page.shelf);
        this.notes = new Notes(page.result, page.note, page.wait, page.spoken, () => this.repo.name, {
            undo: () => this.steps.undo(),
            show: happening => this.showHappening(happening),
            showFetched: () => this.popups.openFinder('fetched'),
            showHistory: () => this.popups.openHistory(),
        });
        this.steps = new Steps(this);
        this.popups = new Popups(this);
        this.dock = new Dock(page.dock, {
            run: offer => this.popups.choose(offer, { x: this.camera.gutter, y: this.height / 2 }),
            menu: (submodule, x, y) => this.popups.openMenu(submoduleOffers(submodule), x, y),
            open: path => this.open({ kind: 'submodule', path }),
            close: () => {
                this.dock.show([]);
                this.select([]);
            },
            changed,
        });
        this.controls = new Controls(this);
        setInterval(() => this.settle(), 200);
    }

    // The stage

    get width(): number {
        return this.page.stage.clientWidth;
    }

    get height(): number {
        return this.page.stage.clientHeight;
    }

    get toolsLeft(): number {
        return this.page.tools.offsetLeft;
    }

    get covered(): number {
        const { clash } = this.steps;
        return clash.isOpen ? clash.height : this.shelfHeight + (this.repo ? this.dock.height(this.repo, this) : 0);
    }

    get shelfHeight(): number {
        return this.steps.clash.isOpen ? 0 : this.shelfOpen * SHELF;
    }

    /** Where everything is right now, which may be on its way. */
    get places(): Motion['places'] {
        return this.motion.places;
    }

    /** The color of a branch, the same in every tab. */
    readonly colorOf = (lane: string): string => `var(--lane-${this.state?.colors[lane] ?? 0})`;

    /** While someone is choosing or dragging, nothing changes under their hands. */
    get isBusy(): boolean {
        return this.isHolding || this.popups.isChoosing;
    }

    // What the extension says

    private receive(message: Exclude<ToView, { type: 'answer' }>): void {
        switch (message.type) {
            case 'state':
                this.hold(message);
                break;
            case 'visible':
                this.novelty.visible = true;
                this.notes.back();
                this.redraw();
                break;
            case 'command':
                // A tab that was opened for something, such as a commit, has to know its repository first
                if (this.repo) {
                    this.controls.run(message.command);
                } else {
                    this.early = message.command;
                }
        }
    }

    /** Takes a new state, now or as soon as nobody is busy any more. */
    private hold({ state, news, fetched }: Extract<ToView, { type: 'state' }>): void {
        const { waiting } = this;
        this.waiting = {
            state,
            news: [...(waiting?.news ?? []), ...news],
            fetched: fetched ?? waiting?.fetched,
            changes: (waiting?.changes ?? 0) + (news.length || 1),
        };
        if (this.isBusy && news.length) { this.notes.hold(this.waiting.changes); }
        this.catchUp();
    }

    /** Shows what was held back, unless someone is still busy. */
    catchUp(): void {
        if (this.waiting && !this.isBusy) { this.take(this.waiting); }
    }

    private take({ state, news, fetched }: Waiting): void {
        const { repo: before, layout: old, camera, popups } = this;
        const sawTheEnd = old && camera.left(old.width) < this.width - 60,
            preview = popups.previewed?.overlay;
        this.waiting = undefined;
        this.notes.hold(0);
        this.state = state;
        this.repo = { ...state.repo, lanes: keepOrder(state.repo, before) };
        popups.previewed = undefined;
        popups.fetched = fetched ?? popups.fetched;
        news.forEach(n => this.novelty.add(n));
        this.arrange(preview);
        if (!this.selected.every(id => this.layout.places[id] && !this.repo.commits[id].run)) { this.selected = []; }
        if (!before) {
            camera.startAt(this.layout, this.layout.rows[0]);
        } else if (this.goingTo && this.repo.lanes.some(l => l.name === this.goingTo)) {
            this.goTo(this.goingTo);
            this.goingTo = undefined;
        } else if (before.head.branch !== this.repo.head.branch) {
            this.goTo(this.repo.head.branch ?? '');
        } else if (news.length && sawTheEnd && !this.page.stage.matches(':hover')) {
            camera.show(this.layout.width);
        }
        this.notes.tell(news, this.novelty.visible);
        if (this.early) { this.controls.run(this.early); }
        this.early = undefined;
        popups.update();
        this.steps.followClash();
    }

    /** Lays the graph out again. The commit you're on stays where it is on the screen while others come and go. */
    private arrange(preview?: Overlay): void {
        const { page, repo, camera } = this,
            old = this.layout as Layout | undefined;
        this.layout = layOut(repo);
        this.choices = new Choices(repo, this.layout);
        const inSight = (id: string) => {
            const place = old?.places[id],
                x = place ? camera.left(place.t) : 0;
            return x > camera.gutter && x < this.width && !!this.layout.places[id];
        };
        const anchor = inSight(repo.head.id) ? repo.head.id : old?.commits.findLast(inSight);
        const shift = anchor && old ? this.layout.places[anchor].t - old.places[anchor].t : 0;
        camera.shiftColumns(shift);
        if (old) {
            this.motion.go(this.layout, repo, shift, preview);
        } else {
            this.motion.jump(this.layout);
        }
        this.widenGutter();
        this.lanes.show(repo, this.choices, this.colorOf);
        showTitle(page.title, repo);
        showFetch(page.fetch, repo, this.steps.isFetching);
        camera.clamp(this.layout);
        this.redraw();
    }

    /** Puts lanes in their new order, latest change first, once the pointer rests. */
    private settle(): void {
        this.catchUp();
        if (this.isBusy || !this.state) { return; }
        const now = Date.now(),
            wanted = this.state.repo.lanes,
            names = (lanes: Repo['lanes']) => lanes.map(l => l.name).join();
        const resting = !this.page.stage.matches(':hover') || now - this.lastMove > RESTED;
        if (!resting || now - this.ordered < BETWEEN || names(wanted) === names(this.repo.lanes)) { return; }
        this.ordered = now;
        this.repo = { ...this.repo, lanes: wanted };
        this.arrange();
    }

    // Going somewhere

    open(target: Target): void {
        this.host.send({ type: 'open', target });
    }

    /** Goes to where something happened. */
    showHappening(happening: Happening): void {
        const { branch, commits } = happening;
        this.popups.closeAll();
        if (!branch) { return; }
        this.novelty.add(happening);
        this.showBranch(branch, commits.at(-1));
    }

    /** Goes to a branch, and brings it into the graph if it isn't there. */
    showBranch(branch: string, commit?: string): void {
        if (this.repo.lanes.some(l => l.name === branch)) {
            this.goTo(branch, commit);
        } else {
            this.showLane(branch, true);
        }
    }

    /** Brings a branch into the graph, or takes it out. */
    showLane(branch: string, show: boolean): void {
        this.host.send({ type: 'choose', choice: { kind: show ? 'show' : 'hide', branch } });
        this.goingTo = show ? branch : undefined;
    }

    /** Scrolls to a branch, and lights it up for a moment. */
    private goTo(name: string, commit?: string): void {
        const { layout, camera } = this,
            row = layout.rows.find(r => r.name === name);
        if (!row) { return; }
        const last = layout.places[commit ?? layout.commits.findLast(id => layout.laneOf[id] === name) ?? ''];
        camera.show(last?.t, row);
        this.focus(name);
        setTimeout(() => {
            if (this.focused === name) { this.focus(undefined); }
        }, LIT);
    }

    /** Moves over to the end of a branch, if a step has just added something there that is out of sight. */
    showEnd(name: string): void {
        const { layout, camera, repo } = this,
            stopped = repo.worktrees.find(w => w.stopped && w.branch === name);
        const end = layout.places[stopped ? `files:${stopped.path}` : (repo.branches[name]?.local ?? '')];
        if (end) {
            camera.show(
                end.t,
                layout.rows.find(r => r.name === name),
            );
        }
    }

    /** Leaves one branch bright, and dims the others. */
    focus(name: string | undefined): void {
        this.focused = name;
        this.redraw();
    }

    // Selecting and hovering

    select(ids: readonly string[]): void {
        this.popups.box.close();
        this.selected = ids;
        if (ids.length) {
            const { subject, author } = this.repo.commits[ids[0]];
            this.page.spoken.textContent = ids.length > 1 ? `${ids.length} commits selected` : `${subject}, ${author}`;
            this.popups.openCommits(ids);
        }
        this.redraw();
    }

    /** Makes the selection reach a commit, if it is on the same run. */
    selectTo(id: string): void {
        const run = this.selected.length ? this.runOf(this.selected[0]) : [],
            to = run.indexOf(id);
        if (to < 0) {
            this.select([id]);
            return;
        }
        const first = run.indexOf(this.selected[0]),
            last = first + this.selected.length - 1;
        this.select(run.slice(Math.min(first, to), Math.max(last, to) + 1));
    }

    /** The unbroken run of a branch around a commit: what git can squash, move or drop as one. */
    runOf(id: string): readonly string[] {
        const { repo, layout } = this,
            owner = ownerOf(repo, id, layout.laneOf[id]);
        const home = layout.places[id];
        if (!owner || !home) { return [id]; }
        const own = line(repo.commits, repo.branches[owner].local),
            at = own.indexOf(id);
        const fits = (other: string | undefined) =>
            !!other && !repo.commits[other].run && layout.laneOf[other] === layout.laneOf[id] && layout.places[other]?.l === home.l;
        let first = at,
            last = at;
        while (fits(own[first - 1])) { first--; }
        while (fits(own[last + 1])) { last++; }
        return own.slice(first, last + 1);
    }

    describe(id: string): Markup {
        return describeCommit(this.repo, this.layout, id, this.details.get(id));
    }

    hover(spot: Spot | undefined): void {
        if (spot?.id === this.hovered) { return; }
        this.hovered = spot?.id;
        this.page.card.hidden = true;
        this.redraw();
    }

    hoverStash(id: string | undefined): void {
        if (id === this.hoveredStash || this.popups.box.isOpen) { return; }
        this.hoveredStash = id;
        this.redraw();
    }

    /** A small card about the commit under the pointer. */
    showCard({ id, x, y, run }: Spot): void {
        if (this.isBusy || this.hovered !== id) { return; }
        const { card } = this.page,
            news = this.novelty.of(id);
        this.novelty.looked({ commit: id });
        const show = () => {
            fill(card, run ? describeRun(this.repo, id) : html`${this.describe(id)}${news && describeOrigin(this.repo, news)}`);
            card.hidden = false;
            const fitsBelow = y + 30 + card.offsetHeight < this.height;
            place(card, x + 14, fitsBelow ? y + 26 : y - card.offsetHeight - 30);
        };
        show();
        if (!run) {
            this.details.of(id, () => {
                if (this.hovered === id && !card.hidden) { show(); }
            });
        }
    }

    // Drawing

    /** Draws the graph again with the next frame. */
    redraw(): void {
        if (this.frame || !this.repo) { return; }
        this.frame = requestAnimationFrame(() => {
            this.frame = 0;
            this.paint();
        });
    }

    private paint(): void {
        const { page, repo, layout, camera, drag, popups, shelf, dock, steps, selected, colorOf } = this,
            overlay = popups.previewed?.overlay;
        this.widenGutter();
        if (!selected.length && !dock.showsAll) { dock.show([]); }
        this.slideShelf(!!(repo.stashes.length || drag?.offersStash || overlay?.stashed.length));
        this.lookAside(overlay);
        shelf.show(repo, colorOf, steps.clash.isOpen ? 0 : this.shelfOpen, this.width, overlay, {
            offered: !!drag?.offersStash,
            over: !!drag?.overStash,
        });
        dock.draw(repo, layout, camera, this, this.shelfHeight, selected[0]);
        const { svg, spots } = draw(this.scene(overlay));
        fill(page.svg, svg);
        this.spots = spots;
        this.lanes.move(repo, this.places, camera, this, { hit: drag?.lane, open: drag?.lanes, target: overlay?.switchedTo });
        popups.box.move();
        this.notes.move(this.covered);
        this.showMainStrip();
        this.showHint(camera.top(layout.height + (overlay?.rows.length ?? 0)));
        page.levels.querySelectorAll('button').forEach((button, i) => button.setAttribute('aria-pressed', String(i === camera.level)));
    }

    private scene(overlay: Overlay | undefined): Scene {
        const { repo, layout, camera, colorOf, drag, places, hovered, focused, shelf, popups, novelty } = this;
        const selected = this.steps.clash.isOpen ? [] : this.selected,
            run = selected.length ? this.runOf(selected[0]) : [];
        const stash = repo.stashes.find(s => s.id === this.hoveredStash),
            at = stash ? shelf.spotOf(stash.id) : undefined;
        const op = popups.previewed?.offer.op,
            taken = [...(overlay?.unstashed ?? [])][0] ?? (op?.kind === 'unstash' ? op.stash : undefined);
        return {
            repo,
            layout,
            camera,
            places,
            drag,
            overlay,
            selected,
            hovered,
            focused,
            stage: this,
            color: colorOf,
            grows: [run[0] !== selected[0], run.at(-1) !== selected.at(-1)],
            stash: stash && at && { base: stash.base, at },
            newness: (key, inSight) => novelty.newness(key, inSight),
            shelf: {
                added: overlay?.stashed.length ? shelf.spotOf(overlay.stashed[0].id) : undefined,
                removed: taken ? shelf.spotOf(taken) : undefined,
            },
        };
    }

    /** The shelf slides in when there is something to put on it. */
    private slideShelf(open: boolean): void {
        const left = Number(open) - this.shelfOpen;
        this.shelfOpen = this.still || Math.abs(left) < 0.01 ? Number(open) : this.shelfOpen + left * 0.3;
        if (left) { this.redraw(); }
    }

    /** Gives the names of the lanes as much room as there is in a window of this size. */
    private widenGutter(): void {
        const { gutter } = this.camera,
            { stage } = this.page;
        if (gutter === this.gutter) { return; }
        this.gutter = gutter;
        stage.style.setProperty('--gutter', `${gutter}px`);
        stage.classList.toggle('narrow', gutter < 200);
        this.lanes.fit();
    }

    /** Moves over just enough to show where a preview ends, on either side. */
    private lookAside(overlay: Overlay | undefined): void {
        const { camera, width, drag } = this;
        const places = overlay
            ? [...Object.values(overlay.places), ...overlay.pills.map(p => p.place), overlay.clash?.place].filter(p => p !== undefined)
            : [];
        let wanted = 0;
        // Not while someone aims at a commit, or it would move away
        if (places.length && !(drag?.commit && !this.popups.box.isOpen)) {
            const end = camera.left(Math.max(...places.map(p => p.t))) - camera.aside;
            if (end > width - AFTER_PREVIEW) {
                wanted = width - AFTER_PREVIEW - end;
            } else if (end < camera.gutter + 60) {
                wanted = camera.gutter + Math.min((width - camera.gutter) / 2, 260) - end;
            }
        }
        const left = wanted - camera.aside;
        camera.aside = this.still || Math.abs(left) < 0.5 ? wanted : camera.aside + left * 0.2;
        if (left) { this.redraw(); }
    }

    /** The main branch isn't in the graph, but things can be dropped on it. */
    private showMainStrip(): void {
        const {
            page: { main },
            drag,
            repo,
        } = this;
        main.hidden = !drag?.offersMain;
        if (main.hidden) { return; }
        fill(main, html`<b>${shortName(repo.mainline)}</b><span>Drop here</span>`);
        main.style.bottom = `${this.covered}px`;
        main.style.setProperty('--c', this.colorOf(repo.mainline ?? ''));
        main.classList.toggle('over', !!drag?.overMain);
    }

    /** One line below the lanes about what can be done here, as long as there is room. */
    private showHint(top: number): void {
        const { hint } = this.page;
        hint.style.top = `${top + 9}px`;
        hint.hidden =
            this.popups.box.isOpen || this.selected.length > 0 || this.steps.clash.isOpen || top + 40 > this.height - this.covered;
    }
}
