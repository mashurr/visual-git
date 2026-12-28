import type { Commit } from '../shared/model';

/** A stretch shorter than this isn't worth folding. */
const FOLD = 4;
/** Commits shown before the oldest one that something depends on. */
const MARGIN = 3;

/** A commit known to lie further back on the main branch than what was read of it. */
export interface Distant {
    readonly id: string;
    /** How many of the main branch's commits come after it. */
    readonly depth: number;
}

/** Keeps the commits where something starts, ends or joins, and folds each quiet stretch between them into one entry. */
export class Fold<C extends Commit> {
    readonly result: Record<string, C> = {};
    private readonly keep: Set<string>;

    /** `keep` holds commits that never fold: the ends of branches, and those someone asked to see. */
    constructor(
        private readonly all: ReadonlyMap<string, C>,
        keep: Iterable<string>,
    ) {
        this.keep = new Set(keep);
        const children = new Map<string, number>();
        for (const commit of all.values()) {
            commit.parents
                .filter(parent => all.has(parent))
                .forEach(parent => {
                    children.set(parent, (children.get(parent) ?? 0) + 1);
                    if (parent !== commit.parents[0]) { this.keep.add(parent).add(commit.id); }
                });
        }
        children.forEach((n, id) => {
            if (n > 1) { this.keep.add(id); }
        });
    }

    /**
     * Folds the main branch back to the oldest commit that is needed, leaving its newest `open` commits as they are.
     * Returns how many of its commits were read or counted that way.
     */
    main(tip: string, open: number, distant: readonly Distant[]): number {
        const far = [...distant].sort((a, b) => a.depth - b.depth);
        const ids = this.follow(tip, id => far.some(d => d.id === id));
        const needed = ids.reduce((last, id, i) => (this.keep.has(id) ? i + 1 : last), 0);
        const length = far.length ? ids.length : Math.min(ids.length, Math.max(needed, open) + (open ? MARGIN : 0));
        this.stretch(ids.slice(0, length), Math.max(1, open), 0);
        let last = this.all.get(ids[length - 1]),
            depth = length;
        for (const { id, depth: at } of far) {
            const commit = this.all.get(id)!;
            if (last?.parents[0] && last.parents[0] !== id) { this.count(last.parents[0], at - depth, commit, [id]); }
            last = this.result[id] = commit;
            depth = at + 1;
        }
        return depth;
    }

    /** Folds the middle of a branch from `tip` back to where it joins what is already there. */
    branch(tip: string, open: number, within: ReadonlySet<string>): void {
        this.stretch(
            this.follow(tip, id => !within.has(id)),
            open,
            1,
        );
    }

    /** Adds an entry for commits that were only counted. `next` is the first one after them, or the last one before. */
    count(id: string, run: number, next: C, parents: readonly string[]): void {
        this.result[id] = { ...next, id, parents, subject: '', author: '', run };
    }

    /** The commits from `tip` back, up to one that is already in the result or where `stop` says so. */
    private follow(tip: string, stop: (id: string) => boolean): string[] {
        const ids: string[] = [];
        for (let id = tip; this.all.has(id) && !this.result[id] && !stop(id); id = this.all.get(id)!.parents[0]) { ids.push(id); }
        return ids;
    }

    /** Folds a line, newest first, leaving its first `open` and last `end` commits as they are. */
    private stretch(ids: readonly string[], open: number, end: number): void {
        const stays = (i: number) => i < open || i >= ids.length - end || this.keep.has(ids[i]);
        for (let i = 0; i < ids.length;) {
            let next = i;
            while (next < ids.length && !stays(next)) { next++; }
            const run = next - i,
                commit = this.all.get(ids[i])!;
            if (run >= FOLD) {
                this.result[ids[i]] = { ...commit, parents: this.all.get(ids[next - 1])!.parents.slice(0, 1), run };
                i = next;
            } else {
                this.result[ids[i]] = commit;
                i++;
            }
        }
    }
}
