import { here } from '../src/shared/model';
import type { ViewCommand } from '../src/shared/protocol';
import { RULER } from './camera';
import { clamp } from './format';
import type { Graph } from './graph';
import type { Offer } from './choices';
import { SHELF } from './shelf';
import { showFetch } from './strips';

/** The height of a lane in the overview, and how many lanes there are at least and at most. */
const LANE = 48,
    FEWEST = 3,
    MOST = 12;

/** Connects the buttons around the graph, and those of the editor, with what they do. */
export class Controls {
    constructor(private readonly graph: Graph) {
        this.panels();
        this.titleStrip();
        this.tools();
        this.window();
    }

    /** Does what a button or a key of the editor asks for. */
    run(command: ViewCommand): void {
        const { graph } = this,
            { popups, steps, dock, layout } = graph;
        const field = document.activeElement,
            typing = field instanceof HTMLInputElement && field.type === 'text';
        switch (command.kind) {
            case 'undo':
                if (typing) {
                    document.execCommand('undo');
                } else {
                    steps.undo();
                }
                break;
            case 'redo':
                if (typing) {
                    document.execCommand('redo');
                } else {
                    steps.redo();
                }
                break;
            case 'history':
                if (popups.shows('history')) {
                    popups.closeAll();
                } else {
                    popups.openHistory();
                }
                break;
            case 'branches':
                popups.openFinder();
                break;
            case 'cleanUp':
                popups.openFinder('merged');
                break;
            case 'submodules':
                popups.closeAll();
                graph.selected = [];
                dock.show(dock.showsAll ? [] : undefined);
                graph.redraw();
                break;
            case 'do':
                steps.run(command.op);
                break;
            case 'select':
                if (layout.places[command.commit]) {
                    graph.camera.centre(layout.places[command.commit].t);
                    graph.select([command.commit]);
                }
                break;
            case 'showBranch':
                graph.showBranch(command.branch);
                break;
            case 'showStash':
                popups.openStash(command.stash);
        }
    }

    private panels(): void {
        const { graph } = this,
            { page, popups, steps } = graph;
        page.panel.addEventListener('click', event => {
            const data = (name: string) => closest(event, `[data-${name}]`)?.getAttribute(`data-${name}`);
            const undoTo = data('undo-to'),
                happened = data('happening'),
                stash = data('stash');
            if (popups.shows('finder')) {
                popups.finder.click(event.target as Element);
            } else if (undoTo) {
                steps.undo(Number(undoTo));
            } else if (happened) {
                const happening = graph.state!.history.find(h => h.id === Number(happened));
                if (happening) { graph.showHappening(happening); }
            } else if (stash) {
                popups.openStash(stash);
            }
        });
        page.panel.addEventListener('pointerover', event => {
            if (popups.shows('stashes')) { graph.hoverStash(closest(event, '[data-stash]')?.dataset.stash); }
        });
        page.choices.addEventListener('click', event => {
            const change = closest(event, '[data-change]')?.dataset.change,
                stashed = closest(event, '[data-stashed]')?.dataset.stashed;
            const op = popups.box.opened?.items.find(o => o.op && 'stash' in o.op)?.op;
            if (change) { graph.open({ kind: 'change', folder: here(graph.repo)!.path, file: change }); }
            if (stashed && op && 'stash' in op) { graph.open({ kind: 'stashed', stash: op.stash, file: stashed }); }
        });
    }

    private titleStrip(): void {
        const { graph } = this,
            { page, popups } = graph;
        const useHead = (): Offer | undefined =>
            graph.choices.check([{ picture: 'pin', label: 'Use HEAD', op: { kind: 'pin', commit: graph.repo.head.id } }]).items[0];
        page.title.addEventListener('pointerover', event => {
            if (closest(event, '[data-use]')) { popups.preview(useHead()); }
        });
        page.title.addEventListener('pointerout', () => {
            if (!graph.isBusy) { popups.preview(undefined); }
        });
        page.title.addEventListener('click', event => {
            const offer = closest(event, '[data-use]') && useHead();
            if (offer) {
                popups.choose(offer, { x: 0, y: 0 });
            } else if (closest(event, '[data-outer]')) {
                graph.open({ kind: 'outer' });
            }
        });
    }

    private tools(): void {
        const { graph } = this,
            { page, popups, steps, camera } = graph;
        page.fetch.addEventListener('click', () => steps.fetch());
        setInterval(() => {
            if (graph.repo) { showFetch(page.fetch, graph.repo, steps.isFetching); }
        }, 20_000);
        page.levels.addEventListener('click', event => {
            const level = closest(event, '[data-level]')?.dataset.level,
                head = graph.layout.places[graph.repo.head.id];
            popups.closeAll();
            if (level) {
                camera.zoomTo(
                    Number(level) as 0 | 1 | 2,
                    head ? clamp(camera.gutter + 100, camera.left(head.t), graph.width - 100) : graph.width / 2,
                );
            }
        });
        page.lanesTop.addEventListener('click', () => {
            if (popups.shows('finder')) {
                popups.closeAll();
            } else {
                popups.openFinder();
            }
        });
        page.above.addEventListener('click', () => this.scroll(0.6));
        page.below.addEventListener('click', () => {
            if (page.below.dataset.more) {
                popups.openFinder();
            } else {
                this.scroll(-0.6);
            }
        });
    }

    private scroll(part: number): void {
        const { camera, layout, height } = this.graph;
        camera.move(0, height * part);
        camera.clamp(layout);
    }

    private window(): void {
        const { graph } = this,
            { page, host } = graph;
        let { width } = graph;
        new ResizeObserver(() => {
            this.tellRoom();
            if (!graph.repo) { return; }
            // The newest commits are on the right, so that is the side that stays
            graph.camera.move(graph.width - width, 0);
            graph.camera.clamp(graph.layout);
            width = graph.width;
        }).observe(page.stage);
        document.addEventListener('visibilitychange', () => {
            graph.novelty.visible = !document.hidden;
        });
        const tellFocus = () => host.send({ type: 'focus', focused: document.hasFocus() });
        addEventListener('focus', tellFocus);
        addEventListener('blur', tellFocus);
        tellFocus();
        this.tellRoom();
        host.send({ type: 'ready' });
    }

    /** Tells how many lanes fit on the screen. */
    private tellRoom(): void {
        const lanes = clamp(FEWEST, Math.floor((this.graph.height - RULER - SHELF - 30) / LANE) - 1, MOST);
        this.graph.host.send({ type: 'choose', choice: { kind: 'room', lanes } });
    }
}

function closest(event: Event, selector: string): HTMLElement | undefined {
    return (event.target as Element).closest<HTMLElement>(selector) ?? undefined;
}
