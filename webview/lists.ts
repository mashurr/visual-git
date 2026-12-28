import { count, shortName, worktreeOf, type Repo, type Stash } from '../src/shared/model';
import { filesTitle, stashTitle } from '../src/shared/names';
import type { Fetched, Happening, Listed } from '../src/shared/protocol';
import { commandLine } from './box';
import { brief } from './format';
import { icon } from './icons';
import { fill, html, type Markup } from './markup';
import { byUse, isOld } from './shelf';

/** The most branches that are listed at once. */
const LISTED = 40;
/** More changes in a row than this fold into one line. */
const FOLDED = 4;

type Filter = 'fetched' | 'yours' | 'folder' | 'loose' | 'merged';

interface FinderActions {
    /** Brings a branch into the graph, or takes it out. */
    toggle(branch: string, show: boolean): void;
    /** Goes back to the branches the graph shows by itself. */
    suggested(): void;
    remove(branches: readonly string[]): void;
}

/** Finds one branch among thousands, and says which ones are in the graph and why. */
export class Finder {
    private repo!: Repo;
    private branches: readonly Listed[] = [];
    private rows: readonly Listed[] = [];
    private filter?: Filter;
    private fetched = new Set<string>();
    private at = -1;

    constructor(
        private readonly element: HTMLElement,
        private readonly color: (lane: string) => string,
        private readonly act: FinderActions,
    ) {}

    open(repo: Repo, branches: readonly Listed[], fetched?: Fetched, filter?: Filter): void {
        this.repo = repo;
        this.branches = branches;
        this.filter = filter;
        this.at = -1;
        this.fetched = new Set([...(fetched?.changed ?? []), ...(fetched?.added ?? [])]);
        fill(
            this.element,
            html`<div class="find">${icon('search')}<input type="text" autocomplete="off" spellcheck="false" placeholder="Search ${branches.length.toLocaleString('en')} branches by name or person" aria-label="Search branches"></div><div class="filters"></div><div class="results" role="listbox"></div>`,
        );
        this.element.classList.add('wide');
        this.element.hidden = false;
        const input = this.input;
        input.addEventListener('input', () => {
            this.at = input.value ? 0 : -1;
            this.show();
            this.element.querySelector('.results')!.scrollTop = 0;
        });
        input.addEventListener('keydown', event => this.press(event));
        this.show();
        input.focus({ preventScroll: true });
    }

    /** The graph changed while the list is open. */
    update(repo: Repo, branches: readonly Listed[]): void {
        const results = this.element.querySelector('.results')!,
            { scrollTop } = results;
        this.repo = repo;
        this.branches = branches;
        this.show();
        results.scrollTop = scrollTop;
    }

    /** Handles a click. */
    click(target: Element): void {
        const branch = target.closest<HTMLElement>('[data-branch]')?.dataset.branch,
            filter = target.closest<HTMLElement>('[data-filter]')?.dataset.filter as Filter | undefined;
        if (branch) {
            this.act.toggle(branch, !this.isShown(branch));
        } else if (filter) {
            this.filter = this.filter === filter ? undefined : filter;
            this.at = -1;
            this.show();
        } else if (target.closest('[data-suggested]')) {
            this.act.suggested();
        } else if (target.closest('[data-clean-up]')) {
            this.act.remove(this.leftovers().map(b => b.name));
        }
        this.input.focus({ preventScroll: true });
    }

    private get input(): HTMLInputElement {
        return this.element.querySelector('input')!;
    }

    private isShown(branch: string): boolean {
        return this.repo.lanes.some(l => l.name === branch);
    }

    private press(event: KeyboardEvent): void {
        const step = { ArrowDown: 1, ArrowUp: -1 }[event.key],
            row = this.rows[this.at];
        if (step && this.rows.length) {
            event.preventDefault();
            this.at = (this.at + step + this.rows.length) % this.rows.length;
            this.show();
            this.element.querySelector('.branch.at')?.scrollIntoView({ block: 'nearest' });
        } else if (event.key === 'Enter' && row && row.name !== this.repo.head.branch) {
            event.preventDefault();
            this.act.toggle(row.name, !this.isShown(row.name));
        }
    }

    /** Branches on this machine that nobody needs any more: merged, or deleted on the remote, and not open anywhere. */
    private leftovers(): Listed[] {
        return this.branches.filter(
            b => b.local && (b.merged || b.gone) && !b.folder && b.name !== this.repo.mainline && b.name !== this.repo.head.branch,
        );
    }

    private show(): void {
        const tests: Record<Filter, [string, (b: Listed) => boolean]> = {
            fetched: ['Just fetched', b => this.fetched.has(b.name)],
            yours: ['Yours', b => b.own],
            folder: ['In a folder', b => !!b.folder],
            loose: ['Not pushed', b => b.loose],
            merged: ['Merged', b => b.merged || b.gone],
        };
        const words = this.input.value.toLowerCase().split(/\s+/).filter(Boolean),
            { filter } = this;
        fill(
            this.element.querySelector('.filters')!,
            html`${(Object.keys(tests) as Filter[])
                .filter(name => name !== 'fetched' || this.fetched.size)
                .map(
                    name =>
                        html`<button type="button" data-filter="${name}" aria-pressed="${String(filter === name)}">${tests[name][0]} <i>${this.branches.filter(tests[name][1]).length.toLocaleString('en')}</i></button>`,
                )}`,
        );
        const row = (b: Listed) => this.row(b, words);
        let content: Markup;
        if (!words.length && !filter) {
            const order = this.repo.lanes.map(l => l.name),
                shown = this.branches.filter(b => order.includes(b.name)).sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
            const next = this.branches
                .filter(b => !order.includes(b.name) && !b.merged && (b.own || b.name === this.repo.mainline))
                .sort((a, b) => Number(!!b.folder) - Number(!!a.folder) || b.time - a.time)
                .slice(0, 5);
            const others = this.branches.length - shown.length - next.length;
            this.rows = [...shown, ...next];
            content = html`<h4>In the graph <i>${shown.length}</i><button type="button" class="quiet-button" data-suggested="1">Only what I’m working on</button></h4>${shown.map(row)}
                ${next.length > 0 && html`<h4>Your other branches, latest first</h4>${next.map(row)}`}${others > 0 && html`<p class="quiet">${others.toLocaleString('en')} more. Type a name, a person or a ticket.</p>`}`;
        } else {
            const exact = words.join(' ');
            const score = (b: Listed) =>
                (b.name.toLowerCase() === exact || shortName(b.name).toLowerCase() === exact ? 2 : 0) +
                (b.merged && filter !== 'merged' ? 0 : 1);
            const found = this.branches
                .filter(
                    b =>
                        (!filter || tests[filter][1](b)) &&
                        words.every(w => b.name.toLowerCase().includes(w) || b.author.toLowerCase().includes(w)),
                )
                .sort((a, b) => score(b) - score(a) || b.time - a.time);
            const leftovers = filter === 'merged' && !words.length ? this.leftovers() : [];
            this.rows = found.slice(0, LISTED);
            content = html`${leftovers.length > 0 && html`<div class="clean-up"><span>${count(leftovers.length, 'branch', 'branches')} on this machine ${leftovers.length > 1 ? 'are' : 'is'} merged or gone from the remote.</span><button type="button" class="button" data-clean-up="1">Delete ${leftovers.length > 1 ? 'them' : 'it'}</button></div>`}
                ${this.rows.map(row)}${found.length > LISTED ? html`<p class="quiet">${(found.length - LISTED).toLocaleString('en')} more match. Keep typing to narrow it down.</p>` : !found.length && html`<p class="quiet">No branch or person by that name.</p>`}`;
        }
        fill(this.element.querySelector('.results')!, content);
    }

    private row(branch: Listed, words: readonly string[]): Markup {
        const { name } = branch,
            shown = this.isShown(name),
            current = name === this.repo.head.branch;
        return html`<button type="button" class="branch${shown && ' shown'}${this.rows[this.at]?.name === name && ' at'}" role="option" aria-selected="${String(shown)}" data-branch="${name}" style="--c:${shown ? this.color(name) : 'transparent'}" ${current && html`disabled`} title="${name}"><i></i><span>${mark(name, words)}</span><small>${this.fact(branch)}</small><em>${current ? '' : shown ? '✕' : '+'}</em></button>`;
    }

    /** Why a branch may matter, in a few words. */
    private fact(branch: Listed): string {
        const { name, folder, time } = branch,
            lane = this.repo.lanes.find(l => l.name === name),
            changed = worktreeOf(this.repo, name)?.changed.length ?? 0,
            stashes = this.repo.stashes.filter(s => s.branch === name).length;
        if (name === this.repo.head.branch) { return 'you are here'; }
        const fact =
            folder && changed
                ? `${count(changed, 'changed file')} in ${folder}`
                : branch.merged
                  ? 'merged'
                  : branch.gone
                    ? 'gone from the remote'
                    : lane?.behind
                      ? `${lane.behind} to pull`
                      : branch.loose
                        ? 'not pushed'
                        : stashes
                          ? count(stashes, 'stash', 'stashes')
                          : folder
                            ? `in ${folder}`
                            : branch.own
                              ? 'yours'
                              : branch.author.split(' ')[0];
        return `${fact} · ${brief(time)}`;
    }
}

/** Marks the words someone searched for. */
function mark(text: string, words: readonly string[]): Markup {
    const word = words.find(w => text.toLowerCase().includes(w));
    if (!word) { return html`${text}`; }
    const at = text.toLowerCase().indexOf(word);
    return html`${text.slice(0, at)}<mark>${text.slice(at, at + word.length)}</mark>${text.slice(at + word.length)}`;
}

/** Everything that happened, latest first. Only steps of the graph can be undone; the rest is there so the story is complete. */
export function historyList(history: readonly Happening[], undone: readonly Happening[], folder: string): Markup {
    const rows: Markup[] = [];
    let others: Happening[] = [];
    const other = (h: Happening) =>
        html`<li><button type="button" class="other" data-happening="${h.id}">${icon(h.fetched ? 'sync' : h.where === folder || !h.where ? 'terminal' : 'folder')}<span>${h.where && h.where !== folder && !h.fetched && html`<b>${h.where}</b> `}${h.title}</span><small>${brief(h.time)}</small></button></li>`;
    const flush = () => {
        const places = new Set(others.map(h => h.where));
        rows.push(
            others.length > FOLDED
                ? html`<li><details><summary>${others.length} changes in ${places.size > 1 ? `${places.size} places` : [...places][0] || 'this repository'}</summary><ul class="happenings">${others.map(other)}</ul></details></li>`
                : html`${others.map(other)}`,
        );
        others = [];
    };
    for (const h of history) {
        if (h.outside) {
            others.push(h);
            continue;
        }
        flush();
        rows.push(
            html`<li><button type="button" data-undo-to="${h.id}" ${h.stuck && html`disabled`} title="${h.stuck ? '' : 'Go back to before this'}"><span>${h.title}</span>${h.stuck ? html`<small class="careful">Can’t be undone: ${h.stuck}</small>` : html`<code>${commandLine(h.commands ?? [])}</code>`}</button></li>`,
        );
    }
    flush();
    const yours = history.some(h => !h.outside && !h.stuck);
    return html`<h3>History</h3><ul class="happenings">${undone.map(h => html`<li class="undone">${h.title} (undone)</li>`)}<li class="now"><b>Now</b></li>${history.length ? rows : html`<li class="now">Nothing yet. What you do shows up here with its git command.</li>`}</ul>
        ${history.length > 0 && html`<p class="quiet">${yours && 'Click a step of yours to go back to before it. '}${history.some(h => h.outside) && 'What happened outside the graph stays.'}</p>`}`;
}

/** All stashes, or those of one branch: what's inside, where they came from, how old they are. */
export function stashList(repo: Repo, color: (lane: string) => string, branch?: string): Markup {
    const current = repo.head.branch,
        all = byUse(repo).filter(s => !branch || s.branch === branch);
    const row = (s: Stash) => {
        const title = stashTitle(repo, s.id),
            files = filesTitle(s.files),
            from = s.branch === (branch ?? current) ? '' : `${shortName(s.branch)} · `;
        return html`<button type="button" class="branch shown" data-stash="${s.id}" style="--c:${color(s.branch ?? '')}" title="${s.files.join('\n')}"><i></i><span>${title}</span>${title !== files && html`<small class="files-inside">${files}</small>`}<small>${from}${brief(s.time)}</small></button>`;
    };
    const part = (title: string, stashes: readonly Stash[]) =>
        stashes.length > 0 && html`<h4>${title} <i>${stashes.length}</i></h4>${stashes.map(row)}`;
    const others = all.filter(s => s.branch !== current);
    return html`<h3>Stash</h3><div class="results">${
        branch && branch !== current
            ? part(`From ${shortName(branch)}`, all)
            : [
                  part(
                      `From ${shortName(current)}, where you are`,
                      all.filter(s => s.branch === current),
                  ),
                  part(
                      'Last two weeks',
                      others.filter(s => !isOld(s)),
                  ),
                  part('Older', others.filter(isOld)),
              ]
    }</div>`;
}
