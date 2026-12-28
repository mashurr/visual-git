import type { Happening } from '../src/shared/protocol';

/** How long something stays marked as new once it is in sight, and how long it takes to fade. */
const STAYS = 9000,
    FADES = 900;

/** Remembers what came from outside and nobody has looked at yet. */
export class Novelty {
    /** By commit id, or `branch:` and a name for a branch without new commits. */
    private readonly news = new Map<string, Happening>();
    private readonly seen = new Map<string, number>();
    private timer = 0;
    /** Nothing fades while nobody can see it. */
    visible = true;

    constructor(private readonly changed: () => void) {}

    add(happening: Happening): void {
        const keys = happening.commits.length ? happening.commits : happening.branch ? [`branch:${happening.branch}`] : [];
        for (const key of keys) {
            this.news.set(key, happening);
            this.seen.delete(key);
        }
    }

    of(key: string): Happening | undefined {
        return this.news.get(key);
    }

    /** From 1 to 0: how new something still looks. The clock starts when it is first in sight. */
    newness(key: string, inSight: boolean): number {
        if (!this.news.has(key)) { return 0; }
        if (!inSight || !this.visible) { return 1; }
        const now = Date.now();
        if (!this.seen.has(key)) { this.seen.set(key, now); }
        const left = STAYS - (now - this.seen.get(key)!);
        if (left <= 0) {
            this.news.delete(key);
            this.seen.delete(key);
            return 0;
        }
        clearTimeout(this.timer);
        this.timer = window.setTimeout(this.changed, left < FADES ? 30 : Math.min(left - FADES, 500));
        return Math.min(1, left / FADES);
    }

    /** Someone pointed at a commit, or at a branch. It fades right away. */
    looked(where: { readonly commit?: string; readonly branch?: string }): void {
        for (const [key, { branch }] of this.news) {
            if (key === where.commit || (where.branch !== undefined && branch === where.branch)) {
                this.seen.set(key, Math.min(this.seen.get(key) ?? Infinity, Date.now() - STAYS + FADES));
            }
        }
        this.changed();
    }
}
