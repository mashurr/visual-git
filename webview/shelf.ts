import { count, shortName, type Repo, type Stash } from '../src/shared/model';
import { stashTitle } from '../src/shared/names';
import { brief } from './format';
import { icon } from './icons';
import { fill, html, type Markup } from './markup';
import type { Overlay } from './overlay';

export const SHELF = 42;
const TWO_WEEKS = 14 * 24 * 3600e3;

export function isOld(stash: Stash): boolean {
    return Date.now() - stash.time > TWO_WEEKS;
}

/** What someone most likely wants back comes first: recent ones from the branch they're on, other recent ones, then old ones. */
export function byUse(repo: Repo): Stash[] {
    const rank = (s: Stash) => Number(isOld(s)) * 2 + Number(s.branch !== repo.head.branch);
    return [...repo.stashes].sort((a, b) => rank(a) - rank(b) || b.time - a.time);
}

/** One fixed place at the bottom for everything that was set aside. */
export class Shelf {
    private drawn = '';
    private readonly spots = new Map<string, readonly [number, number]>();

    constructor(private readonly element: HTMLElement) {}

    /** Where a stash is on the screen: the middle of its label's top. */
    spotOf(id: string): readonly [number, number] | undefined {
        return this.spots.get(id);
    }

    /** `open` is how far it has slid in, from 0 to 1. */
    show(
        repo: Repo,
        color: (lane: string) => string,
        open: number,
        width: number,
        overlay?: Overlay,
        drag?: { readonly offered: boolean; readonly over: boolean },
    ): void {
        this.element.hidden = open < 0.02;
        if (this.element.hidden) { return; }
        this.element.style.bottom = `${-(1 - open) * SHELF}px`;
        this.element.classList.toggle('offered', !!drag?.offered);
        this.element.classList.toggle('over', !!drag?.over);
        const coming = overlay?.stashed ?? [],
            stashes = byUse(repo);
        const content = html`<div class="title">${icon('tray')}<b>Stash</b>${repo.stashes.length > 0 && html`<i>${repo.stashes.length}</i>`}</div><div class="labels">
            ${coming.map(s => this.label({ stashes: [s] }, s, 'coming', color))}${stashes.map(s => this.label(repo, s, overlay?.unstashed.has(s.id) ? 'going' : s.branch === repo.head.branch ? 'yours' : '', color))}
            <button type="button" class="stash more" data-all-stashes="1" hidden></button>${!coming.length && !stashes.length && html`<span class="empty">Drop here to set these changes aside</span>`}</div>`;
        const key = `${width}|${content}`;
        if (key !== this.drawn) {
            this.drawn = key;
            const focused = (document.activeElement as HTMLElement | null)?.dataset.stash;
            fill(this.element, content);
            this.fit();
            if (focused) { this.element.querySelector<HTMLElement>(`[data-stash="${focused}"]`)?.focus(); }
        }
        this.measure();
    }

    private label(repo: Pick<Repo, 'stashes'>, stash: Stash, look: string, color: (lane: string) => string): Markup {
        const title = stashTitle(repo, stash.id),
            from = shortName(stash.branch);
        return html`<div class="stash ${look}" role="button" tabindex="0" data-stash="${stash.id}" style="--c:${color(stash.branch ?? '')}" aria-label="Stash ${title}, ${count(stash.files.length, 'file')}, from ${from}"><b>${title}</b><small>${from} · ${brief(stash.time)}</small></div>`;
    }

    /** Hides the labels that don't fit behind a button. */
    private fit(): void {
        const labels = [...this.element.querySelectorAll<HTMLElement>('[data-stash]')],
            more = this.element.querySelector<HTMLElement>('.more')!;
        const room = this.element.querySelector('.labels')!.clientWidth - 12;
        let used = 0;
        const shown = labels.findIndex((label, i) => {
            used += label.offsetWidth + 6;
            return i > 0 && used > room - (i < labels.length - 1 ? 84 : 0);
        });
        if (shown < 0) { return; }
        labels.slice(shown).forEach(label => {
            label.hidden = true;
        });
        more.hidden = false;
        more.textContent = `${labels.length - shown} more`;
    }

    private measure(): void {
        const stage = this.element.parentElement!.getBoundingClientRect(),
            more = this.element.querySelector<HTMLElement>('.more')!;
        this.spots.clear();
        this.element.querySelectorAll<HTMLElement>('[data-stash]').forEach(label => {
            const { left, top, width } = (label.hidden ? more : label).getBoundingClientRect();
            this.spots.set(label.dataset.stash!, [left - stage.left + Math.min(width / 2, 60), top - stage.top]);
        });
    }
}
