import { count, shortId, shortName, type Repo, type Submodule } from '../src/shared/model';
import type { Offer } from './choices';
import type { Camera, Stage } from './camera';
import { icon } from './icons';
import type { Layout } from './layout';
import { fill, html, type Markup } from './markup';

const HEADER = 24,
    ROW = 50;

/** What a submodule needs next. */
interface SubmoduleState {
    readonly text: string;
    readonly careful?: boolean;
    readonly offer?: Offer;
}

export function submoduleState(submodule: Submodule): SubmoduleState {
    const { path, ready, changed, checkedOut, pinned, staged, unpushed } = submodule;
    if (!ready) {
        return { text: 'not downloaded', offer: { picture: 'pull', label: 'Get it', op: { kind: 'getSubmodules', paths: [path] } } };
    }
    if (changed) { return { text: `${count(changed, 'changed file')} inside` }; }
    if (checkedOut !== pinned) {
        return {
            text: 'moved, not staged',
            careful: true,
            offer: { picture: 'reset', label: 'Put back', op: { kind: 'resetSubmodule', path } },
        };
    }
    if (unpushed) {
        return {
            text: 'commit only you have',
            careful: true,
            offer: { picture: 'push', label: 'Push', op: { kind: 'pushSubmodule', path } },
        };
    }
    return { text: staged ? 'new commit staged' : 'up to date' };
}

/** Everything there is to do with a submodule. */
export function submoduleOffers(submodule: Submodule): Offer[] {
    const { path, ready, checkedOut, pinned } = submodule,
        next = submoduleState(submodule).offer;
    if (!ready) { return next ? [next] : []; }
    return [
        {
            picture: 'submodule',
            label: `Open ${shortName(path)}`,
            say: 'Its own graph, in its own tab.',
            open: { kind: 'submodule', path },
        },
        ...(next ? [next] : []),
        ...(checkedOut === pinned ? [{ picture: 'pull', label: 'Update to newest', op: { kind: 'updateSubmodule', path } } as const] : []),
        {
            picture: 'remove',
            danger: true,
            label: 'Remove its files',
            say: 'The recorded commit stays; only the files on disk go.',
            op: { kind: 'removeSubmodule', path },
        },
    ];
}

/** Submodules, as rows below the graph. A square marks each commit that moves one. */
export class Dock {
    /** All of them, or only those a commit moves. */
    private paths: readonly string[] | undefined = [];
    private page = 0;
    private drawn = '';

    constructor(
        private readonly element: HTMLElement,
        private readonly act: {
            run(offer: Offer): void;
            menu(submodule: Submodule, x: number, y: number): void;
            open(path: string): void;
            close(): void;
            changed(): void;
        },
    ) {
        element.addEventListener('click', event => this.click(event));
    }

    /** `undefined` shows them all, an empty list none. */
    show(paths: readonly string[] | undefined): void {
        if (String(paths) !== String(this.paths)) { this.page = 0; }
        this.paths = paths;
    }

    get showsAll(): boolean {
        return this.paths === undefined;
    }

    height(repo: Repo, stage: Stage): number {
        const rows = this.rows(repo, stage).length;
        return rows ? HEADER + rows * ROW : 0;
    }

    draw(repo: Repo, layout: Layout, camera: Camera, stage: Stage, bottom: number, selected: string | undefined): void {
        const rows = this.rows(repo, stage),
            all = this.listed(repo),
            per = this.perPage(stage);
        this.element.hidden = !rows.length;
        if (!rows.length) { return; }
        this.element.style.bottom = `${bottom}px`;
        this.element.style.height = `${HEADER + rows.length * ROW}px`;
        const missing = all.filter(s => !s.ready).length;
        const pages =
            all.length > per &&
            html`<button type="button" class="quiet-button" data-page="-1" aria-label="Previous" ${!this.page && html`disabled`}>‹</button><small>${this.page * per + 1}–${Math.min(all.length, (this.page + 1) * per)} of ${all.length}</small><button type="button" class="quiet-button" data-page="1" aria-label="Next" ${(this.page + 1) * per >= all.length && html`disabled`}>›</button>`;
        const content = html`<div class="dock-title">Submodules <span>${this.showsAll ? 'all' : 'moved by this commit'}</span>${pages}${this.showsAll && missing > 0 && html`<button type="button" class="quiet-button" data-get-all="1">Get all</button>`}<button type="button" class="quiet-button" data-close="1" aria-label="Close">✕</button></div>
            ${rows.map(s => this.row(s, this.line(repo, layout, camera, s, selected)))}`;
        if (content.text !== this.drawn) {
            this.drawn = content.text;
            fill(this.element, content);
        }
    }

    private row(submodule: Submodule, line: Markup): Markup {
        const { path, ready } = submodule,
            { text, careful, offer } = submoduleState(submodule);
        return html`<div class="submodule" data-submodule="${path}"><div class="submodule-name"><div class="line"><span class="name" title="${path}">${path}</span>${ready && html`<button type="button" class="quiet-button" data-open="${path}" title="Open ${shortName(path)} in its own tab" aria-label="Open ${shortName(path)} in its own tab">${icon('open')}</button>`}</div>
            <div class="line state">${offer && html`<button type="button" class="step" data-next="${path}">${offer.label}</button>`}<span class="text${careful && ' careful'}">${text}</span></div></div><svg>${line}</svg></div>`;
    }

    /** The commits that move a submodule, right below them in the graph. */
    private line(repo: Repo, layout: Layout, camera: Camera, { path, checkedOut }: Submodule, selected: string | undefined): Markup {
        const moves = layout.commits.flatMap(id => {
            const move = repo.commits[id].moves?.[path];
            return move ? { id, to: move.to, x: camera.left(layout.places[id].t) - camera.gutter } : [];
        });
        return html`${moves.slice(1).map(({ x }, i) => html`<line x1="${moves[i].x.toFixed(1)}" x2="${x.toFixed(1)}" y1="25" y2="25"/>`)}${moves.map(
            ({ id, to, x }) =>
                html`<g class="${id === selected && 'selected'}" data-commit="${id}" transform="translate(${x.toFixed(1)},25)"><title>${repo.commits[id].subject}: ${to ? shortId(to) : 'removed'}</title>${to === checkedOut && html`<rect class="here" x="-10" y="-10" width="20" height="20" rx="4"/>`}<rect x="-6" y="-6" width="12" height="12" rx="2"/></g>`,
        )}`;
    }

    private click(event: MouseEvent): void {
        const target = event.target as Element,
            data = (name: string) => target.closest<HTMLElement>(`[data-${name}]`)?.getAttribute(`data-${name}`);
        const page = data('page'),
            next = data('next'),
            open = data('open'),
            path = data('submodule'),
            all = this.known;
        if (page) {
            this.page += Number(page);
            this.act.changed();
        } else if (data('close')) {
            this.act.close();
        } else if (data('get-all')) {
            this.act.run({ label: 'Get all', op: { kind: 'getSubmodules', paths: all.filter(s => !s.ready).map(s => s.path) } });
        } else if (open) {
            this.act.open(open);
        } else if (next) {
            const offer = submoduleState(all.find(s => s.path === next)!).offer;
            if (offer) { this.act.run(offer); }
        } else if (path) {
            const { left, top } = this.element.parentElement!.getBoundingClientRect();
            this.act.menu(
                all.find(s => s.path === path)!,
                event.clientX - left,
                event.clientY - top - 120,
            );
        }
    }

    private known: readonly Submodule[] = [];

    private perPage(stage: Stage): number {
        return Math.max(2, Math.floor((stage.height * 0.35 - HEADER) / ROW));
    }

    /** What needs someone first, what isn't downloaded last. */
    private listed(repo: Repo): readonly Submodule[] {
        this.known = repo.submodules;
        const rank = (s: Submodule) => (submoduleState(s).careful ? 0 : s.ready ? 1 : 2);
        return repo.submodules.filter(s => !this.paths || this.paths.includes(s.path)).sort((a, b) => rank(a) - rank(b));
    }

    private rows(repo: Repo, stage: Stage): readonly Submodule[] {
        const per = this.perPage(stage),
            all = this.listed(repo);
        this.page = Math.min(this.page, Math.max(0, Math.ceil(all.length / per) - 1));
        return all.slice(this.page * per, (this.page + 1) * per);
    }
}
