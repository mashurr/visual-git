import { count } from '../src/shared/model';
import type { Happening } from '../src/shared/protocol';
import { icon } from './icons';
import { fill, html } from './markup';

/** How long a line stays: news, the result of a step, and one that offers something. */
const NEWS = 8000,
    RESULT = 5000,
    OFFER = 9000;

export interface Result {
    readonly text: string;
    readonly undo?: boolean;
    /** Something to do next. */
    readonly offer?: { readonly label: string; readonly run: () => void; readonly preview?: (on: boolean) => void };
}

/** The quiet lines at the bottom: what a step did, what others did meanwhile, and what is held back. */
export class Notes {
    private readonly news: Happening[] = [];
    private newsTimer = 0;
    private resultTimer = 0;
    private offer?: Result['offer'];
    private away = false;

    constructor(
        private readonly result: HTMLElement,
        private readonly note: HTMLElement,
        private readonly wait: HTMLElement,
        private readonly spoken: HTMLElement,
        private readonly folder: () => string,
        act: { undo(): void; show(happening: Happening): void; showFetched(): void; showHistory(): void },
    ) {
        result.addEventListener('click', event => {
            const button = (event.target as Element).closest('button');
            if (!button) { return; }
            result.hidden = true;
            if (button.dataset.offer) {
                this.offer?.run();
            } else {
                act.undo();
            }
        });
        result.addEventListener('pointerover', event => {
            if ((event.target as Element).closest('[data-offer]')) { this.offer?.preview?.(true); }
        });
        result.addEventListener('pointerout', event => {
            if ((event.target as Element).closest('[data-offer]')) { this.offer?.preview?.(false); }
        });
        note.addEventListener('click', event => {
            const kind = (event.target as Element).closest<HTMLElement>('[data-note]')?.dataset.note,
                last = this.news[this.news.length - 1];
            if (!kind) { return; }
            note.hidden = true;
            if (kind === 'fetched') {
                act.showFetched();
            } else if (kind === 'one') {
                act.show(last);
            } else {
                act.showHistory();
            }
        });
    }

    say({ text, undo, offer }: Result): void {
        this.offer = offer;
        fill(
            this.result,
            html`<span>${text}</span>${offer && html`<button type="button" data-offer="1">${offer.label}</button>`}${undo && html`<button type="button">Undo</button>`}`,
        );
        this.result.hidden = false;
        clearTimeout(this.resultTimer);
        this.resultTimer = window.setTimeout(
            () => {
                this.result.hidden = true;
            },
            offer ? OFFER : RESULT,
        );
        this.spoken.textContent = text;
    }

    /** Something is going on that takes a while. */
    busy(text: string): void {
        fill(this.result, html`<span data-busy="1">${text}</span>`);
        this.result.hidden = false;
        clearTimeout(this.resultTimer);
    }

    hideBusy(): void {
        if (this.result.querySelector('[data-busy]')) { this.result.hidden = true; }
    }

    hideResult(): void {
        this.result.hidden = true;
    }

    /** One line about what others did. More that follows joins it instead of piling up. */
    tell(news: readonly Happening[], visible: boolean): void {
        const fetched = news.find(n => n.fetched);
        if (!news.length) { return; }
        if (this.note.hidden || fetched || this.news.some(n => n.fetched)) { this.news.length = 0; }
        this.news.push(...(fetched ? [fetched] : news));
        const last = this.news[this.news.length - 1],
            places = new Set(this.news.map(n => n.where)),
            commits = this.news.reduce((n, h) => n + h.commits.length, 0),
            here = last.where === this.folder();
        const where = here ? 'In this folder:' : last.where,
            several = this.news.length > 1 && `${this.news.length} changes, last: `;
        const text = fetched
            ? html`${last.title}`
            : places.size === 1
              ? html`${where && html`<b>${where}</b> `}${several}${last.title}`
              : html`<b>${places.size} places</b> changed${commits > 0 && `, ${count(commits, 'new commit')}`}`;
        const [kind, label] = fetched ? ['fetched', 'See them'] : places.size > 1 ? ['all', 'See all'] : ['one', 'Show'];
        fill(
            this.note,
            html`${icon(fetched ? 'sync' : here || !last.where ? 'terminal' : 'folder')}<span>${text}</span>${(fetched || places.size > 1 || last.branch) && html`<button type="button" data-note="${kind}">${label}</button>`}`,
        );
        this.note.hidden = false;
        this.spoken.textContent = this.note.textContent;
        // If nobody can see it, it waits
        this.away = !visible;
        if (visible) { this.fade(NEWS); }
    }

    /** The graph is in sight again. */
    back(): void {
        if (this.away) {
            this.away = false;
            this.fade(OFFER);
        }
    }

    /** Says that changes are held back while someone is choosing. */
    hold(changes: number): void {
        this.wait.hidden = !changes;
        this.wait.textContent = `${count(changes, 'change')} waiting until you’re done`;
    }

    move(covered: number): void {
        const low = covered + (this.result.hidden ? 5 : 45);
        this.result.style.bottom = `${covered + 5}px`;
        this.note.style.bottom = this.wait.style.bottom = `${low}px`;
        this.note.style.visibility = this.wait.hidden ? '' : 'hidden';
    }

    private fade(after: number): void {
        clearTimeout(this.newsTimer);
        this.newsTimer = window.setTimeout(() => {
            this.note.hidden = true;
        }, after);
    }
}
