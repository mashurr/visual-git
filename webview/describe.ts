import { count, shortName, type Repo } from '../src/shared/model';
import type { Details, Happening, Move } from '../src/shared/protocol';
import { ago } from './format';
import type { Layout, Status } from './layout';
import { html, type Markup } from './markup';

// What cards and boxes say about the things in the graph.

/** The longest message text that a card shows below its first line. */
const LONGEST = 300;
const LISTED_FILES = 6,
    LISTED_MOVES = 4;

export function describeCommit(repo: Repo, layout: Layout, id: string, details?: Details): Markup {
    const commit = repo.commits[id],
        where = placeOf(repo.remotes[0], layout.status[id]);
    const users = repo.outer?.others[id]?.map(shortName),
        moved = Object.keys(commit.moves ?? {}).map(shortName);
    const body = details?.body ?? '';
    return html`<p><b>${commit.subject}</b></p>
        ${body && html`<p class="body">${body.length > LONGEST ? `${body.slice(0, LONGEST)}…` : body}</p>`}
        <p class="quiet">${commit.mine ? 'You' : commit.author} · ${ago(commit.time)}${details && details.files > 0 && html` · <span class="added">+${details.added}</span> <span class="removed">−${details.removed}</span>`}${where && ` · ${where}`}</p>
        ${moved.length > 0 && html`<p class="quiet"><i class="square"></i>Moves ${moved.slice(0, 3).join(', ')}${moved.length > 3 && ` and ${moved.length - 3} more`}</p>`}
        ${users && html`<p class="quiet">${users.join(' and ')} ${users.length > 1 ? 'use' : 'uses'} this commit</p>`}`;
}

function placeOf(remote: string | undefined, status: Status): string {
    if (!remote) { return ''; }
    return {
        pushed: `on ${remote}`,
        local: 'only on your machine',
        incoming: `on ${remote}, not on your machine yet`,
        old: 'old version; your branch has a newer copy',
    }[status];
}

export function describeRun(repo: Repo, id: string): Markup {
    const { run = 0, landed } = repo.commits[id];
    return html`<p><b>${count(run, 'commit')} folded away</b></p>
        <p class="quiet">${landed ? 'Nothing in the graph starts or ends here.' : 'The middle of a long branch.'} Click to open up the newest five.</p>`;
}

/** Where a new commit came from. */
export function describeOrigin(repo: Repo, { where, time }: Happening): Markup {
    return html`<p class="quiet">${where && where !== repo.name ? `Made in ${where}` : 'Made outside the graph'}, ${ago(time)}</p>`;
}

export function describeSelection(n: number): Markup {
    return html`<p><b>${n} commits selected</b></p>
        <p class="quiet">Hover an action to see the result. Drag them to another lane, or to a new spot in this one.</p>`;
}

export function describeBranch(repo: Repo, layout: Layout, name: string): Markup {
    const own = layout.commits
        .filter(id => layout.laneOf[id] === name && layout.status[id] !== 'old')
        .reduce((n, id) => n + (repo.commits[id].run ?? 1), 0);
    const what = !name
        ? 'Make a branch to keep new commits.'
        : repo.branches[name].gone
          ? 'Its copy on the remote was deleted.'
          : name === repo.mainline
            ? 'The shared branch.'
            : own
              ? `${count(own, 'commit')} of its own.`
              : 'No commits of its own yet.';
    return html`<p><b>${name || 'Not on a branch'}</b></p><p class="quiet">${what} Hover an action to see the result.</p>`;
}

/** Files as links that open their changes. `open` names the attribute the graph looks for. */
export function describeFiles(files: readonly string[], open: 'change' | 'stashed'): Markup {
    const link = (file: string) =>
        open === 'change'
            ? html`<button type="button" data-change="${file}" title="Open changes">${file.split('/').pop()}</button>`
            : html`<button type="button" data-stashed="${file}" title="Open changes">${file.split('/').pop()}</button>`;
    return html`<ul class="files">${files.slice(0, LISTED_FILES).map(file => html`<li>${link(file)}</li>`)}${files.length > LISTED_FILES && html`<li class="quiet">and ${files.length - LISTED_FILES} more</li>`}</ul>`;
}

/** Which submodules a commit moves, from where to where. */
export function describeMoves(moves: readonly Move[]): Markup {
    const several = moves.length > 1,
        listed = moves.length > LISTED_MOVES ? moves.slice(0, LISTED_MOVES - 1) : moves;
    return html`${listed.map(
        ({ path, from, to, unpushed }) => html`<p><b>${!from ? 'Adds' : !to ? 'Removes' : 'Moves'} ${shortName(path)}</b>
            <span class="quiet">${from && to ? `from ${from} to ${to}` : to ? `at ${to}` : ''}</span>${unpushed && html` <span class="careful">Only you have that commit.</span>`}</p>`,
    )}
        ${moves.length > listed.length && html`<p>and ${moves.length - listed.length} more, listed below</p>`}
        <p class="quiet">${several ? 'Submodules are repositories of their own.' : 'A submodule is a repository of its own.'} Each commit here records which commit of ${several ? 'them' : 'it'} to use.</p>`;
}
