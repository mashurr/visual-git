import { branchOf, changes, here, shortName, worktreeOf } from '../src/shared/model';
import { stashTitle } from '../src/shared/names';
import type { Dragged, DropTarget, Offers } from './choices';
import type { Spot } from './draw';
import type { Graph } from './graph';
import { MAIN_STRIP } from './strips';

/** How far the pointer has to move before a press becomes a drag. */
const STARTS = 5;
/** How long it has to rest over a lane before the choices open. Passing lanes would catch it on the way otherwise. */
const PAUSE = 170;
/** How close to a commit counts as on it. */
const NEAR = 15,
    NEAR_DRAGGING = 20;
const DOUBLE_CLICK = 450;
const HOVER_LANE = 280,
    HOVER_COMMIT = 180;
/** What the pointer never starts a gesture on. */
const CONTROLS = 'button,input,label,[data-open-folder],.choices,.menu,.panel,.clash-panel,.dock,.result,.note';

/** A press that may become a drag. */
interface Press {
    readonly x: number;
    readonly y: number;
    /** What is dragged, or missing if it can only be clicked. */
    readonly dragged?: Dragged | { readonly kind: 'box' } | { readonly kind: 'handle'; readonly end: 0 | 1 };
    readonly label?: string;
    readonly lane?: string;
    readonly click?: (event: PointerEvent) => void;
}

/** A drag that is under way. */
interface Drag extends Press {
    target?: DropTarget;
    offers?: Offers;
    /** Where the pointer entered the target; the choices open there. */
    entered: { x: number; y: number };
    /** Where it last moved, to notice when it rests. */
    rested: { x: number; y: number };
}

/** Turns the pointer and the keyboard into steps. */
export class Gestures {
    private press?: Press;
    private drag?: Drag;
    private pan?: { x: number; y: number; moved: boolean };
    private pause = 0;
    private laneTimer = 0;
    private cardTimer = 0;
    private hoveredLane?: string;
    private lastClick?: { readonly time: number; readonly x: number; readonly y: number };

    constructor(private readonly graph: Graph) {
        const { stage } = graph.page;
        stage.addEventListener('pointerdown', event => this.down(event));
        stage.addEventListener('pointermove', event => this.move(event));
        stage.addEventListener('pointerup', event => this.up(event, false));
        stage.addEventListener('pointercancel', event => this.up(event, true));
        stage.addEventListener('pointerleave', () => this.leave());
        // The button may be let go of where nobody can see it, such as on another screen
        stage.addEventListener('lostpointercapture', () => this.cancel());
        addEventListener('blur', () => this.cancel());
        stage.addEventListener('contextmenu', event => this.menu(event));
        stage.addEventListener('wheel', event => this.wheel(event), { passive: false });
        stage.addEventListener('click', event => this.click(event));
        stage.addEventListener('pointerover', event => this.over(event));
        stage.addEventListener('pointerout', event => {
            if (closest(event, '[data-step]')) { graph.popups.previewStep(undefined); }
        });
        document.addEventListener('pointerdown', event => {
            if (!closest(event, '.stage')) { graph.popups.closeAll(); }
        });
        addEventListener('keydown', event => this.key(event));
    }

    // Pressing

    private down(event: PointerEvent): void {
        if (event.button !== 0 || closest(event, CONTROLS)) { return; }
        const { graph } = this,
            [x, y] = this.point(event);
        graph.popups.menu.close();
        graph.page.card.hidden = true;
        clearTimeout(this.laneTimer);
        graph.focus(undefined);
        const start = closest(event, '[data-start],[data-older],[data-goto]');
        if (start) {
            graph.popups.closeAll();
            this.follow(start);
            return;
        }
        this.press = { ...this.pressOn(event, x, y), x, y };
        if (!this.press.click && !this.press.dragged) {
            this.press = undefined;
            this.pan = { x, y, moved: false };
        }
        graph.isHolding = true;
        graph.page.stage.setPointerCapture(event.pointerId);
    }

    /** A sign that leads somewhere: to the main branch, to older history, or to a lane's commits. */
    private follow(sign: HTMLElement): void {
        const { graph } = this,
            { start, older, goto } = sign.dataset;
        if (start !== undefined) {
            graph.showLane(graph.repo.mainline!, true);
        } else if (older) {
            graph.host.send({ type: 'choose', choice: { kind: 'older' } });
        } else if (goto !== undefined) {
            const last = graph.layout.commits.findLast(id => graph.layout.laneOf[id] === goto && graph.layout.status[id] !== 'old');
            if (last) { graph.camera.centre(graph.layout.places[last].t); }
        }
    }

    /** What is under a press, and what clicking or dragging it means. */
    private pressOn(event: PointerEvent, x: number, y: number): Omit<Press, 'x' | 'y'> {
        const { graph } = this,
            { repo, layout } = graph,
            find = (selector: string) => closest(event, selector)?.dataset;
        const handle = find('[data-handle]')?.handle,
            stash = find('[data-stash]')?.stash,
            files = find('[data-files]')?.files,
            lane = find('[data-lane]')?.lane,
            flag = find('[data-flag]')?.flag,
            run = find('[data-run]')?.run,
            square = find('[data-square]')?.square;
        if (handle) { return { dragged: { kind: 'handle', end: Number(handle) as 0 | 1 } }; }
        if (event.shiftKey && x > graph.camera.gutter && y < graph.height - graph.covered) {
            const spot = this.spotAt(x, y, NEAR);
            return {
                dragged: { kind: 'box' },
                click: () => {
                    if (spot) { graph.selectTo(spot.id); }
                },
            };
        }
        if (stash) {
            return {
                dragged: { kind: 'stash', stash },
                label: stashTitle(repo, stash),
                lane: repo.stashes.find(s => s.id === stash)?.branch,
                click: () => graph.popups.openStash(stash),
            };
        }
        if (files) {
            const folder = repo.worktrees.find(w => w.path === files)!;
            return {
                dragged: { kind: 'files', folder: files },
                label: `${changes(folder)} changed ${changes(folder) === 1 ? 'file' : 'files'}`,
                lane: folder.branch ?? '',
                click: () => (folder.current ? graph.popups.openFiles() : graph.popups.openFolder(files)),
            };
        }
        if (lane !== undefined) {
            return {
                dragged: lane ? { kind: 'branch', branch: lane } : undefined,
                label: shortName(lane),
                lane,
                click: () => graph.popups.openBranch(lane),
            };
        }
        if (flag) { return this.pressOnFlag(flag, event); }
        if (run) { return { click: () => graph.host.send({ type: 'choose', choice: { kind: 'unfold', commit: run } }) }; }
        const spot = y < graph.height - graph.covered ? this.spotAt(x, y, NEAR) : undefined;
        if (!spot) { return {}; }
        const { id } = spot,
            on = layout.laneOf[id],
            branch = repo.branches[on],
            several = graph.selected.length > 1 && graph.selected.includes(id);
        const isEnd = !several && !!branch && (branch.local ?? branch.remote) === id;
        const click = () => {
            if (square) {
                graph.popups.openSquare(square);
            } else {
                graph.select(graph.selected.length === 1 && graph.selected[0] === id ? [] : [id]);
            }
        };
        return isEnd
            ? { dragged: { kind: 'branch', branch: on, commit: id }, label: shortName(on), lane: on, click }
            : {
                  dragged: { kind: 'commits', commits: several ? graph.selected : [id] },
                  label: several ? `${graph.selected.length} commits` : repo.commits[id].subject,
                  lane: on,
                  click,
              };
    }

    private pressOnFlag(key: string, event: PointerEvent): Omit<Press, 'x' | 'y'> {
        const { graph } = this,
            { repo, layout } = graph,
            flag = Object.values(layout.flags)
                .flat()
                .find(f => f.key === key);
        if (!flag) { return {}; }
        const { kind, value, text } = flag,
            [x, y] = this.point(event);
        const menuOf = (tag: string) => () => graph.popups.openMenu(graph.choices.forTag(tag), x, y);
        switch (kind) {
            case 'head':
                return { dragged: { kind: 'head' }, label: 'HEAD', click: () => graph.popups.openBranch(repo.head.branch ?? '') };
            case 'folder':
                return {
                    dragged: { kind: 'folder', folder: value },
                    label: text,
                    lane: flag.lane,
                    click: () => graph.popups.openFolder(value),
                };
            case 'remote':
                return {
                    dragged: { kind: 'remote', branch: value },
                    label: text,
                    lane: value,
                    click: () => graph.popups.openBranch(value),
                };
            case 'tag':
                return { dragged: { kind: 'tag', tag: value }, label: value, click: menuOf(value) };
            case 'tags': {
                const tags = Object.keys(repo.tags).filter(t => repo.tags[t] === value);
                return {
                    click: () =>
                        graph.popups.openMenu(
                            tags.flatMap(tag =>
                                graph.choices.forTag(tag).filter(o => o.op?.kind === 'pushTag' || o.op?.kind === 'deleteTag'),
                            ),
                            x,
                            y,
                        ),
                };
            }
            case 'pin':
                return { dragged: { kind: 'pin' }, label: text, click: () => graph.select([value]) };
            case 'pins':
                return { click: () => graph.select([value]) };
        }
    }

    // Moving

    private move(event: PointerEvent): void {
        const { graph } = this,
            [x, y] = this.point(event);
        graph.lastMove = Date.now();
        if (event.buttons === 0) { this.cancel(); }
        if (this.pan) {
            const dx = x - this.pan.x,
                dy = y - this.pan.y;
            if (Math.hypot(dx, dy) > 3) { this.pan.moved = true; }
            if (this.pan.moved) {
                graph.page.stage.classList.add('panning');
                this.pan.x = x;
                this.pan.y = y;
                graph.camera.move(dx, dy);
                graph.camera.clamp(graph.layout);
            }
            return;
        }
        if (this.press && !this.drag && Math.hypot(x - this.press.x, y - this.press.y) > STARTS) { this.startDrag(this.press); }
        if (this.drag) {
            this.dragTo(this.drag, x, y);
        } else if (!this.press) {
            this.hover(event, x, y);
        }
    }

    private startDrag(press: Press): void {
        const { graph } = this,
            { dragged, lane, label } = press;
        if (!dragged || !graph.repo.head.id) { return; }
        this.drag = { ...press, entered: press, rested: press };
        graph.popups.box.close();
        graph.notes.hideResult();
        graph.page.stage.classList.add('dragging');
        if (dragged.kind !== 'commits' && dragged.kind !== 'handle') { graph.selected = []; }
        if (dragged.kind === 'box' || dragged.kind === 'handle') {
            graph.drag = { lanes: new Set() };
            return;
        }
        const { repo, layout } = graph,
            { mainline } = repo,
            open = layout.rows
                .map(r => r.name)
                .filter(
                    name => (dragged.kind === 'commits' && name === lane) || graph.choices.forDrop(dragged, { lane: name }).items.length,
                );
        const offersMain =
            !!mainline &&
            !layout.rows.some(r => r.name === mainline) &&
            lane !== mainline &&
            !['remote', 'tag', 'pin'].includes(dragged.kind);
        graph.drag = {
            lanes: new Set(open),
            files: dragged.kind === 'files' ? dragged.folder : undefined,
            offersStash: dragged.kind === 'files' || dragged.kind === 'stash',
            offersMain,
        };
        const { held } = graph.page;
        held.textContent = label ?? '';
        held.hidden = false;
        held.style.setProperty('--c', lane === undefined ? 'var(--muted)' : graph.colorOf(lane));
    }

    private dragTo(drag: Drag, x: number, y: number): void {
        const { graph } = this,
            { dragged } = drag,
            { held } = graph.page;
        if (dragged?.kind === 'box') {
            graph.selected = this.commitsIn(drag.x, drag.y, x, y);
            graph.drag = { lanes: new Set(), box: [drag.x, drag.y, x, y] };
            graph.redraw();
            return;
        }
        if (dragged?.kind === 'handle') {
            this.stretch(dragged.end, x);
            return;
        }
        held.hidden = false;
        held.style.left = `${x + 12}px`;
        held.style.top = `${y - 28}px`;
        // On the way to the choices, they stay open
        if (graph.popups.box.opened?.items.length && graph.popups.box.isNear(x, y, drag.entered.y)) {
            held.hidden = graph.popups.box.pickNear(x, y);
            return;
        }
        const target = this.targetAt(drag, x, y);
        if (sameTarget(target, drag.target)) {
            if (!graph.popups.box.isOpen && Math.hypot(x - drag.rested.x, y - drag.rested.y) > 3) { this.waitForPause(drag, x, y); }
            return;
        }
        drag.target = target;
        drag.offers = target && dragged && graph.choices.forDrop(dragged as Dragged, target);
        drag.entered = { x, y };
        graph.popups.box.close();
        const lane = typeof target === 'object' ? target.lane : undefined,
            overMain = lane !== undefined && !graph.layout.rows.some(r => r.name === lane);
        graph.drag = {
            ...graph.drag!,
            lane: overMain ? undefined : lane,
            commit: typeof target === 'object' ? target.commit : undefined,
            overStash: target === 'stash',
            overMain,
        };
        this.waitForPause(drag, x, y);
        graph.redraw();
    }

    /** Where something would be dropped. */
    private targetAt(drag: Drag, x: number, y: number): DropTarget | undefined {
        const { graph } = this,
            { layout, camera, height, covered } = graph,
            low = height - covered,
            held = drag.dragged?.kind === 'commits' ? drag.dragged.commits : [];
        if (graph.drag?.offersMain && y > low - MAIN_STRIP && y < low) { return { lane: graph.repo.mainline! }; }
        if (graph.drag?.offersStash && y > height - graph.shelfHeight) { return 'stash'; }
        const spot =
            x > camera.gutter
                ? this.spotAt(x, y, NEAR_DRAGGING, s => !s.run && !held.includes(s.id) && layout.status[s.id] !== 'old')
                : undefined;
        if (spot) { return { lane: layout.laneOf[spot.id], commit: spot.id }; }
        const at = camera.rowAt(y),
            row = layout.rows.find(r => at >= r.top && at < r.top + r.rows);
        if (!row) { return at >= layout.height && at < layout.height + 1.6 ? 'new' : undefined; }
        if (held.length && row.name === layout.laneOf[held[0]] && Math.abs(x - drag.x) > 26) {
            // Along its own lane, a commit goes after the one that is closest
            const others = layout.commits.filter(
                id =>
                    layout.laneOf[id] === row.name &&
                    layout.places[id].l === layout.places[held[0]].l &&
                    !held.includes(id) &&
                    !graph.repo.commits[id].run,
            );
            const distance = (id: string) => Math.abs(camera.left(layout.places[id].t) - x);
            const nearest = others.reduce<string | undefined>(
                (best, id) => (best === undefined || distance(id) < distance(best) ? id : best),
                undefined,
            );
            return { lane: row.name, commit: nearest };
        }
        return { lane: row.name };
    }

    /** Opens the choices once the pointer rests. */
    private waitForPause(drag: Drag, x: number, y: number): void {
        drag.rested = { x, y };
        clearTimeout(this.pause);
        this.pause = window.setTimeout(() => {
            const { graph } = this,
                { offers, target } = drag;
            if (this.drag !== drag || graph.popups.box.isOpen || !offers || (!offers.items.length && !offers.why)) { return; }
            graph.popups.box.open({
                ...offers,
                first: true,
                anchor: () => {
                    const [top, height] = this.extentOf(target);
                    return [Math.max(graph.camera.gutter + 8, drag.entered.x + 34), top, height - 4];
                },
            });
            graph.redraw();
        }, PAUSE);
    }

    /** The top and the height of a place to drop on. */
    private extentOf(target: DropTarget | undefined): [number, number] {
        const { camera, layout, height, covered, shelfHeight } = this.graph;
        if (target === 'stash') { return [height - shelfHeight, shelfHeight]; }
        const row = typeof target === 'object' ? layout.rows.find(r => r.name === target.lane) : { top: layout.height, rows: 1 };
        return row ? [camera.top(row.top), row.rows * camera.row] : [height - covered - MAIN_STRIP, MAIN_STRIP];
    }

    // Letting go

    /** Forgets a gesture that is under way. Nothing happens. */
    private cancel(): void {
        const { graph } = this;
        if (!this.press && !this.pan) { return; }
        clearTimeout(this.pause);
        this.press = this.drag = this.pan = undefined;
        graph.isHolding = false;
        graph.drag = undefined;
        graph.page.held.hidden = true;
        graph.page.stage.classList.remove('dragging', 'panning');
        graph.popups.box.close();
        graph.redraw();
    }

    private up(event: PointerEvent, cancelled: boolean): void {
        const { graph, press, drag, pan } = this,
            { page } = graph;
        clearTimeout(this.pause);
        this.press = this.drag = this.pan = undefined;
        graph.isHolding = false;
        graph.drag = undefined;
        page.stage.classList.remove('dragging', 'panning');
        page.held.hidden = true;
        if (pan) {
            if (!pan.moved && !cancelled) {
                graph.popups.closeAll();
                graph.select([]);
            }
        } else if (drag) {
            this.drop(drag, cancelled);
        } else if (press && !cancelled && !this.isDoubleClick(event)) {
            press.click?.(event);
        }
        graph.redraw();
    }

    private drop(drag: Drag, cancelled: boolean): void {
        const { graph } = this,
            { dragged } = drag,
            { box } = graph.popups;
        if (dragged?.kind === 'box' || dragged?.kind === 'handle') {
            graph.select(cancelled ? [] : graph.selected);
            return;
        }
        // Letting go without waiting for the choices takes the first one
        const offer = cancelled ? undefined : box.isOpen ? box.opened?.items[box.picked] : drag.offers?.items[0];
        const at = box.isOpen
            ? { x: graph.page.choices.offsetLeft, y: graph.page.choices.offsetTop }
            : { x: drag.rested.x + 14, y: drag.rested.y };
        if (offer) {
            graph.popups.choose(offer, at);
            return;
        }
        box.close();
        if (graph.selected.length) { graph.select(graph.selected); }
    }

    /** Timed by hand, because a redraw between two clicks replaces what was clicked. */
    private isDoubleClick(event: PointerEvent): boolean {
        const last = this.lastClick,
            { timeStamp: time, clientX: x, clientY: y } = event;
        this.lastClick = { time, x, y };
        if (!last || time - last.time > DOUBLE_CLICK || Math.hypot(x - last.x, y - last.y) > 6) { return false; }
        this.lastClick = undefined;
        return this.checkOut(event);
    }

    /** Double-click checks out a branch, a tag or a commit, and opens folders and submodules in their own tab. */
    private checkOut(event: PointerEvent): boolean {
        const { graph } = this,
            { repo, layout, choices } = graph,
            at = document.elementFromPoint(event.clientX, event.clientY);
        const data = (name: string) => at?.closest<HTMLElement>(`[data-${name}]`)?.dataset[name];
        const flag = Object.values(layout.flags)
                .flat()
                .find(f => f.key === data('flag')),
            spot = this.spotAt(...this.point(event), NEAR, s => !s.run),
            square = data('square');
        if (square) {
            const [path, { to }] = Object.entries(repo.commits[square].moves!)[0];
            graph.popups.closeAll();
            graph.open({ kind: 'submodule', path, commit: to });
            return true;
        }
        const tag = flag?.kind === 'tag' ? repo.tags[flag.value] : undefined,
            folder = flag?.kind === 'folder' ? repo.worktrees.find(w => w.path === flag.value) : undefined;
        const lane = data('lane') ?? (flag?.kind === 'remote' ? flag.value : undefined);
        const branch = lane ?? (spot && !tag ? this.branchAt(spot.id) : undefined),
            open = folder ?? worktreeOf(repo, branch),
            commit = tag ?? spot?.id;
        if (open && !open.current) {
            graph.popups.closeAll();
            graph.open({ kind: 'worktree', folder: open.path });
            return true;
        }
        const offer = branch
            ? choices.check([choices.checkOut(branch)]).items[0]
            : commit && choices.forCommits([commit]).find(o => o.op?.kind === 'look');
        if (!offer) { return false; }
        graph.popups.closeAll();
        graph.popups.choose(offer, { x: 0, y: 0 });
        return true;
    }

    /** The branch that ends at a commit. */
    private branchAt(id: string): string | undefined {
        const { repo, layout } = this.graph,
            drawn = branchOf(repo, layout.laneOf[id]);
        if (drawn && (drawn.local ?? drawn.remote) === id) { return drawn.name; }
        return repo.lanes.find(l => l.name && repo.branches[l.name]?.local === id)?.name;
    }

    // Selecting with a box or the handles

    /** The longest unbroken run in the box, because that is what git can squash, move or drop as one. */
    private commitsIn(x0: number, y0: number, x1: number, y1: number): readonly string[] {
        const { graph } = this,
            reach = graph.camera.dot,
            between = (a: number, v: number, b: number) => v > Math.min(a, b) - reach && v < Math.max(a, b) + reach;
        const inside = new Set(
            graph.spots
                .filter(s => !s.run && graph.layout.status[s.id] !== 'old' && between(x0, s.x, x1) && between(y0, s.y, y1))
                .map(s => s.id),
        );
        let best: readonly string[] = [];
        for (const id of inside) {
            const run = graph.runOf(id).filter(other => inside.has(other));
            run.forEach(other => inside.delete(other));
            if (run.length > best.length) { best = run; }
        }
        return best;
    }

    private stretch(end: 0 | 1, x: number): void {
        const { graph } = this,
            run = graph.runOf(graph.selected[0]),
            first = run.indexOf(graph.selected[0]),
            last = first + graph.selected.length - 1;
        const distances = run.map(id => Math.abs(graph.camera.left(graph.layout.places[id].t) - x)),
            at = distances.indexOf(Math.min(...distances));
        graph.selected = end ? run.slice(first, Math.max(first, at) + 1) : run.slice(Math.min(last, at), last + 1);
        graph.redraw();
    }

    // Hovering, scrolling, menus

    private hover(event: PointerEvent, x: number, y: number): void {
        const { graph } = this,
            lane = closest(event, 'button') ? undefined : closest(event, '[data-lane]')?.dataset.lane;
        if (lane !== this.hoveredLane) {
            this.hoveredLane = lane;
            clearTimeout(this.laneTimer);
            graph.focus(undefined);
            if (lane !== undefined) {
                this.laneTimer = window.setTimeout(() => {
                    if (graph.popups.box.isOpen || graph.popups.menu.isOpen) { return; }
                    graph.focus(lane);
                    graph.novelty.looked({ branch: lane });
                }, HOVER_LANE);
            }
        }
        const over = closest(event, '.lanes,.lanes-top,.tools,.choices,.menu,.panel,.dock,.shelf,.clash-panel,.note,.result,.more-lanes'),
            spot = over ? undefined : this.spotAt(x, y, NEAR);
        if (spot?.id !== graph.hovered) {
            graph.hover(spot);
            clearTimeout(this.cardTimer);
            if (spot && !graph.popups.box.isOpen) { this.cardTimer = window.setTimeout(() => graph.showCard(spot), HOVER_COMMIT); }
        }
        graph.page.svg.style.cursor = spot ? 'pointer' : '';
        graph.hoverStash(closest(event, '.shelf [data-stash]')?.dataset.stash);
    }

    private over(event: PointerEvent): void {
        const step = closest(event, '[data-step]')?.dataset.step;
        if (step !== undefined && !this.press) { this.graph.popups.previewStep(step); }
    }

    private leave(): void {
        if (this.press || this.pan) { return; }
        clearTimeout(this.laneTimer);
        clearTimeout(this.cardTimer);
        this.hoveredLane = undefined;
        this.graph.hover(undefined);
        this.graph.focus(undefined);
        this.graph.hoverStash(undefined);
    }

    /** Buttons in the graph. */
    private click(event: MouseEvent): void {
        const { graph } = this,
            data = (name: string, key: string) => closest(event, `[data-${name}]`)?.dataset[key],
            [x, y] = this.point(event);
        const folder = data('open-folder', 'openFolder'),
            step = data('step', 'step'),
            stashes = data('stashes', 'stashes');
        if (folder) {
            graph.popups.closeAll();
            graph.open({ kind: 'worktree', folder });
        } else if (step !== undefined) {
            graph.popups.nextStep(step, y - 10);
        } else if (stashes) {
            const found = graph.repo.stashes.filter(s => s.branch === stashes);
            if (found.length > 1) {
                graph.popups.openStashes(stashes);
            } else {
                graph.popups.openStash(found[0].id);
            }
        } else if (closest(event, '[data-all-stashes]')) {
            graph.popups.openStashes();
        } else if (closest(event, '[data-new]')) {
            graph.popups.choose(graph.choices.newBranch(graph.repo.head.id), { x, y: y - 10 });
        }
    }

    private menu(event: MouseEvent): void {
        if (closest(event, '.menu,.panel,.choices,.clash-panel')) { return; }
        event.preventDefault();
        const { graph } = this,
            { repo, choices } = graph,
            [x, y] = this.point(event),
            data = (name: string) => closest(event, `[data-${name}]`)?.dataset[name];
        this.press = this.drag = this.pan = undefined;
        graph.isHolding = false;
        graph.page.card.hidden = true;
        const lane = data('lane'),
            stash = data('stash'),
            files = data('files'),
            flag = Object.values(graph.layout.flags)
                .flat()
                .find(f => f.key === data('flag'));
        if (lane !== undefined) {
            graph.popups.openMenu(choices.forBranch(lane), x, y);
            return;
        }
        if (stash) {
            graph.popups.openMenu(choices.forStash(stash), x, y - 150);
            return;
        }
        if (files) {
            if (files === here(repo)?.path) {
                graph.popups.openFiles();
            } else {
                graph.popups.openFolder(files);
            }
            return;
        }
        if (flag?.kind === 'tag') {
            graph.popups.openMenu(choices.forTag(flag.value), x, y);
            return;
        }
        if (flag?.kind === 'folder') {
            graph.popups.openMenu(choices.forFolder(repo.worktrees.find(w => w.path === flag.value)!), x, y);
            return;
        }
        const spot = this.spotAt(x, y, NEAR, s => !s.run);
        if (spot) {
            const ids = graph.selected.includes(spot.id) ? graph.selected : [spot.id];
            graph.selected = ids;
            graph.popups.openMenu(choices.forCommits(ids), x + 4, y + 4);
            graph.redraw();
        }
    }

    private wheel(event: WheelEvent): void {
        const { graph } = this;
        if (!graph.layout || closest(event, '.menu,.panel,.clash-panel')) { return; }
        event.preventDefault();
        graph.page.card.hidden = true;
        const [x] = this.point(event),
            { deltaX, deltaY } = event;
        if (closest(event, '.lanes,.more-lanes') && !event.ctrlKey) {
            graph.camera.move(0, -deltaY);
        } else if (Math.abs(deltaX) > Math.abs(deltaY) || event.shiftKey) {
            graph.camera.move(-(deltaX || deltaY), 0);
        } else {
            graph.camera.zoomAround(Math.exp(-deltaY * (event.ctrlKey ? 0.01 : 0.0014)), Math.max(x, graph.camera.gutter));
        }
        graph.camera.clamp(graph.layout);
    }

    // The keyboard

    private key(event: KeyboardEvent): void {
        const { graph } = this;
        if (event.key === 'Escape') {
            this.cancel();
            graph.popups.closeAll();
            graph.select([]);
            return;
        }
        if (!graph.layout || closest(event, 'input') || event.ctrlKey || event.metaKey || event.altKey) { return; }
        const focused = document.activeElement as HTMLElement | null,
            zoom = { '+': 1.25, '=': 1.25, '-': 0.8 }[event.key];
        if (zoom) {
            graph.camera.zoomAround(zoom, graph.width / 2);
            graph.camera.clamp(graph.layout);
        } else if (event.key === 'Enter' || event.key === ' ') {
            if (this.activate(focused)) { event.preventDefault(); }
        } else if (focused?.closest('.choices') && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
            event.preventDefault();
            graph.popups.box.focusNext(event.key === 'ArrowLeft' ? -1 : 1);
        } else if (event.key.startsWith('Arrow') && !graph.popups.menu.isOpen && !graph.popups.shows('finder')) {
            event.preventDefault();
            this.walk(event.key, event.shiftKey);
        }
    }

    /** Does what a click on the focused thing does, and moves on to the choices that open. Buttons do that by themselves. */
    private activate(focused: HTMLElement | null): boolean {
        const { popups } = this.graph,
            folder = focused?.dataset.openFolder,
            stash = focused?.closest('.shelf') && focused.dataset.stash;
        const lane = focused?.classList.contains('name') ? focused.closest<HTMLElement>('[data-lane]')?.dataset.lane : undefined;
        if (focused instanceof HTMLButtonElement) { return false; }
        if (folder) {
            this.graph.open({ kind: 'worktree', folder });
            return true;
        }
        if (stash) {
            popups.openStash(stash);
        } else if (lane !== undefined) {
            popups.openBranch(lane);
        }
        if (!popups.box.isOpen) { return false; }
        popups.box.focus();
        return true;
    }

    /** The arrow keys go from commit to commit. With Shift, they make the selection longer or shorter. */
    private walk(key: string, stretch: boolean): void {
        const { graph } = this,
            { layout, repo, selected } = graph,
            back = key === 'ArrowLeft';
        const from = selected.length ? (back ? selected[0] : selected[selected.length - 1]) : repo.head.id,
            at = layout.places[from];
        if (!selected.length || !at) {
            if (layout.places[from]) { graph.select([from]); }
            return;
        }
        const sideways = back || key === 'ArrowRight';
        if (stretch && sideways) {
            const run = graph.runOf(from),
                first = run.indexOf(selected[0]),
                last = run.indexOf(selected[selected.length - 1]);
            graph.select(back ? run.slice(Math.max(0, first - 1), last + 1) : run.slice(first, last + 2));
            return;
        }
        const step = back || key === 'ArrowUp' ? -1 : 1,
            places = layout.commits
                .filter(id => !repo.commits[id].run)
                .map(id => ({ id, dt: layout.places[id].t - at.t, dl: layout.places[id].l - at.l }));
        const ahead = places.filter(({ dt, dl }) => (sideways ? dl === 0 && dt * step > 0 : dl * step > 0));
        const distance = ({ dt, dl }: (typeof places)[number]) => (sideways ? Math.abs(dt) : Math.abs(dl) * 1000 + Math.abs(dt));
        const [next] = ahead.sort((a, b) => distance(a) - distance(b));
        if (next) {
            graph.camera.show(layout.places[next.id].t);
            graph.select([next.id]);
        }
    }

    // Where things are

    private point(event: MouseEvent): [number, number] {
        const { left, top } = this.graph.page.stage.getBoundingClientRect();
        return [event.clientX - left, event.clientY - top];
    }

    /** The commit closest to a point, if one is near enough. */
    private spotAt(x: number, y: number, within: number, fits: (spot: Spot) => boolean = () => true): Spot | undefined {
        let best: Spot | undefined,
            closestYet = within;
        for (const spot of this.graph.spots) {
            const distance = Math.hypot(spot.x - x, spot.y - y);
            if (distance < closestYet && fits(spot)) {
                closestYet = distance;
                best = spot;
            }
        }
        return best;
    }
}

function closest(event: Event, selector: string): HTMLElement | undefined {
    return (event.target as Element | null)?.closest?.<HTMLElement>(selector) ?? undefined;
}

function sameTarget(a: DropTarget | undefined, b: DropTarget | undefined): boolean {
    return a === b || (typeof a === 'object' && typeof b === 'object' && a.lane === b.lane && a.commit === b.commit);
}
