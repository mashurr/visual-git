import type { Repo } from './model';

/** How many colors there are besides the main branch's own. */
const COLORS = 6;

/** Gives every branch a color, by number. It keeps that in every tab, for as long as one of them is open. */
export class Colors {
    private readonly given = new Map<string, number>();

    /** The colors of the branches in a graph. New ones get the color that is used least there. */
    for({ lanes, mainline }: Repo): Record<string, number> {
        if (mainline) { this.given.set(mainline, 0); }
        for (const { name } of lanes) {
            if (this.given.has(name)) { continue; }
            const used = lanes.map(l => this.given.get(l.name)),
                times = (color: number) => used.filter(c => c === color).length;
            const colors = Array.from({ length: COLORS }, (_, i) => i + 1);
            this.given.set(
                name,
                colors.reduce((best, color) => (times(color) < times(best) ? color : best)),
            );
        }
        return Object.fromEntries(this.given);
    }
}
