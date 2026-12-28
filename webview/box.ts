import type { Foreseen } from '../src/shared/protocol';
import { count } from '../src/shared/model';
import type { Ask, Offer } from './choices';
import { clamp } from './format';
import { fill, html, type Content, type Markup } from './markup';
import { picture } from './pictures';
import { RULER } from './camera';

/** What is asked of the graph while someone chooses. */
export interface Chooser {
    /** Shows what an offer would do; undefined shows the graph as it is. */
    preview(offer: Offer | undefined): void;
    choose(offer: Offer, at: { readonly x: number; readonly y: number }): void;
    /** What git says about the offer, once it has answered. */
    foreseen(offer: Offer): Foreseen | undefined;
}

export interface Opened {
    readonly items: readonly Offer[];
    /** Everything there is to do, behind a button. */
    readonly all?: readonly Offer[];
    /** What is said while nothing is pointed at. */
    readonly idle?: Markup;
    /** Why there is nothing to choose. */
    readonly why?: string;
    /** Picked from the start. */
    readonly first?: boolean;
    /** The thing it belongs to: left, top, and height. */
    readonly anchor: () => readonly [number, number, number];
}

/** Explains an offer: in words, with what to watch out for, and as a git command. */
export function explain(offer: Offer, foreseen?: Foreseen): Markup {
    const { plan, say = offer.label } = offer;
    if (!plan) { return html`<p>${say}</p>`; }
    const clashes = foreseen?.clashes.length ?? 0,
        along = plan.along.length;
    const warnings: Content[] = [
        foreseen?.error && html` <span class="bad">${foreseen.error}.</span>`,
        clashes > 0 && html` <span class="bad">${count(clashes, 'file')} will clash; you choose what to keep next.</span>`,
        along > 0 &&
            html` <span class="quiet">${along > 2 ? `${along} branches that start` : `${plan.along.join(' and ')}, which ${along > 1 ? 'start' : 'starts'}`} from it ${along > 1 ? 'move' : 'moves'} along.</span>`,
        plan.replaced > 0 &&
            html` <span class="careful">${plan.replaced === 1 ? 'One commit is' : `${plan.replaced} commits are`} already on a remote, so you’d force-push afterwards.</span>`,
        plan.note && html` <span class="quiet">${plan.note}</span>`,
    ];
    return html`<p>${say}${warnings}</p><code>${commandLine(plan.commands)}</code>`;
}

/** One line to read or copy. What a list of `rebase -i` would say follows as a comment. */
export function commandLine(commands: readonly string[]): string {
    const comments = commands.filter(c => c.startsWith('#')).map(c => c.slice(1).trim());
    return `${commands.filter(c => !c.startsWith('#')).join(' && ')}${comments.length ? `  # ${comments.join(', ')}` : ''}`;
}

/** Keeps a panel inside the graph. */
export function place(panel: HTMLElement, x: number, y: number): void {
    const { clientWidth, clientHeight } = panel.parentElement!;
    panel.style.left = `${clamp(8, x, clientWidth - panel.offsetWidth - 8)}px`;
    panel.style.top = `${clamp(8, y, clientHeight - panel.offsetHeight - 8)}px`;
}

/** The box with choices that opens next to whatever someone clicked, or dragged something onto. */
export class ChoiceBox {
    opened?: Opened;
    picked = -1;

    constructor(
        private readonly element: HTMLElement,
        private readonly chooser: Chooser,
        private readonly openMenu: (items: readonly Offer[], x: number, y: number) => void,
    ) {
        element.addEventListener('pointerover', event => {
            const index = this.indexAt(event.target);
            if (event.buttons === 0 && index !== undefined && index !== this.picked) { this.pick(index); }
        });
        element.addEventListener('pointerleave', event => {
            if (event.buttons === 0) { this.pick(-1); }
        });
        element.addEventListener('focusin', event => {
            const index = this.indexAt(event.target);
            if (index !== undefined && (event.target as Element).matches(':focus-visible')) { this.pick(index); }
        });
        element.addEventListener('click', event => {
            const index = this.indexAt(event.target);
            if (index !== undefined) {
                this.chooser.choose(this.opened!.items[index], { x: element.offsetLeft, y: element.offsetTop });
            } else if ((event.target as Element).closest('[data-more]')) {
                this.openMenu(this.opened!.all!, element.offsetLeft + element.offsetWidth - 40, element.offsetTop + 40);
            }
        });
    }

    get isOpen(): boolean {
        return !this.element.hidden;
    }

    open(opened: Opened): void {
        const { items, all, idle = html``, why } = opened;
        this.opened = opened;
        this.picked = -1;
        this.element.className = `choices${items.length ? '' : ' nothing'}`;
        if (!items.length) {
            fill(this.element, html`${why}`);
        } else {
            const more = all && all.length > items.length;
            fill(
                this.element,
                html`<div class="row">${items.map((item, i) => html`<button type="button" class="choice" data-choice="${i}">${picture(item.picture)}<span>${item.label}</span></button>`)}${more && html`<button type="button" class="choice more" data-more="1" title="More actions" aria-label="More actions">⋯</button>`}</div><div class="say"></div>`,
            );
        }
        this.element.hidden = false;
        // One height for every choice, or the buttons would slide out from under the pointer
        const say = this.element.querySelector<HTMLElement>('.say');
        if (say) {
            const heights = [idle, ...items.map(i => explain(i))].map(text => {
                fill(say, text);
                return say.getBoundingClientRect().height;
            });
            say.style.minHeight = `${Math.ceil(Math.max(...heights))}px`;
            fill(say, idle);
        }
        this.move();
        if (opened.first && items.length) { this.pick(0); }
    }

    /** Says something else while nothing is pointed at. */
    say(idle: Markup): void {
        if (!this.opened) { return; }
        this.opened = { ...this.opened, idle };
        this.explainPicked();
        this.move();
    }

    close(): void {
        if (!this.opened) { return; }
        this.opened = undefined;
        this.element.hidden = true;
        this.chooser.preview(undefined);
    }

    pick(index: number): void {
        if (!this.opened) { return; }
        this.picked = index;
        this.element.querySelectorAll<HTMLElement>('.choice').forEach(b => b.classList.toggle('on', b.dataset.choice === String(index)));
        this.chooser.preview(this.opened.items[index]);
        this.explainPicked();
    }

    /** Git has said more about the choice that is shown. */
    explainPicked(): void {
        const say = this.element.querySelector('.say'),
            offer = this.opened?.items[this.picked];
        if (say) { fill(say, offer ? explain(offer, this.chooser.foreseen(offer)) : (this.opened?.idle ?? html``)); }
    }

    /** Follows the thing it belongs to. */
    move(): void {
        // A preview moves the graph over. A choice that someone is on must stay under the pointer
        if (!this.opened || this.picked >= 0) { return; }
        const { clientWidth, clientHeight } = this.element.parentElement!,
            { offsetWidth, offsetHeight } = this.element;
        const [x, y, height] = this.opened.anchor(),
            below = y + height + 10,
            above = y - offsetHeight - 10;
        const top =
            below + offsetHeight > clientHeight - 48 && above > RULER
                ? above
                : Math.min(below, Math.max(8, clientHeight - offsetHeight - 8));
        this.element.style.left = `${clamp(8, x, clientWidth - offsetWidth - 8)}px`;
        this.element.style.top = `${top}px`;
    }

    /** Whether someone who drags is on the way to the choices; `from` is the height they came from. */
    isNear(x: number, y: number, from: number): boolean {
        const { offsetLeft: left, offsetTop: top, offsetWidth, offsetHeight } = this.element,
            above = top < from;
        return x > left - 14 && x < left + offsetWidth + 14 && y > top - (above ? 14 : 18) && y < top + offsetHeight + (above ? 18 : 14);
    }

    /** Picks the choice closest to a pointer that drags something. Returns whether the pointer is over the box. */
    pickNear(x: number, y: number): boolean {
        const { offsetTop: top, offsetHeight } = this.element,
            edge = this.element.parentElement!.getBoundingClientRect().left;
        if (y > top - 6 && y < top + offsetHeight + 6) {
            const distances = [...this.element.querySelectorAll('[data-choice]')].map(b => {
                const { left, width } = b.getBoundingClientRect();
                return Math.abs(left - edge + width / 2 - x);
            });
            const nearest = distances.indexOf(Math.min(...distances));
            if (nearest !== this.picked) { this.pick(nearest); }
        }
        return y > top && y < top + offsetHeight;
    }

    focus(): void {
        this.element.querySelector<HTMLElement>('.choice')?.focus();
    }

    /** Goes to the choice before or after the focused one. */
    focusNext(step: 1 | -1): void {
        const choices = [...this.element.querySelectorAll<HTMLElement>('.choice')];
        const at = choices.indexOf(document.activeElement as HTMLElement);
        choices[(at + step + choices.length) % choices.length]?.focus();
    }

    private indexAt(target: EventTarget | null): number | undefined {
        const index = (target as Element).closest<HTMLElement>('[data-choice]')?.dataset.choice;
        return index === undefined ? undefined : Number(index);
    }
}

/** The full list of what can be done. Drawn here rather than by the editor, because pointing at an entry previews it. */
export class Menu {
    private items: readonly Offer[] = [];

    constructor(
        private readonly element: HTMLElement,
        private readonly chooser: Chooser,
    ) {
        const point = (event: Event) => {
            const offer = this.offerAt(event.target);
            if (offer) { this.show(offer); }
        };
        element.addEventListener('pointerover', point);
        element.addEventListener('focusin', event => {
            if ((event.target as Element).matches(':focus-visible')) { point(event); }
        });
        element.addEventListener('click', event => {
            const offer = this.offerAt(event.target);
            if (offer) { this.chooser.choose(offer, { x: element.offsetLeft, y: element.offsetTop }); }
        });
        element.addEventListener('keydown', event => {
            const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
            if (!step) { return; }
            event.preventDefault();
            event.stopPropagation();
            const buttons = [...element.querySelectorAll('button')],
                at = buttons.indexOf(document.activeElement as HTMLButtonElement);
            buttons[(at + step + buttons.length) % buttons.length].focus();
        });
    }

    get isOpen(): boolean {
        return !this.element.hidden;
    }

    open(items: readonly Offer[], x: number, y: number): void {
        this.items = items;
        fill(
            this.element,
            html`${items.map((item, i) => html`<button type="button" role="menuitem" class="${item.danger && 'danger'}" data-item="${i}">${picture(item.picture)}<span>${item.label}</span></button>`)}${items.some(i => i.plan) && html`<div class="say">Hover to preview</div>`}`,
        );
        this.element.hidden = false;
        place(this.element, x, y);
        this.element.querySelector('button')?.focus({ preventScroll: true });
    }

    close(): void {
        if (!this.isOpen) { return; }
        this.element.hidden = true;
        this.chooser.preview(undefined);
    }

    private show(offer: Offer): void {
        this.chooser.preview(offer);
        const say = this.element.querySelector('.say');
        if (say) { fill(say, html`${offer.plan ? offer.say : ''}`); }
    }

    private offerAt(target: EventTarget | null): Offer | undefined {
        const index = (target as Element).closest<HTMLElement>('[data-item]')?.dataset.item;
        return index === undefined ? undefined : this.items[Number(index)];
    }
}

/** Asks for a name or a message before a step. The graph previews it while someone types. */
export class Prompt {
    constructor(
        private readonly element: HTMLElement,
        private readonly close: () => void,
    ) {}

    open(
        offer: Offer,
        ask: Ask,
        at: { readonly x: number; readonly y: number },
        preview: (op: ReturnType<Ask['make']>) => void,
        done: (op: ReturnType<Ask['make']>) => Promise<string | undefined>,
    ): void {
        const { files = [], value } = ask;
        fill(
            this.element,
            html`<form novalidate><h3><label for="answer">${ask.title}</label></h3>
            <input type="text" id="answer" class="${ask.kind === 'text' ? 'plain' : ''}" autocomplete="off" spellcheck="false" value="${value}">
            ${ask.offerFolder && html`<label class="tick"><input type="checkbox" name="folder">Open it in its own folder, and stay here</label>`}
            ${files.length > 1 && html`<div class="ticks">${files.map(file => html`<label class="tick"><input type="checkbox" name="file" value="${file}" checked>${file.split('/').pop()}<small>${file.split('/').slice(0, -1).join('/')}</small></label>`)}</div>`}
            <p class="bad" hidden></p><div class="buttons"><button type="button" class="button" data-cancel="1">Cancel</button><button type="submit" class="button main">${ask.button}</button></div></form>`,
        );
        this.element.hidden = false;
        place(this.element, at.x, at.y);

        const form = this.element.querySelector('form')!,
            input = this.element.querySelector<HTMLInputElement>('#answer')!,
            problem = this.element.querySelector<HTMLElement>('.bad')!;
        const ticks = [...form.querySelectorAll<HTMLInputElement>('[name=file]')],
            ownFolder = form.querySelector<HTMLInputElement>('[name=folder]');
        const make = () => {
            const ticked = ticks.filter(t => t.checked).map(t => t.value);
            return ask.make(input.value.trim(), {
                files: ticks.length && ticked.length < ticks.length ? ticked : undefined,
                ownFolder: !!ownFolder?.checked,
            });
        };
        const problemWith = (text: string) => {
            if (ticks.length && !ticks.some(t => t.checked)) { return 'Tick at least one file'; }
            return ask.kind === 'text' ? (text ? undefined : 'Write something first') : nameProblem(text);
        };
        const again = () => {
            if (problemWith(input.value.trim())) { return; }
            problem.hidden = true;
            preview(make());
        };
        input.addEventListener('input', again);
        [...ticks, ownFolder].forEach(tick => tick?.addEventListener('change', again));
        form.addEventListener('submit', async event => {
            event.preventDefault();
            const wrong = problemWith(input.value.trim()) ?? (await done(make()));
            problem.textContent = wrong ?? '';
            problem.hidden = !wrong;
        });
        form.querySelector('[data-cancel]')!.addEventListener('click', this.close);
        input.focus();
        input.setSelectionRange(ask.kind === 'text' ? 0 : value.lastIndexOf('/') + 1, value.length);
    }
}

/** Why git wouldn't take a name for a branch or a tag. */
export function nameProblem(name: string): string | undefined {
    if (!name) { return 'Enter a name'; }
    if (/\s/.test(name)) { return 'Names can’t contain spaces'; }
    // The rules of git check-ref-format
    return /\.\.|[~^:?*[\\\x00-\x1f\x7f]|^[-/.]|\/\.|\/\/|[/.]$|\.lock(\/|$)|@\{|^@$/.test(name)
        ? 'Git doesn’t allow that name'
        : undefined;
}
