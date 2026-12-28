import { shortId, shortName, type Repo } from '../src/shared/model';
import { ago, brief } from './format';
import { icon } from './icons';
import { fill, html } from './markup';

// The fixed parts around the graph.

/** The height of the place to drop on while the main branch isn't in the graph. */
export const MAIN_STRIP = 40;

/** Says which folder or submodule a tab shows. The window's own folder needs no saying. */
export function showTitle(element: HTMLElement, repo: Repo): void {
    const { outer, head, commits, kind, name, root } = repo;
    element.hidden = kind === 'folder';
    if (element.hidden) { return; }
    if (!outer) {
        fill(
            element,
            html`${icon('folder')}<b>${shortName(head.branch)}</b><span class="quiet" title="${root}">worktree in ${name}</span>`,
        );
        return;
    }
    const by = shortName(outer.branch),
        pinned = outer.staged ?? outer.pinned;
    const say = (id: string | undefined) => id && (commits[id]?.subject ? `“${commits[id].subject}”` : shortId(id));
    fill(
        element,
        html`${icon('cube')}<b>${name}</b><span class="quiet" title="${root}">submodule in ${outer.path}</span><i></i>
        ${head.id !== pinned && html`<span class="quiet">${by} still uses ${say(pinned)}</span><button type="button" class="step" data-use="1">Use HEAD in ${by}</button>`}
        ${head.id === pinned && outer.staged !== outer.pinned && html`<span class="quiet">${by} records ${say(pinned)} with its next commit</span>`}
        <button type="button" class="quiet-button" data-outer="1">Open ${by}</button>`,
    );
}

/** One button gets everything others pushed, and says how old what is shown may be. */
export function showFetch(button: HTMLElement, { remotes, fetchedAt }: Repo, busy: boolean): void {
    button.hidden = !remotes.length;
    button.classList.toggle('on', busy);
    button.querySelector('span')!.textContent = busy ? 'Fetching…' : 'Fetch all';
    button.querySelector('i')!.textContent = fetchedAt && !busy ? brief(fetchedAt) : '';
    const last = fetchedAt ? ` Last asked ${ago(fetchedAt)}.` : '';
    button.title = `Get everything new from ${remotes.join(' and ')}, on all branches at once. Your own branches and files stay as they are.${last}\ngit fetch --all --prune`;
}
