import { clamp } from './format';
import type { Layout, Place, Row } from './layout';

/** The distance between two commits at each level of detail: dots only, messages, and authors too. */
export const LEVELS = [54, 112, 190] as const;
/** Room on the right for the newest commit's message, or the files changed after it. */
const MARGIN = 170;
/** Room around the graph: for the tag or the count before its first commit, and for something short after its last. */
const BEFORE = 90,
    AFTER = 120;
/** The height of the day labels along the top. */
export const RULER = 28;
const NARROWEST = 0.3,
    WIDEST = 2.6;
const GLIDE = 460;

export interface Stage {
    readonly width: number;
    readonly height: number;
    /** What the panels at the bottom cover. */
    readonly covered: number;
    /** Where the buttons at the top right begin. */
    readonly toolsLeft: number;
}

/** Which part of the graph is in sight, and how much detail it has. */
export class Camera {
    /** How many pixels lie between two columns, relative to the middle level. */
    private zoom = 1;
    private x = 0;
    private y = RULER;
    /** Pushed aside for a moment, to show where a preview ends. */
    aside = 0;
    private glide = 0;

    /** `still` is for people who don't want things to move. */
    constructor(
        private readonly stage: Stage,
        private readonly changed: () => void,
        private readonly still: boolean,
    ) {}

    /** The width of the lane names on the left. */
    get gutter(): number {
        return this.stage.width < 620 ? 148 : this.stage.width > 1000 ? 236 : 206;
    }

    get column(): number {
        return LEVELS[1] * this.zoom;
    }

    /** Lanes grow just as messages appear. */
    get row(): number {
        return 48 + 50 * this.grown + 10 * clamp(0, (this.column - 78) / 40, 1);
    }

    private get grown(): number {
        return clamp(0, (this.column - 62) / 16, 1);
    }

    /** 0 shows dots, 1 adds messages, 2 adds authors. */
    get level(): 0 | 1 | 2 {
        return this.column < 78 ? 0 : this.column < 158 ? 1 : 2;
    }

    get dot(): number {
        return clamp(5.5, 5.5 + (this.column - 40) * 0.075, 11.5);
    }

    left(t: number): number {
        return this.x + this.aside + t * this.column;
    }

    /** The top of a row. */
    top(l: number): number {
        return this.y + l * this.row;
    }

    /** The point where a commit is drawn. */
    point({ t, l }: Place): [number, number] {
        return [this.left(t), this.top(l) + this.row * (0.42 + 0.15 * this.grown)];
    }

    /** Which row is at a height. */
    rowAt(y: number): number {
        return (y - this.y) / this.row;
    }

    /** Keeps the graph from leaving the screen. */
    clamp({ height, width }: Layout): void {
        const room = this.stage.height - RULER - this.stage.covered,
            needed = height * this.row + 44;
        this.y = needed <= room ? RULER : clamp(RULER + room - needed, this.y, RULER);
        // If all of it fits, all of it stays in sight, with room for what stands before the first commit and after the last
        const first = this.gutter + BEFORE,
            last = this.stage.width - AFTER - width * this.column;
        this.x = clamp(Math.min(first, last - 60), this.x, Math.max(first, last));
    }

    move(dx: number, dy: number): void {
        this.glide++;
        this.x += dx;
        this.y += dy;
        this.changed();
    }

    /** Moves everything sideways without anyone noticing, because columns were added on the left. */
    shiftColumns(columns: number): void {
        this.x -= columns * this.column;
    }

    /** Zooms around a point, which stays where it is. */
    zoomAround(factor: number, x: number): void {
        const t = (x - this.x) / this.column;
        this.zoom = clamp(NARROWEST, this.zoom * factor, WIDEST);
        this.x = x - t * this.column;
        this.changed();
    }

    zoomTo(level: 0 | 1 | 2, x: number): void {
        const from = this.zoom,
            to = LEVELS[level] / LEVELS[1];
        this.animate(260, part => {
            const now = from * (to / from) ** part;
            this.zoomAround(now / this.zoom, x);
        });
    }

    /** Glides until a column is in sight, a lane, or both. */
    show(t: number | undefined, row?: Pick<Row, 'top' | 'rows'>): void {
        const low = this.stage.height - this.stage.covered;
        let { x, y } = this;
        if (t !== undefined) {
            // Where it is going to be, once nothing is pushed aside any more
            const left = this.left(t) - this.aside,
                over = left + MARGIN - this.stage.width,
                under = this.gutter + 40 - left;
            x += over > 0 ? -over : Math.max(0, Math.min(under, -over));
        }
        if (row && (this.top(row.top) < RULER || this.top(row.top + row.rows) > low)) {
            y = Math.min(RULER, low - (row.top + row.rows) * this.row);
        }
        if (x !== this.x || y !== this.y) { this.glideTo(x, y); }
    }

    centre(t: number): void {
        this.glideTo(this.x + (this.gutter + this.stage.width) / 2 - this.left(t), this.y);
    }

    /** Starts where the newest commits are, with messages if there is room for them on every lane. */
    startAt(layout: Layout, current: Row | undefined): void {
        const low = this.stage.height - this.stage.covered;
        this.zoom = 1;
        if (RULER + layout.height * this.row > low) { this.zoom = LEVELS[0] / LEVELS[1]; }
        const start = this.gutter + BEFORE;
        this.x = this.stage.width - MARGIN - layout.width * this.column;
        // Either everything is in sight, or the first commit in sight isn't cut in half by the lane names
        this.x = this.x > start ? start : start - Math.ceil((start - this.x) / this.column) * this.column;
        this.y = RULER;
        if (current && this.top(current.top + current.rows) > low) { this.y = RULER - current.top * this.row; }
        this.clamp(layout);
        this.changed();
    }

    glideTo(x: number, y: number): void {
        const from = { x: this.x, y: this.y };
        this.animate(GLIDE, part => {
            this.x = from.x + (x - from.x) * part;
            this.y = from.y + (y - from.y) * part;
            this.changed();
        });
    }

    /** Runs from 0 to 1, slowing down at the end. A later movement takes over from an earlier one. */
    private animate(duration: number, step: (part: number) => void): void {
        const glide = ++this.glide,
            start = performance.now();
        const next = () => {
            if (glide !== this.glide) { return; }
            const part = this.still ? 1 : Math.min(1, (performance.now() - start) / duration);
            step(1 - (1 - part) ** 3);
            this.glide = glide;
            if (part < 1) { requestAnimationFrame(next); }
        };
        next();
    }
}
