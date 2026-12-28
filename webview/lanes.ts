import { count, here, shortName, worktreeOf, type Repo } from '../src/shared/model';
import type { Choices, Offer } from './choices';
import { RULER, type Camera, type Stage } from './camera';
import { brief } from './format';
import { icon, type IconName } from './icons';
import type { Place } from './layout';
import { fill, html, type Markup } from './markup';

/** A lane lower than this shows its name and button next to each other. */
const SLIM = 58;

/** The one thing someone would do next with a branch. More than one offer means there is a choice to make. */
export interface NextStep {
    readonly offers?: readonly Offer[];
    readonly icon?: IconName;
    readonly label?: string;
    readonly careful?: boolean;
    /** Its state, in plain words. */
    readonly text?: string;
}

export function nextStep(repo: Repo, choices: Choices, name: string): NextStep {
    const step = (icon: IconName, label: string, offers: readonly Offer[], text?: string, careful = false): NextStep =>
        offers.length ? { icon, label, offers, text, careful } : { text };
    if (repo.worktrees.some(w => w.stopped && (w.branch ?? '') === name)) { return {}; }
    if (!name) { return repo.head.id ? step('plus', 'Make a branch', choices.check([choices.newBranch(repo.head.id)]).items) : {}; }
    const branch = repo.branches[name],
        { ahead, behind, rewritten } = repo.lanes.find(l => l.name === name)!;
    const push = () => choices.check([choices.push(name)]).items,
        open = worktreeOf(repo, name);
    if (!branch.local) {
        return step(
            'in',
            'Check out',
            choices.check([choices.checkOut(name)]).items,
            `${branch.author.split(' ')[0]}, ${brief(branch.time)}`,
        );
    }
    if (!open && (branch.gone || (branch.merged && !ahead && !behind))) {
        return step(
            'bin',
            'Delete',
            choices.forBranch(name).filter(o => o.op?.kind === 'delete'),
            branch.gone ? 'gone from the remote' : `merged into ${shortName(repo.mainline)}`,
        );
    }
    if (rewritten) { return step('up', 'Force-push', push(), 'history changed', true); }
    if (behind) {
        const pulls = choices.check([choices.pull(name), ahead > 0 && choices.pull(name, true)]).items;
        return step('down', `Pull ${behind}`, pulls, ahead ? `then push ${ahead}` : undefined);
    }
    if (!repo.remotes.length) { return {}; }
    if (!branch.remote) { return step('up', 'Publish', push(), 'only here'); }
    return ahead
        ? step('up', `Push ${ahead}`, push())
        : { text: `In sync with ${repo.remotes.find(r => branch.remoteRef?.startsWith(`${r}/`)) ?? 'origin'}` };
}

/** The names on the left, with each branch's state and next step. They scroll along with the graph. */
export class LaneList {
    private steps = new Map<string, NextStep>();

    constructor(
        private readonly element: HTMLElement,
        private readonly top: HTMLElement,
        private readonly below: HTMLElement,
        private readonly above: HTMLElement,
    ) {}

    /** What the button of a lane does. */
    stepOf(name: string): NextStep | undefined {
        return this.steps.get(name);
    }

    show(repo: Repo, choices: Choices, color: (lane: string) => string): void {
        this.steps = new Map(repo.lanes.map(({ name }) => [name, nextStep(repo, choices, name)]));
        const current = repo.head.branch ?? '';
        const refocus = this.rememberFocus();
        fill(
            this.element,
            html`${repo.lanes.map(({ name }) => this.lane(repo, name, name === current, color(name)))}<button type="button" class="new-branch" data-new="1">${icon('plus')}New branch</button>`,
        );
        fill(
            this.top,
            html`<button type="button" data-find="1" aria-haspopup="dialog">Branches · ${repo.lanes.filter(l => l.name).length} of ${repo.total.toLocaleString('en')}${icon('search')}</button>`,
        );
        this.fit();
        refocus();
    }

    /** Makes the names fit the width there is. */
    fit(): void {
        this.element.querySelectorAll('.lane').forEach(fitNames);
    }

    /** The list is written anew with every change. Whoever was on something in it with the keyboard stays there. */
    private rememberFocus(): () => void {
        const focused = this.element.contains(document.activeElement) ? (document.activeElement as HTMLElement) : undefined;
        const lane = focused?.closest<HTMLElement>('[data-lane]')?.dataset.lane,
            [kind] = focused?.classList ?? [];
        return () => {
            if (!focused || lane === undefined) { return; }
            const [now] = [...this.element.querySelectorAll<HTMLElement>('[data-lane]')].filter(l => l.dataset.lane === lane);
            now?.querySelector<HTMLElement>(`.${kind}`)?.focus({ preventScroll: true });
        };
    }

    private lane(repo: Repo, name: string, current: boolean, color: string): Markup {
        const { icon: symbol, label, text, careful } = this.steps.get(name)!,
            folder = worktreeOf(repo, name),
            stashes = repo.stashes.filter(s => s.branch === name && name).length;
        const [, words = '', number = ''] = /^(.*?)( \d+)?$/.exec(label ?? '') ?? [];
        return html`<div class="lane${current && ' current'}" data-lane="${name}" style="--c:${color}" title="${name || 'Detached HEAD'}">
            <div class="line"><span class="name" role="button" tabindex="0" aria-haspopup="true">${name ? shortName(name) : 'No branch'}</span>${current && name && html`<em>current</em>`}${folder && !folder.current && html`<em class="folder" role="button" tabindex="0" data-open-folder="${folder.path}" title="Checked out in the folder ${folder.name}. Click to open it in its own tab">${icon('folder')}<span>${folder.name}</span>${icon('open')}</em>`}</div>
            <div class="line state">${symbol && html`<button type="button" class="step${careful && ' careful'}" data-step="${name}" title="${label}">${icon(symbol)}<span>${words}</span>${number}</button>`}${text && html`<span class="text">${text}</span>`}${stashes > 0 && html`<button type="button" class="aside" data-stashes="${name}" title="${count(stashes, 'stash', 'stashes')} taken from ${shortName(name)}">${icon('tray')}${stashes}</button>`}</div></div>`;
    }

    /** Puts every name next to its lane. */
    move(
        repo: Repo,
        places: Readonly<Record<string, Place>>,
        camera: Camera,
        stage: Stage,
        look: { readonly hit?: string; readonly open?: ReadonlySet<string>; readonly target?: string },
    ): void {
        const low = stage.height - stage.covered;
        let hiddenAbove = 0,
            hiddenBelow = 0,
            end = RULER;
        this.element.querySelectorAll<HTMLElement>('.lane').forEach(lane => {
            const name = lane.dataset.lane!,
                place = places[`lane:${name}`];
            if (!place) { return; }
            const top = camera.top(place.l),
                height = place.t * camera.row,
                cutAbove = Math.max(0, RULER - top),
                cutBelow = Math.max(0, top + height - low),
                left = height - cutAbove - cutBelow;
            end = Math.max(end, top + height);
            if (top + height / 2 > low - 14) {
                hiddenBelow++;
            } else if (top + height / 2 < RULER + 8) {
                hiddenAbove++;
            }
            // What is left of a lane at the edge still shows its whole name
            lane.style.cssText = `--c:${lane.style.getPropertyValue('--c')};top:${top}px;height:${height}px;padding-top:${left > 22 ? cutAbove : 0}px;padding-bottom:${left > 22 ? cutBelow : 0}px`;
            const isSlim = (left > 22 ? left : height) < SLIM;
            if (lane.classList.contains('slim') !== isSlim) {
                lane.classList.toggle('slim', isSlim);
                fitNames(lane);
            }
            lane.classList.toggle('hit', look.hit === name || look.target === name);
            lane.classList.toggle('dim', !!look.open && !look.open.has(name) && look.hit !== name);
        });
        const button = this.element.querySelector<HTMLElement>('.new-branch')!;
        button.style.top = `${end}px`;
        button.hidden = !here(repo) || repo.worktrees.some(w => w.current && w.stopped);
        this.above.hidden = !hiddenAbove;
        this.above.textContent = `↑ ${count(hiddenAbove, 'more branch', 'more branches')}`;
        this.below.hidden = !hiddenBelow && !repo.more;
        this.below.textContent = hiddenBelow
            ? `↓ ${count(hiddenBelow, 'more branch', 'more branches')}`
            : `+ ${repo.more} more you’re working on`;
        this.below.dataset.more = hiddenBelow ? '' : '1';
        this.below.style.top = `${low - 26}px`;
    }
}

/** Leaves out the name of the folder where there is no room for it: the branch's name matters more. */
function fitNames(lane: Element): void {
    lane.classList.remove('cramped');
    const name = lane.querySelector('.name')!;
    if (name.scrollWidth > name.clientWidth + 1) { lane.classList.add('cramped'); }
}
