import { line, type Repo } from '../src/shared/model';
import type { Layout, Place } from './layout';
import type { Overlay } from './overlay';

const DURATION = 460;

type Moving = Place & { /** Fades in, from 0 to 1. */ readonly shown?: number };

/** Moves everything in the graph from where it was to where it goes. */
export class Motion {
    /** Where things are right now. */
    places: Readonly<Record<string, Moving>> = {};
    private from: Readonly<Record<string, Moving>> = {};
    private to: Readonly<Record<string, Place>> = {};
    private start = 0;

    constructor(
        private readonly changed: () => void,
        private readonly still: boolean,
    ) {}

    /**
     * Starts moving to a new layout. `shift` is how many columns came or went on the left. Commits that are new come from
     * where a preview showed them, or else from their parent.
     */
    go(layout: Layout, repo: Repo, shift: number, preview?: Overlay): void {
        const targets = placesOf(layout),
            before = this.places,
            shown = preview && matchPreview(repo, preview);
        const known = (id: string): Moving | undefined =>
            before[id] && (id.startsWith('lane:') ? before[id] : { ...before[id], t: before[id].t + shift });
        const from: Record<string, Moving> = {};
        for (const [key, place] of Object.entries(targets)) {
            const ghost = shown?.[key],
                parent = repo.commits[key]?.parents.map(known).find(p => p);
            from[key] = ghost ? { ...ghost, t: ghost.t + shift, shown: 1 } : (known(key) ?? { ...(parent ?? place), shown: 0 });
        }
        this.from = from;
        this.to = targets;
        this.start = this.still || !Object.keys(before).length ? -Infinity : performance.now();
        this.step();
    }

    /** Puts everything in its place at once. */
    jump(layout: Layout): void {
        this.to = placesOf(layout);
        this.start = -Infinity;
        this.step();
    }

    private step(): void {
        const part = Math.min(1, (performance.now() - this.start) / DURATION),
            eased = 1 - (1 - part) ** 3;
        if (part === 1) {
            this.places = this.to;
        } else {
            this.places = Object.fromEntries(
                Object.entries(this.to).map(([key, { t, l }]) => {
                    const from = this.from[key],
                        shown = from.shown ?? 1;
                    return [
                        key,
                        { t: from.t + (t - from.t) * eased, l: from.l + (l - from.l) * eased, shown: shown + (1 - shown) * eased },
                    ];
                }),
            );
            requestAnimationFrame(() => this.step());
        }
        this.changed();
    }
}

/** Lanes move too; for those, `t` holds how many rows they take. */
function placesOf(layout: Layout): Record<string, Place> {
    return { ...layout.places, ...Object.fromEntries(layout.rows.map(r => [`lane:${r.name}`, { t: r.rows, l: r.top }])) };
}

/** The commits that a preview promised have their real ids now. Branch by branch, they are the newest ones. */
function matchPreview(repo: Repo, { plan, places }: Overlay): Record<string, Place> {
    const found: Record<string, Place> = {};
    for (const branch of new Set(plan.fresh.map(f => f.branch))) {
        const promised = line(plan.after.commits, plan.after.branches[branch]?.local),
            real = line(repo.commits, repo.branches[branch]?.local);
        for (let i = 1; i <= Math.min(promised.length, real.length); i++) {
            const place = places[promised[promised.length - i]];
            if (place) { found[real[real.length - i]] = place; }
        }
    }
    return found;
}
