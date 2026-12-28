import { count, line, onlyIn, reachable, shortName, tipOf, weigh, changes, type Commit, type Repo } from '../src/shared/model';

/** A place in the graph: how many commits from the left, and which row. */
export interface Place {
    readonly t: number;
    readonly l: number;
}

/** Where a commit is known: on a remote, only here, only on the remote, or replaced by a newer copy. */
export type Status = 'pushed' | 'local' | 'incoming' | 'old';

export interface Row {
    /** The branch, or empty for commits without one. */
    readonly name: string;
    /** Its first row, and how many it takes. */
    readonly top: number;
    readonly rows: number;
}

/** Something that points at a commit. */
export interface Flag {
    /** Unique: the kind and the name, such as `tag:v1.0`. */
    readonly key: string;
    readonly kind: 'head' | 'folder' | 'remote' | 'tag' | 'tags' | 'pin' | 'pins';
    readonly text: string;
    /** The branch whose color it has. */
    readonly lane?: string;
    /** The branch, folder path, tag or commit it stands for. */
    readonly value: string;
    readonly title?: string;
}

/** Where a branch left the main branch, while that isn't in the graph. */
export interface Start {
    readonly lane: string;
    readonly commit: string;
    /** How many commits the main branch has got since. */
    readonly newer: number;
}

export interface Layout {
    readonly rows: readonly Row[];
    /** How many rows and columns there are. */
    readonly height: number;
    readonly width: number;
    /** The commits that are drawn, oldest first. */
    readonly commits: readonly string[];
    /** Places of commits and flags, and of uncommitted files (`files:` and the folder's path) and empty branches (`stub:` and the name). */
    readonly places: Readonly<Record<string, Place>>;
    /** The branch each commit is drawn on. */
    readonly laneOf: Readonly<Record<string, string>>;
    readonly status: Readonly<Record<string, Status>>;
    readonly flags: Readonly<Record<string, readonly Flag[]>>;
    readonly starts: readonly Start[];
    /** Commits that a merge brought in from the main branch, while that isn't in the graph. */
    readonly fromMain: ReadonlySet<string>;
}

/** Places every commit: one lane per branch, time from left to right, and commits that don't depend on each other may share a column. */
export function layOut(repo: Repo): Layout {
    const { commits } = repo,
        names = repo.lanes.map(l => l.name);
    const mainShown = !!repo.mainline && names.includes(repo.mainline);
    const main = repo.mainline ? repo.branches[repo.mainline] : undefined;
    const trunk = new Set([...line(commits, main?.local), ...line(commits, main?.remote)]);
    const chains = claim(repo, names, mainShown ? new Set() : trunk);
    const shown = new Set(chains.flatMap(c => c.ids));
    const order = inOrder(commits, shown);

    const columns: Record<string, number> = {},
        chainOf = new Map(chains.flatMap(c => c.ids.map(id => [id, c] as const))),
        ends = new Map<Chain, number>();
    let column = 0;
    for (const id of order) {
        const chain = chainOf.get(id)!;
        column = Math.max(column, (ends.get(chain) ?? -1) + 1, ...commits[id].parents.map(p => (columns[p] ?? -1) + 1));
        columns[id] = column;
        ends.set(chain, column);
    }

    const pending = new Set(
        repo.worktrees.filter(w => changes(w) && !w.stopped).map(w => (w.current ? (repo.head.branch ?? '') : w.branch)),
    );
    const rows: Row[] = [],
        rowOf = new Map<Chain, number>();
    let height = 0;
    for (const name of names) {
        const [own, theirs] = [chains.find(c => c.lane === name && c.own), chains.find(c => c.lane === name && !c.own)];
        if (own) { rowOf.set(own, height); }
        // The remote's newer commits simply go on where the branch ends, unless changed files are drawn there
        const goesOn = own && theirs && commits[theirs.ids[0]].parents[0] === own.ids.at(-1) && !pending.has(name);
        const below = !!theirs && !goesOn;
        if (theirs) { rowOf.set(theirs, below ? height + 1 : height); }
        rows.push({ name, top: height, rows: below ? 2 : 1 });
        height += below ? 2 : 1;
    }

    const places: Record<string, Place> = {},
        laneOf: Record<string, string> = {};
    for (const id of order) {
        const chain = chainOf.get(id)!;
        places[id] = { t: columns[id], l: rowOf.get(chain)! };
        laneOf[id] = chain.lane;
    }
    const status = statusOf(repo, order);
    let width = column;
    for (const { name, top } of rows) {
        const tip = name ? (repo.branches[name]?.local ?? repo.branches[name]?.remote) : repo.head.id;
        if (tip && places[tip] && laneOf[tip] !== name) { places[`stub:${name}`] = { t: columns[tip] + 1, l: top }; }
    }
    for (const folder of repo.worktrees) {
        const lane = folder.current ? (repo.head.branch ?? '') : folder.branch,
            row = rows.find(r => r.name === lane);
        const tip = folder.current ? repo.head.id : folder.head;
        if (row && places[tip] && (changes(folder) || folder.stopped)) {
            // What a stopped merge is going to make comes after both of its sides
            const t = Math.max(columns[tip], columns[folder.stopped?.theirs ?? ''] ?? 0) + 1;
            places[`files:${folder.path}`] = { t, l: row.top };
            width = Math.max(width, t);
        }
    }
    const flags = readFlags(repo, places, status, laneOf);
    for (const id in flags) {
        flags[id].forEach(flag => {
            places[flag.key] = places[id];
        });
    }

    const mainTip = main?.remote ?? main?.local;
    const starts =
        mainShown || !mainTip
            ? []
            : chains.flatMap(({ lane, own, ids: [first] }) => {
                  const parent = commits[first].parents[0],
                      onTrunk = trunk.has(first);
                  if ((!onTrunk && !trunk.has(parent)) || shown.has(parent) || (!own && rowsHaveOwn(chains, lane))) { return []; }
                  const tip = tipOf(repo, lane) ?? repo.branches[lane]?.remote ?? repo.head.id;
                  return { lane, commit: first, newer: weigh(commits, onlyIn(repo, mainTip, tip)) };
              });
    const fromMain = new Set(mainShown ? [] : order.filter(id => commits[id].parents.slice(1).some(p => trunk.has(p))));
    return { rows, height, width, commits: order, places, laneOf, status, flags, starts, fromMain };
}

/** Commits of one branch that follow each other, oldest first: its own, or those only its remote has. */
interface Chain {
    readonly lane: string;
    readonly own: boolean;
    readonly ids: readonly string[];
}

function rowsHaveOwn(chains: readonly Chain[], lane: string): boolean {
    return chains.some(c => c.lane === lane && c.own);
}

/**
 * Decides which branch each commit is drawn on. Shared history belongs to the main branch, or else to the branch that ends
 * there. What is checked out without a branch only gets what nobody else has.
 */
function claim(repo: Repo, names: readonly string[], hidden: ReadonlySet<string>): Chain[] {
    const { commits, head, branches, mainline = '' } = repo;
    const taken = new Set<string>(),
        claimed = new Set<string>(),
        chains: Chain[] = [];
    const local = (name: string) => (name ? branches[name]?.local : head.id);
    const take = (lane: string, tip: string | undefined, own: boolean) => {
        const ids: string[] = [];
        for (let id = tip; id && commits[id] && !taken.has(id) && (id === tip || !hidden.has(id)); id = commits[id].parents[0]) {
            ids.unshift(id);
            taken.add(id);
            if (hidden.has(id)) { break; }
        }
        if (ids.length) { chains.push({ lane, own, ids }); }
    };
    const madeAt = new Map(repo.lanes.map(l => [l.name, l.madeAt ?? 0]));
    /** Below zero if the first one is the older branch. One that is on a remote has probably been around for longer. */
    const byAge = (a: string, b: string) =>
        madeAt.get(a)! - madeAt.get(b)! || Number(!!branches[b]?.remote) - Number(!!branches[a]?.remote);
    const visit = (name: string) => {
        if (claimed.has(name)) { return; }
        claimed.add(name);
        const own = line(commits, local(name));
        // A branch that ends somewhere on this one owns the part up to there. If both end there, the older one does
        names
            .filter(other => other && name !== mainline && !claimed.has(other) && own.includes(local(other) ?? ''))
            .filter(other => local(other) !== local(name) || byAge(other, name) < 0)
            .sort((a, b) => own.indexOf(local(a)!) - own.indexOf(local(b)!) || byAge(a, b))
            .forEach(visit);
        take(name, local(name), true);
        take(name, branches[name]?.remote, !local(name));
    };
    [mainline, ...names.filter(Boolean), ''].filter(name => names.includes(name)).forEach(visit);
    return chains;
}

/** By time, but never before a parent: clocks aren't always right. */
function inOrder(commits: Readonly<Record<string, Commit>>, ids: ReadonlySet<string>): string[] {
    const order: string[] = [],
        placed = new Set<string>();
    const place = (id: string) => {
        const waiting = [id];
        while (waiting.length) {
            const next = waiting[waiting.length - 1];
            const parents = placed.has(next) ? [] : commits[next].parents.filter(p => ids.has(p) && !placed.has(p));
            if (parents.length) {
                waiting.push(...parents);
            } else {
                waiting.pop();
                if (!placed.has(next)) {
                    placed.add(next);
                    order.push(next);
                }
            }
        }
    };
    [...ids].sort((a, b) => commits[a].time - commits[b].time).forEach(place);
    return order;
}

/** Where each of these commits is known. */
export function statusOf(repo: Repo, ids: readonly string[]): Record<string, Status> {
    const { commits, branches } = repo;
    const here = reachable(commits, [repo.head.id, ...Object.values(branches).map(b => b.local), ...repo.worktrees.map(w => w.head)]);
    const remote = reachable(
        commits,
        Object.values(branches).map(b => b.remote),
    );
    const old = new Set(repo.lanes.filter(l => l.rewritten).flatMap(l => onlyIn(repo, branches[l.name]?.remote, branches[l.name]?.local)));
    return Object.fromEntries(
        ids.map(id => [id, !here.has(id) ? (old.has(id) ? 'old' : 'incoming') : commits[id].pushed || remote.has(id) ? 'pushed' : 'local']),
    );
}

function readFlags(
    repo: Repo,
    places: Readonly<Record<string, Place>>,
    status: Readonly<Record<string, Status>>,
    laneOf: Readonly<Record<string, string>>,
): Record<string, Flag[]> {
    const flags: Record<string, Flag[]> = {},
        shown = new Set(repo.lanes.map(l => l.name));
    const add = (id: string | undefined, flag: Flag) => {
        if (id && places[id]) { (flags[id] ??= []).push(flag); }
    };
    add(repo.head.id, { key: 'head', kind: 'head', text: repo.head.branch ? 'HEAD' : 'HEAD (no branch)', value: '' });
    for (const folder of repo.worktrees.filter(w => !w.current && (!w.branch || shown.has(w.branch)))) {
        add(folder.head, {
            key: `folder:${folder.path}`,
            kind: 'folder',
            text: folder.name,
            lane: folder.branch ?? laneOf[folder.head],
            value: folder.path,
        });
    }
    const { outer } = repo;
    if (outer) {
        const pinned = outer.staged ?? outer.pinned,
            by = shortName(outer.branch);
        add(pinned, { key: 'pin', kind: 'pin', text: `${by} uses this`, value: pinned ?? '' });
        for (const id of Object.keys(outer.others).filter(id => id !== pinned)) {
            const users = outer.others[id].map(shortName);
            add(id, {
                key: `pins:${id}`,
                kind: 'pins',
                text: '',
                value: id,
                title: `${users.join(' and ')} ${users.length > 1 ? 'use' : 'uses'} this commit`,
            });
        }
    }
    for (const { name } of repo.lanes) {
        const branch = repo.branches[name],
            remote = repo.remotes.find(r => branch?.remoteRef?.startsWith(`${r}/`)) ?? 'origin';
        if (branch?.remote && branch.remote !== branch.local) {
            add(branch.remote, {
                key: `remote:${name}`,
                kind: 'remote',
                text: status[branch.remote] === 'old' ? `${remote}, old version` : remote,
                lane: name,
                value: name,
            });
        }
    }
    const tags: Record<string, string[]> = {};
    Object.entries(repo.tags).forEach(([name, id]) => (tags[id] ??= []).push(name));
    for (const [id, names] of Object.entries(tags)) {
        if (names.length > 2) {
            add(id, { key: `tags:${id}`, kind: 'tags', text: count(names.length, 'tag'), value: id, title: names.join(', ') });
        } else {
            names.forEach(name => add(id, { key: `tag:${name}`, kind: 'tag', text: name, value: name }));
        }
    }
    return flags;
}
