import type { Branch, Worktree } from './model';

const WEEK = 7 * 24 * 3600e3;

/** What someone did to the graph's list of lanes. */
export interface LaneChoices {
    /** Shown until taken out again: picked from the list, or a branch that was just left. */
    readonly added: ReadonlySet<string>;
    /** Taken out although it is being worked on. */
    readonly hidden: ReadonlySet<string>;
    /** Something happened on it since the graph was opened. */
    readonly fresh: ReadonlySet<string>;
}

export interface LaneInput {
    readonly branches: ReadonlyMap<string, Branch>;
    readonly worktrees: readonly Worktree[];
    readonly head?: string;
    readonly mainline?: string;
    readonly choices: LaneChoices;
    /** How many lanes fit. */
    readonly room: number;
    readonly now: number;
}

/** The last thing that happened on a branch: a commit, or a file saved in the folder it is open in. */
export function lastChange(branch: Branch, worktrees: readonly Worktree[]): number {
    const folder = worktrees.find(w => w.branch === branch.name);
    return Math.max(branch.time, folder?.changed.length ? (folder.editedAt ?? 0) : 0);
}

/**
 * Which branches get a lane, top to bottom: the one you're on, then the ones being worked on and the ones where
 * something happened, latest change first. No branch has a fixed place.
 */
export function pickLanes({ branches, worktrees, head, mainline, choices, room, now }: LaneInput): { lanes: string[]; more: number } {
    const done = (b: Branch) => !!b.merged && b.name !== mainline;
    const working = [...branches.values()]
        .filter(b => {
            const folder = worktrees.find(w => w.branch === b.name);
            return folder && !folder.current && (folder.changed.length > 0 || (!done(b) && now - lastChange(b, worktrees) < WEEK));
        })
        .map(b => b.name);
    const latestFirst = (names: Iterable<string>) =>
        [...new Set(names)]
            .flatMap(name => branches.get(name) ?? [])
            .filter(b => b.name !== head)
            .sort((a, b) => lastChange(b, worktrees) - lastChange(a, worktrees))
            .map(b => b.name);
    const fresh = [...choices.fresh].filter(name => {
        const b = branches.get(name);
        return b && !done(b);
    });
    const candidates = latestFirst([...working, ...fresh]).filter(name => !choices.hidden.has(name));
    const shown = candidates.slice(0, Math.max(0, room - 1));
    const lanes = latestFirst([...shown, ...choices.added]);
    return {
        lanes: head && branches.has(head) ? [head, ...lanes] : lanes,
        more: working.filter(name => name !== head && !choices.hidden.has(name) && !lanes.includes(name)).length,
    };
}
