import { count, shortName, type Repo, type Worktree } from '../src/shared/model';
import type { Clash, Conflict, Side } from '../src/shared/protocol';
import { fill, html, type Markup } from './markup';

/** The panel for a stopped merge or rebase: two sides in the colors of their branches. Code goes to the editor. */
export class ClashPanel {
    private conflict?: Conflict;

    constructor(
        private readonly element: HTMLElement,
        act: { settle(file: string, side: Side | undefined): void; finish(): void; abort(): void; openEditor(file: string): void },
    ) {
        element.addEventListener('click', event => {
            const button = (event.target as Element).closest<HTMLButtonElement>('button');
            if (!button || button.disabled) { return; }
            const { act: what, file, side } = button.dataset,
                clash = this.conflict?.files.find(f => f.path === file);
            if (what === 'finish') {
                act.finish();
            } else if (what === 'abort') {
                act.abort();
            } else if (what === 'editor' && file) {
                act.openEditor(file);
            }
            if (clash && side) { act.settle(clash.path, clash.settled === side ? undefined : (side as Side)); }
        });
    }

    get height(): number {
        return this.element.hidden ? 0 : this.element.offsetHeight;
    }

    get isOpen(): boolean {
        return !this.element.hidden;
    }

    show(repo: Repo, folder: Worktree | undefined, conflict: Conflict | undefined, color: (lane: string) => string): void {
        this.conflict = conflict;
        this.element.hidden = !conflict || !folder?.stopped;
        if (!conflict || !folder?.stopped) { return; }
        const { files, ours, theirs, automatic } = conflict,
            open = files.filter(f => !f.settled).length,
            { kind, step, steps } = folder.stopped;
        const doing =
            kind === 'merge'
                ? `Merging ${theirs} into ${ours}`
                : kind === 'rebase'
                  ? `Rebasing ${theirs} onto ${ours}${steps && steps > 1 ? `, commit ${step} of ${steps}` : ''}`
                  : kind === 'revert'
                    ? `Reverting ${theirs}`
                    : `Copying ${theirs} to ${ours}`;
        const sideColor = (name: string) => color(repo.lanes.find(l => shortName(l.name) === name)?.name ?? folder.branch ?? '');
        const { scrollTop } = this.element;
        fill(
            this.element,
            html`<header><b>${!folder.current && `In ${folder.name}: `}${doing}</b><span class="quiet">${open ? `${count(open, 'file')} left. Click the side to keep.` : 'All settled'}</span>
            <button type="button" class="button" data-act="abort">Abort</button><button type="button" class="button main" data-act="finish" ${open > 0 && html`disabled`}>${kind === 'merge' ? 'Finish merge' : 'Continue'}</button></header>
            ${
                files.length > 0 &&
                html`<div class="sides"><div class="side-name" style="--c:${sideColor(ours)}">${ours}</div><div class="side-name middle">${files.length - open} of ${files.length} settled</div><div class="side-name" style="--c:${sideColor(theirs)}">${theirs}</div>
            ${files.map(f => this.file(f, conflict, sideColor))}</div>`
            }${automatic > 0 && html`<p class="quiet">Settled for you: ${count(automatic, 'file')} changed on one side only.</p>`}`,
        );
        this.element.scrollTop = scrollTop;
    }

    private file(file: Clash, { ours, theirs }: Conflict, color: (name: string) => string): Markup {
        const side = (which: 'ours' | 'theirs', name: string) =>
            html`<button type="button" class="side" style="--c:${color(name)}" data-file="${file.path}" data-side="${which}" aria-pressed="${String(file.settled === which)}">Keep ${name.startsWith('“') ? 'the change' : `${name}’s`}<small>${file[which]}</small></button>`;
        const edited =
            file.settled === 'edited'
                ? html`<button type="button" class="button pill" data-file="${file.path}" data-side="edited" aria-pressed="true">✓ Settled by hand</button>`
                : file.edited
                  ? html`<button type="button" class="button pill" data-file="${file.path}" data-side="edited" aria-pressed="false">Use my edit</button>`
                  : file.code &&
                    html`<button type="button" class="button pill" data-act="editor" data-file="${file.path}">Open merge editor</button>`;
        return html`${side('ours', ours)}<div class="middle"><code title="${file.path}">${file.path.split('/').pop()}</code>${edited}</div>${side('theirs', theirs)}`;
    }
}
