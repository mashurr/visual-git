import { changes, tipOf, type Repo, type Stash } from '../src/shared/model';
import type { Operation } from '../src/shared/operations';
import type { Plan } from '../src/shared/plan';
import type { Flag, Layout, Place, Row } from './layout';

/** Uncommitted files of a folder, where a step would put them. */
export interface Pill {
    readonly folder: string;
    readonly lane: string;
    readonly place?: Place;
    readonly count: number;
    /** There would be more of them than now. */
    readonly gains: boolean;
}

/** What a step would change, laid over the graph as it is. Nothing that is in sight moves for it. */
export interface Overlay {
    readonly plan: Plan;
    /** Commits and branches that would come into being, and where. */
    readonly places: Readonly<Record<string, Place>>;
    readonly laneOf: Readonly<Record<string, string>>;
    /** Branches that would be new in the graph, below the others. */
    readonly rows: readonly Row[];
    /** Commits that would no longer be on any branch here. */
    readonly gone: ReadonlySet<string>;
    /** Flags that would be somewhere else. */
    readonly flags: readonly { readonly place: Place; readonly flag: Flag }[];
    /** The flags they stand for, which aren't drawn meanwhile. */
    readonly moved: ReadonlySet<string>;
    /** The branch that would be checked out, if that changes. */
    readonly switchedTo?: string;
    readonly pills: readonly Pill[];
    readonly stashed: readonly Stash[];
    readonly unstashed: ReadonlySet<string>;
    /** Where it would stop because files clash, between which two commits. */
    readonly clash?: { readonly place: Place; readonly files: number; readonly sides: readonly string[] };
}

interface ClashPreview {
    readonly files: number;
    /** The branch it would stop on, and the two commits it can't join. */
    readonly lane: string;
    readonly sides: readonly string[];
}

/** Compares the graph with what a step would make of it. */
export function overlay(layout: Layout, repo: Repo, plan: Plan, clash?: ClashPreview): Overlay {
    const { after } = plan,
        ends: Record<number, number> = {};
    for (const id of layout.commits) {
        const { t, l } = layout.places[id];
        ends[l] = Math.max(ends[l] ?? -1, t);
    }
    const rows: Row[] = after.lanes
        .filter(({ name }) => !layout.rows.some(r => r.name === name))
        .map(({ name }, i) => ({ name, top: layout.height + i, rows: 1 }));
    const topOf = (lane: string) => [...layout.rows, ...rows].find(r => r.name === lane)?.top;
    const places: Record<string, Place> = {},
        laneOf: Record<string, string> = {};
    const at = (id: string | undefined): Place | undefined => (id === undefined ? undefined : (places[id] ?? layout.places[id]));
    const next = (l: number, after: readonly (string | undefined)[]) =>
        Math.max((ends[l] ?? -1) + 1, ...after.map(id => (at(id)?.t ?? -1) + 1));

    if (clash) {
        const l = topOf(clash.lane) ?? layout.height;
        return {
            plan,
            places,
            laneOf,
            rows,
            gone: new Set(),
            flags: [],
            moved: new Set(),
            pills: [],
            stashed: [],
            unstashed: new Set(),
            clash: { place: { t: next(l, clash.sides), l }, files: clash.files, sides: clash.sides },
        };
    }

    for (const { id, branch } of plan.fresh) {
        const l = topOf(branch);
        if (l === undefined) { continue; }
        places[id] = { t: next(l, after.commits[id].parents), l };
        laneOf[id] = branch;
        ends[l] = places[id].t;
    }
    for (const { name, top } of rows) {
        const tip = after.branches[name]?.local;
        if (tip && !places[tip] && at(tip)) { places[`stub:${name}`] = { t: at(tip)!.t + 1, l: top }; }
    }

    const flags: { place: Place; flag: Flag }[] = [],
        moved = new Set<string>();
    const put = (key: string, id: string | undefined, flag: Omit<Flag, 'key' | 'value'>) => {
        const place = at(id);
        moved.add(key);
        if (place) { flags.push({ place, flag: { ...flag, key, value: '' } }); }
    };
    const switched = after.head.branch !== repo.head.branch;
    if (switched || after.head.id !== repo.head.id) {
        put('head', after.head.id, { kind: 'head', text: after.head.branch ? 'HEAD' : 'HEAD (no branch)' });
    }
    for (const folder of after.worktrees.filter(w => !w.current)) {
        const was = repo.worktrees.find(w => w.path === folder.path);
        if (was?.head !== folder.head || was?.branch !== folder.branch) {
            put(`folder:${folder.path}`, folder.head, { kind: 'folder', text: folder.name, lane: folder.branch });
        }
    }
    repo.worktrees.filter(w => !after.worktrees.some(a => a.path === w.path)).forEach(w => moved.add(`folder:${w.path}`));
    for (const { name, remote, remoteRef } of Object.values(after.branches)) {
        if (remote !== repo.branches[name]?.remote) {
            put(`remote:${name}`, remote, { kind: 'remote', text: remoteRef?.split('/')[0] ?? 'origin', lane: name });
        }
    }
    for (const [name, id] of Object.entries(after.tags)) {
        if (repo.tags[name] !== id) { put(`tag:${name}`, id, { kind: 'tag', text: name }); }
    }
    Object.keys(repo.tags)
        .filter(name => !after.tags[name])
        .forEach(name => moved.add(`tag:${name}`));
    const pin = after.outer?.staged ?? after.outer?.pinned;
    if (pin !== (repo.outer?.staged ?? repo.outer?.pinned)) { put('pin', pin, { kind: 'pin', text: 'used from now on' }); }

    return {
        plan,
        places,
        laneOf,
        rows,
        flags,
        moved,
        gone: goneFrom(repo, after, layout),
        switchedTo: switched ? (after.head.branch ?? '') : undefined,
        pills: movedFiles(repo, after, topOf, at),
        stashed: after.stashes.filter(s => !repo.stashes.some(o => o.id === s.id)),
        unstashed: new Set(repo.stashes.filter(s => !after.stashes.some(o => o.id === s.id)).map(s => s.id)),
    };
}

/** Commits on some branch here now that wouldn't be afterwards. */
function goneFrom(repo: Repo, after: Repo, layout: Layout): Set<string> {
    const reach = (from: Repo) => {
        const seen = new Set<string>(),
            stack = [from.head.id, ...Object.values(from.branches).map(b => b.local), ...from.worktrees.map(w => w.head)];
        while (stack.length) {
            const id = stack.pop();
            if (id && from.commits[id] && !seen.has(id)) {
                seen.add(id);
                stack.push(...from.commits[id].parents);
            }
        }
        return seen;
    };
    const before = reach(repo),
        left = reach(after);
    return new Set(layout.commits.filter(id => before.has(id) && !left.has(id)));
}

function movedFiles(repo: Repo, after: Repo, topOf: (lane: string) => number | undefined, at: (id: string) => Place | undefined): Pill[] {
    const paths = new Set([...repo.worktrees, ...after.worktrees].map(w => w.path));
    return [...paths].flatMap((folder): Pill[] => {
        const [was, now] = [repo, after].map(r => r.worktrees.find(w => w.path === folder)),
            lane = now?.branch ?? was?.branch ?? '';
        if ((changes(was) === changes(now) && was?.head === now?.head && was?.branch === now?.branch) || (!changes(was) && !changes(now))) {
            return [];
        }
        const place = now && changes(now) ? at(now.head) : undefined,
            l = topOf(lane);
        return [
            {
                folder,
                lane,
                count: changes(now),
                gains: changes(now) > changes(was),
                place: place && l !== undefined ? { t: place.t + 1, l } : undefined,
            },
        ];
    });
}

/** Where a step would stop because files clash: between the end of a branch and what it can't take in. */
export function clashOf(repo: Repo, op: Operation, files: number): ClashPreview | undefined {
    const tip = (ref: string) => tipOf(repo, ref) ?? '';
    switch (op.kind) {
        case 'merge':
            return { files, lane: op.into, sides: [tip(op.into), tip(op.from)] };
        case 'rebase':
            return { files, lane: op.branch, sides: [op.at ?? tip(op.onto), tip(op.branch)] };
        case 'pull':
            return { files, lane: op.branch, sides: [tip(op.branch), repo.branches[op.branch]?.remote ?? ''] };
        case 'copy':
            return { files, lane: op.to, sides: [tip(op.to), op.commits[op.commits.length - 1]] };
        case 'revert':
            return { files, lane: repo.head.branch ?? '', sides: [repo.head.id, op.commit] };
        default:
            return undefined;
    }
}
