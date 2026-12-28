import { changes, count, shortName, type Repo } from '../src/shared/model';
import { RULER, type Camera, type Stage } from './camera';
import { ago, cut, dayName, textWidth, twoLines } from './format';
import { CLOUD, FOLDER, OPEN, PEN, PIN } from './icons';
import type { Flag, Layout, Place, Status } from './layout';
import { html, type Markup } from './markup';
import type { Overlay } from './overlay';

/** Room for the messages of the last commits. */
const WIDEST_MESSAGE = [0, 190, 230];

/** Everything that decides what the graph looks like at one moment. */
export interface Scene {
    readonly repo: Repo;
    readonly layout: Layout;
    /** Where things are right now: on their way to their place, and maybe still fading in. */
    readonly places: Readonly<Record<string, Place & { readonly shown?: number }>>;
    readonly camera: Camera;
    readonly stage: Stage;
    readonly color: (lane: string) => string;
    readonly overlay?: Overlay;
    readonly selected: readonly string[];
    /** Whether the selection can grow at its two ends. */
    readonly grows: readonly [boolean, boolean];
    readonly hovered?: string;
    /** Only this branch is bright. */
    readonly focused?: string;
    readonly drag?: {
        /** Where it could be dropped. */
        readonly lanes: ReadonlySet<string>;
        readonly lane?: string;
        readonly commit?: string;
        /** The changed files that are being dragged, by folder. */
        readonly files?: string;
        readonly box?: readonly [number, number, number, number];
    };
    /** The stash under the pointer, and where its label is. */
    readonly stash?: { readonly base: string; readonly at: readonly [number, number] };
    /** How new something still looks, from 1 to 0. */
    readonly newness: (key: string, inSight: boolean) => number;
    /** Where a dragged stash or the shelf can be pointed at. */
    readonly shelf?: { readonly added?: readonly [number, number]; readonly removed?: readonly [number, number] };
}

/** Something under the pointer. */
export interface Spot {
    readonly id: string;
    readonly x: number;
    readonly y: number;
    /** A folded stretch, not a single commit. */
    readonly run: boolean;
}

export interface Drawing {
    readonly svg: Markup;
    readonly spots: readonly Spot[];
}

/** Draws the graph. */
export function draw(scene: Scene): Drawing {
    return new Painter(scene).paint();
}

const f = (n: number) => n.toFixed(1);

/** Puts one drawing together. Later layers lie over earlier ones. */
class Painter {
    private readonly ground: Markup[] = [];
    private readonly lines: Markup[] = [];
    private readonly marks: Markup[] = [];
    private readonly nodes: Markup[] = [];
    private readonly flags: Markup[] = [];
    private readonly texts: Markup[] = [];
    private readonly spots: Spot[] = [];
    /** Where the flags under a commit end, so that a preview can go on after them. */
    private readonly flagEnds = new Map<string, number>();
    /** Where `new` goes on each lane: at the end of its line. */
    private readonly fresh = new Map<string, { x: number; y: number; newness: number }>();
    private readonly dot: number;
    private readonly level: 0 | 1 | 2;

    constructor(private readonly scene: Scene) {
        this.dot = scene.camera.dot;
        this.level = scene.camera.level;
    }

    paint(): Drawing {
        this.drawLanes();
        this.drawLines();
        this.drawStarts();
        this.drawFiles();
        this.drawSelection();
        this.drawCommits();
        this.drawPauses();
        this.drawFlags();
        this.drawMessages();
        this.drawOverlay();
        this.drawTargets();
        this.drawNew();
        this.drawOlder();
        const ruler = this.drawDays();
        this.drawSignposts();
        const layers = [this.ground, this.lines, this.marks, this.nodes, this.flags, this.texts, ruler];
        return {
            spots: this.spots,
            svg: html`<defs>${[
                ['go', 'var(--focus)'],
                ['copy', 'var(--muted)'],
            ].map(
                ([name, color]) =>
                    html`<marker id="arrow-${name}" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M1,1l5,3l-5,3" fill="none" stroke="${color}" stroke-width="1.5"/></marker>`,
            )}</defs>${layers.map(layer => html`<g>${layer}</g>`)}`,
        };
    }

    // Lanes

    private drawLanes(): void {
        const { camera, stage, layout, overlay, drag, color, places } = this.scene;
        for (const { name } of layout.rows) {
            const place = places[`lane:${name}`],
                look = this.laneLook(name);
            if (!place) { continue; }
            const y = camera.top(place.l),
                height = place.t * camera.row;
            this.ground
                .push(html`<rect class="band ${look}" style="--c:${color(name)}" x="${camera.gutter}" y="${f(y)}" width="${stage.width - camera.gutter}" height="${f(height)}"/>
                <line class="rule" x1="${camera.gutter}" x2="${stage.width}" y1="${f(y + height)}" y2="${f(y + height)}"/>`);
        }
        for (const { name, top } of overlay?.rows ?? []) {
            this.ground.push(
                html`<rect class="band target" style="--c:${color(name)}" x="${camera.gutter}" y="${f(camera.top(top))}" width="${stage.width - camera.gutter}" height="${f(camera.row)}"/>`,
            );
            this.texts.push(
                html`<text class="message fresh" style="--c:${color(name)}" x="${camera.gutter + 12}" y="${f(camera.top(top + 0.5) + 4)}">${shortName(name)}</text>`,
            );
        }
        if (drag?.box) {
            const [x0, y0, x1, y1] = drag.box;
            this.marks.push(
                html`<rect class="box" x="${f(Math.min(x0, x1))}" y="${f(Math.min(y0, y1))}" width="${f(Math.abs(x1 - x0))}" height="${f(Math.abs(y1 - y0))}" rx="4"/>`,
            );
        }
    }

    private laneLook(name: string): '' | 'hit' | 'open' | 'target' | 'current' {
        const { drag, overlay, repo } = this.scene,
            current = repo.head.branch ?? '';
        if (drag?.lane === name) { return 'hit'; }
        if (drag?.lanes.has(name)) { return 'open'; }
        if (overlay?.switchedTo !== undefined) { return overlay.switchedTo === name ? 'target' : ''; }
        return name === current ? 'current' : '';
    }

    /** A message's outline has the color of the lane behind it, or the lines would show through. */
    private halo(lane: string): string {
        const share = { '': '', hit: '16%', open: '6%', target: '14%', current: 'var(--band)' }[this.laneLook(lane)];
        return share && `--halo:color-mix(in srgb,${this.scene.color(lane)} ${share},var(--bg))`;
    }

    // Lines between commits

    private drawLines(): void {
        const { layout, repo, overlay, color, places } = this.scene;
        for (const { name } of layout.rows) {
            const stub = places[`stub:${name}`],
                tip = name ? (repo.branches[name]?.local ?? repo.branches[name]?.remote) : repo.head.id;
            if (!stub || !tip || !places[tip] || (overlay && !overlay.plan.after.branches[name] && name)) { continue; }
            this.lines.push(html`<path class="edge stub" d="${this.curve(places[tip], stub, true)}" style="--c:${color(name)}"/>`);
            if (!repo.worktrees.some(w => (changes(w) || w.stopped) && (w.branch ?? '') === name)) {
                const [x, y] = this.scene.camera.point(stub);
                this.lines.push(html`<circle class="end" style="--c:${color(name)}" cx="${f(x)}" cy="${f(y)}" r="3.5"/>`);
            }
        }
        for (const id of layout.commits) { repo.commits[id].parents.forEach((parent, i) => this.drawLine(id, parent, i, this.look(id))); }
    }

    private drawLine(id: string, parent: string, index: number, look: string): void {
        const from = this.place(parent),
            to = this.place(id);
        if (!from || !to) { return; }
        const lane = this.laneOf(index && this.scene.layout.laneOf[parent] !== undefined ? parent : id);
        const path = this.curve(from, to, index === 0),
            crosses = Math.abs(from.l - to.l) > 0.01 && ['pushed', 'local', 'incoming'].includes(look);
        // Where lines cross, the upper one gets a gap around it
        if (crosses && !this.scene.overlay && !this.scene.drag) { this.lines.push(html`<path class="gap" pathLength="100" d="${path}"/>`); }
        this.lines.push(html`<path class="edge ${look}${this.isDim(lane) && ' dim'}" d="${path}" style="--c:${this.scene.color(lane)}"/>`);
    }

    /** A line that leaves its row right after the parent, when a branch starts there, or right before the child, when it joins. */
    private curve(from: Place, to: Place, starts: boolean): string {
        const { camera } = this.scene,
            [x1, y1] = camera.point(from),
            [x2, y2] = camera.point(to);
        if (Math.abs(y1 - y2) < 0.5) { return `M${f(x1)},${f(y1)}L${f(x2)},${f(y2)}`; }
        const width = Math.min(camera.column, Math.max(8, x2 - x1)),
            start = starts ? x1 : x2 - width,
            middle = start + width / 2;
        return `M${f(x1)},${f(y1)}L${f(start)},${f(y1)}C${f(middle)},${f(y1)} ${f(middle)},${f(y2)} ${f(start + width)},${f(y2)}L${f(x2)},${f(y2)}`;
    }

    /** While the main branch isn't in the graph, every lane says that it started there, and so does a merge from it. */
    private drawStarts(): void {
        const { layout, places, camera, color, repo } = this.scene,
            name = shortName(repo.mainline);
        for (const { lane, commit, newer } of layout.starts) {
            const place = places[commit];
            if (!place) { continue; }
            const [x, y] = camera.point(place),
                width = textWidth(name) + 14,
                left = x - this.reach(commit) - 13 - width;
            const title = newer
                ? `Started from ${name}, which has ${count(newer, 'more commit')} by now`
                : `Started from ${name}, and has everything ${name} has`;
            this.lines.push(
                html`<path class="edge ${this.look(commit)}" d="M${f(left + width)},${f(y)}L${f(x)},${f(y)}" style="--c:${color(lane)}"/>`,
            );
            this.flags.push(
                html`<g class="fold" data-start="${lane}" opacity="${place.shown ?? 1}"><title>${title}. Click to show ${name}</title><rect x="${f(left)}" y="${f(y - 9)}" width="${f(width)}" height="18" rx="9"/><text x="${f(left + 7)}" y="${f(y + 3.8)}">${name}</text></g>`,
            );
        }
        for (const id of layout.fromMain) {
            if (!places[id]) { continue; }
            const [x, y] = camera.point(places[id]);
            this.lines.push(
                html`<path class="edge" d="M${f(x - 26)},${f(y + 19)}C${f(x - 12)},${f(y + 19)} ${f(x - 14)},${f(y)} ${f(x)},${f(y)}" style="--c:${color(repo.mainline ?? '')}"/>`,
            );
            this.flags.push(html`<text class="meta" x="${f(x - 27 - textWidth(name, 10.5))}" y="${f(y + 22.5)}">${name}</text>`);
        }
    }

    // Commits

    private drawCommits(): void {
        const { layout, places } = this.scene;
        for (const id of layout.commits) {
            if (places[id]) { this.drawCommit(id, places[id], this.look(id)); }
        }
    }

    private drawCommit(id: string, place: Place & { shown?: number }, look: string, plus = false): void {
        const { camera, color, hovered, overlay, repo, stage, newness } = this.scene;
        const commit = overlay?.plan.after.commits[id] ?? repo.commits[id],
            lane = this.laneOf(id),
            [x, y] = camera.point(place);
        const attributes = html`style="--c:${color(lane)}" opacity="${place.shown ?? 1}"`,
            dim = this.isDim(lane) && ' dim';
        if (!plus) { this.spots.push({ id, x, y, run: !!commit.run }); }
        if (commit.run) {
            const text = this.runText(commit.run),
                width = textWidth(text) + 14;
            this.nodes.push(
                html`<g class="run ${look}${dim}" data-run="${id}" ${attributes}><rect x="${f(x - width / 2)}" y="${f(y - 9)}" width="${f(width)}" height="18" rx="9"/><text x="${f(x)}" y="${f(y + 3.8)}">${text}</text></g>`,
            );
            return;
        }
        const inSight = x > camera.gutter && x < stage.width && y > RULER && y < stage.height - stage.covered;
        const fresh = plus ? 0 : newness(id, inSight),
            radius = this.dot + (hovered === id ? 1.5 : 0);
        if (fresh) {
            this.lines.push(
                html`<circle class="glow" opacity="${f(fresh)}" style="--c:${color(lane)}" cx="${f(x)}" cy="${f(y)}" r="${f(radius + 7)}"/>`,
            );
            if (x > (this.fresh.get(lane)?.x ?? -Infinity)) { this.fresh.set(lane, { x, y, newness: fresh }); }
        }
        const isHead =
            id === repo.head.id &&
            !plus &&
            !overlay?.moved.has('head') &&
            !overlay?.clash &&
            !repo.worktrees.some(w => w.current && w.stopped);
        this.nodes.push(html`<g class="commit ${look}${dim}" data-commit="${id}" ${attributes} transform="translate(${f(x)},${f(y)})">
            ${isHead && html`<circle class="you" r="${f(radius + 4)}"/>`}<circle class="dot" r="${f(radius)}"/>
            ${plus ? html`<path d="M-4,0h8M0,-4v8"/>` : this.dot >= 8.5 && html`<text class="initials" y="3.2">${commit.mine ? 'Me' : initials(commit.author)}</text>`}
            ${!plus && commit.moves && this.drawSquare(id, Object.keys(commit.moves).length)}</g>`);
        if (look === 'gone' && overlay?.plan.title.startsWith('Dropped')) {
            this.marks.push(html`<path class="cross" d="M${f(x - 6)},${f(y - 6)}l12,12m0,-12l-12,12"/>`);
        }
    }

    /** A small square on a commit that moves submodules. */
    private drawSquare(id: string, submodules: number): Markup {
        const at = this.dot * 0.5;
        return html`<g class="square" data-square="${id}"><rect class="grab" x="${f(at - 3)}" y="${f(at - 3)}" width="15" height="15"/><rect class="mark" x="${f(at)}" y="${f(at)}" width="9" height="9" rx="2"/>${submodules > 1 && html`<text x="${f(at + 12)}" y="${f(at + 8.5)}">${submodules}</text>`}</g>`;
    }

    private runText(run: number): string {
        return this.level ? count(run, 'commit') : run.toLocaleString('en');
    }

    /** How far a commit reaches to the side. */
    private reach(id: string): number {
        const { run } = this.scene.repo.commits[id];
        return run ? textWidth(this.runText(run)) / 2 + 7 : this.dot;
    }

    /** Messages above the commits, as wide as the gap to the next one allows. */
    private drawMessages(): void {
        if (!this.level) { return; }
        const { layout, places, repo, camera, stage, overlay } = this.scene;
        const taken = [
            ...Object.values(overlay?.places ?? {}),
            ...Object.entries(layout.places)
                .filter(([key]) => !key.includes(':') || (key.startsWith('files:') && this.pausedAt(key)))
                .map(([, p]) => p),
        ];
        for (const id of layout.commits) {
            const place = places[id],
                commit = repo.commits[id],
                home = layout.places[id];
            if (!place || commit.run) { continue; }
            const [x, y] = camera.point(place);
            const next = Math.min(...taken.filter(p => p.l === home.l && p.t > home.t).map(p => p.t));
            const width = Math.min(WIDEST_MESSAGE[this.level], (next - home.t) * camera.column - 12);
            if (width < 40 || x < camera.gutter - 200 || x > stage.width + 20) { continue; }
            const lane = layout.laneOf[id],
                off = ['gone', 'old'].includes(this.look(id)) || this.isDim(lane);
            this.drawMessage(
                commit.subject,
                x,
                y,
                width,
                off ? 'off' : '',
                this.halo(lane),
                this.level > 1 ? `${commit.mine ? 'You' : commit.author} · ${ago(commit.time)}` : '',
            );
        }
    }

    private drawMessage(subject: string, x: number, y: number, width: number, look: string, style: string, details = ''): void {
        const lines = twoLines(subject, width),
            low = y - this.dot - 9 - (details ? 14 : 0);
        lines.forEach((text, i) =>
            this.texts.push(
                html`<text class="message ${look}" style="${style}" x="${f(x - this.dot)}" y="${f(low - (lines.length - 1 - i) * 13.5)}">${text}</text>`,
            ),
        );
        if (details) {
            this.texts.push(
                html`<text class="meta" style="${style}" x="${f(x - this.dot)}" y="${f(y - this.dot - 9)}">${cut(details, width, 10.5)}</text>`,
            );
        }
    }

    // Uncommitted files sit where the next commit will go

    private drawFiles(): void {
        const { repo, places, overlay, drag } = this.scene;
        for (const folder of repo.worktrees) {
            const place = places[`files:${folder.path}`],
                lane = folder.branch ?? '';
            if (!place || folder.stopped || overlay?.clash?.place.l === place.l) { continue; }
            const leaving = overlay?.pills.find(p => p.folder === folder.path),
                stays = leaving?.place?.t === place.t && leaving.place.l === place.l;
            const title = folder.current
                ? 'Not committed yet. Drag it to the stash to set it aside, or to another branch to take it there'
                : `Not committed yet, in ${folder.name}`;
            const opacity = leaving || this.isDim(lane) ? 0.3 : drag?.files === folder.path ? 0.45 : (place.shown ?? 1);
            if (!stays) {
                this.drawPill(place, changes(folder), {
                    lane,
                    title,
                    opacity,
                    folder: folder.path,
                    look: folder.current ? 'yours' : 'theirs',
                });
            }
            this.drawLead(folder.head, place, lane);
        }
    }

    private drawPill(
        place: Place,
        n: number,
        {
            lane,
            title = '',
            opacity = 1,
            look,
            folder = '',
        }: { lane: string; look: string; title?: string; opacity?: number; folder?: string },
    ): { x: number; y: number; width: number } {
        const [x, y] = this.scene.camera.point(place),
            text = this.level ? count(n, 'changed file') : String(n),
            width = textWidth(text, 11.5) + 32;
        this.nodes.push(
            html`<g class="files ${look}" data-files="${folder}" style="--c:${this.scene.color(lane)}" opacity="${opacity}"><title>${title}</title><rect x="${f(x - 10)}" y="${f(y - 11)}" width="${f(width)}" height="22" rx="11"/><path transform="translate(${f(x - 2.5)},${f(y - 5)})" d="${PEN}"/><text x="${f(x + 13)}" y="${f(y + 4)}">${text}</text></g>`,
        );
        return { x, y, width };
    }

    /** A thin line from the last commit to the files changed after it. */
    private drawLead(commit: string, place: Place, lane: string): void {
        const from = this.place(commit);
        if (!from || (from.l !== place.l && this.laneOf(commit) === lane)) { return; }
        const [x1, y1] = this.scene.camera.point(from),
            [x2, y2] = this.scene.camera.point(place);
        if (Math.abs(y1 - y2) < 0.5) { this.lines.push(html`<path class="lead" d="M${f(x1)},${f(y1)}L${f(x2 - 10)},${f(y2)}"/>`); }
    }

    // Merges and rebases that wait for someone

    private pausedAt(key: string): boolean {
        return this.scene.repo.worktrees.some(w => w.stopped && `files:${w.path}` === key);
    }

    private drawPauses(): void {
        const { repo, places } = this.scene;
        for (const { stopped, head, path, current } of repo.worktrees) {
            const place = places[`files:${path}`];
            if (!stopped || !place) { continue; }
            this.drawClash(place, [head, stopped.theirs ?? ''], 'Paused: files clash', current);
        }
    }

    private drawClash(place: Place, sides: readonly string[], text: string, isHead = false): void {
        const [x, y] = this.scene.camera.point(place);
        for (const side of sides) {
            const from = this.place(side);
            if (from) { this.lines.push(html`<path class="edge clash" d="${this.curve(from, place, false)}"/>`); }
        }
        this.nodes.push(
            html`<g class="commit clash" transform="translate(${f(x)},${f(y)})">${isHead && html`<circle class="you" r="${f(this.dot + 5)}"/>`}<circle class="dot" r="${f(this.dot + 1)}"/><path d="M0,-4v4.5M0,4v.1"/></g>`,
        );
        const [left, base] = this.level ? [x - this.dot, y - this.dot - 10] : [x + this.dot + 8, y + 4];
        this.texts.push(html`<text class="message bad" x="${f(left)}" y="${f(base)}">${text}</text>`);
    }

    // Flags under the commits they point at

    private drawFlags(): void {
        const { layout, places, overlay, camera } = this.scene;
        // While a flag is on its way to another commit, it is drawn where it is, not under either of them
        const groups = new Map<string, { place: Place; flags: (Flag & FlagLook)[] }>();
        for (const flag of Object.values(layout.flags).flat()) {
            const place = places[flag.key];
            if (!place || overlay?.moved.has(flag.key)) { continue; }
            const key = spot(place),
                group = groups.get(key) ?? { place, flags: [] };
            group.flags.push({ ...flag, small: this.level === 0 && !['head', 'pin'].includes(flag.kind) });
            groups.set(key, group);
        }
        const sorted = [...groups.values()].sort((a, b) => a.place.l - b.place.l || a.place.t - b.place.t);
        sorted.forEach((group, i) => {
            const next = sorted[i + 1];
            const room =
                next && next.place.l === group.place.l
                    ? (next.place.t - group.place.t) * camera.column - lead(next.flags[0]) - 4
                    : Infinity;
            this.drawFlagsAt(group.place, fit(group.flags, room));
        });
    }

    private drawFlagsAt(place: Place, flags: readonly (Flag & FlagLook)[], ghost = false): void {
        const [centre, y] = this.scene.camera.point(place),
            key = spot(place),
            after = this.flagEnds.get(key);
        let x = after ?? centre;
        flags.forEach((flag, i) => {
            const first = i === 0 && after === undefined;
            this.flags.push(this.drawFlag(flag, x, y + this.dot + (this.level ? 9 : 7), first ? lead(flag) : undefined, ghost));
            x += flagWidth(flag) - (first ? lead(flag) : 0) + 4;
        });
        this.flagEnds.set(key, x);
    }

    /** The first flag of a commit has a tip that points up at it, `overhang` from its left edge. */
    private drawFlag(flag: Flag & FlagLook, x: number, y: number, overhang: number | undefined, ghost: boolean): Markup {
        const { color } = this.scene,
            left = x - (overhang ?? 0),
            width = flagWidth(flag),
            text = flagText(flag),
            icon = FLAG_ICONS[flag.kind];
        return html`<g class="flag ${flag.kind}${ghost && ' ghost'}" data-flag="${flag.key}" style="--c:${flag.lane === undefined ? 'var(--fg)' : color(flag.lane)}">${flag.title && html`<title>${flag.title}</title>`}
            ${overhang !== undefined && html`<path class="tip" d="M${f(x - 5)},${f(y + 1)}l5,-6l5,6z"/>`}<rect x="${f(left)}" y="${f(y)}" width="${f(width)}" height="17" rx="4"/>
            ${icon && html`<path class="icon" transform="translate(${f(left + 4.5)},${f(y + 3)})" d="${icon}"/>`}<text x="${f(left + (icon ? 21 : 6.5))}" y="${f(y + 12.6)}">${text}</text>
            ${opensTab(flag) && html`<g class="open" data-open-folder="${flag.value}" transform="translate(${f(left + width - 20)},${f(y)})"><title>Open in its own tab</title><rect x="1.5" y="1.5" width="17" height="14" rx="3"/><path transform="translate(4.5,3)" d="${OPEN}"/></g>`}</g>`;
    }

    // Selection and drop targets

    private drawSelection(): void {
        const { selected, places, camera, color, layout, grows } = this.scene;
        const first = places[selected[0]],
            last = places[selected[selected.length - 1]];
        if (!first || !last) { return; }
        const [x1, y] = camera.point(first),
            [x2] = camera.point(last),
            reach = this.dot + 6,
            style = `--c:${color(layout.laneOf[selected[0]])}`;
        this.marks.push(
            html`<rect class="selection" style="${style}" x="${f(x1 - reach)}" y="${f(y - reach)}" width="${f(x2 - x1 + 2 * reach)}" height="${f(2 * reach)}" rx="${f(reach)}"/>`,
        );
        (
            [
                [x1 - reach, 0],
                [x2 + reach, 1],
            ] as const
        )
            .filter(([, end]) => grows[end])
            .forEach(([x, end]) =>
                this.marks.push(
                    html`<g class="handle" data-handle="${end}" style="${style}"><title>Drag to select more commits</title><rect class="grab" x="${f(x - 8)}" y="${f(y - 13)}" width="16" height="26"/><rect x="${f(x - 3.5)}" y="${f(y - 8)}" width="7" height="16" rx="3.5"/><path d="M${f(x)},${f(y - 3)}v6"/></g>`,
                ),
            );
    }

    private drawTargets(): void {
        const { drag, stash, places, camera, color, layout } = this.scene;
        const ring = (id: string, extra: number) => {
            const [x, y] = camera.point(places[id]);
            this.marks.push(
                html`<circle class="aim" style="--c:${color(layout.laneOf[id])}" cx="${f(x)}" cy="${f(y)}" r="${f(this.dot + extra)}"/>`,
            );
        };
        if (drag?.commit && places[drag.commit]) { ring(drag.commit, 7); }
        if (stash && places[stash.base] && !this.scene.overlay) {
            // A stash remembers where it was taken: a line leads back there
            const [x, y] = camera.point(places[stash.base]),
                [cx, cy] = stash.at;
            this.marks.push(
                html`<path class="link" d="M${f(cx)},${f(cy)}C${f(cx)},${f(cy - 40)} ${f(x)},${f(y + 60)} ${f(x)},${f(y + this.dot + 5)}"/>`,
            );
            ring(stash.base, 5);
        }
    }

    // What a step would do

    private drawOverlay(): void {
        const { overlay, camera, color, repo, layout, places } = this.scene;
        if (!overlay) { return; }
        const { after, fresh } = overlay.plan;
        if (overlay.clash) {
            this.drawClash(overlay.clash.place, overlay.clash.sides, `${count(overlay.clash.files, 'file')} clash`);
            return;
        }
        const drawn = fresh.filter(({ id }) => overlay.places[id]);
        for (const { id } of drawn) { after.commits[id].parents.forEach((parent, i) => this.drawLine(id, parent, i, 'ghost')); }
        for (const { name } of overlay.rows) {
            const stub = overlay.places[`stub:${name}`],
                from = this.place(after.branches[name]?.local ?? '');
            if (!stub || !from) { continue; }
            const [x, y] = camera.point(stub);
            this.lines.push(
                html`<path class="edge ghost" d="${this.curve(from, stub, true)}" style="--c:${color(name)}"/><circle class="end" style="--c:${color(name)}" cx="${f(x)}" cy="${f(y)}" r="4"/>`,
            );
        }
        for (const { id, branch } of drawn) {
            const place = overlay.places[id],
                [x, y] = camera.point(place),
                was = after.commits[id].from ?? [];
            this.drawCommit(id, place, 'ghost', true);
            if (this.level) {
                const next = Math.min(
                    place.t + 2,
                    ...drawn
                        .map(d => overlay.places[d.id])
                        .filter(p => p.l === place.l && p.t > place.t)
                        .map(p => p.t),
                );
                this.drawMessage(
                    after.commits[id].subject,
                    x,
                    y,
                    (next - place.t) * camera.column - 18,
                    'fresh',
                    `--c:${color(branch)};${this.halo(branch)}`,
                );
            }
            // With only a few, arrows show which commit is copied from where
            if (drawn.length <= 4) {
                was.filter(o => places[o] && layout.laneOf[o] !== branch).forEach(o => this.drawCopy(places[o], place));
            }
        }
        overlay.flags.forEach(({ place, flag }) => this.drawFlagsAt(place, [flag], true));
        if (overlay.moved.has('head')) {
            const head = overlay.flags.find(({ flag }) => flag.kind === 'head');
            if (head) {
                const [x, y] = camera.point(head.place);
                this.marks.push(html`<circle class="you" cx="${f(x)}" cy="${f(y)}" r="${f(this.dot + 4)}"/>`);
            }
        }
        this.drawMovedFiles(overlay, repo);
    }

    private drawCopy(from: Place, to: Place): void {
        const { camera } = this.scene,
            [x1, y1] = camera.point(from),
            [x2, y2] = camera.point(to),
            down = y2 > y1 ? 1 : -1,
            off = this.dot * 0.75,
            middle = f((y1 + y2) / 2);
        this.lines.push(
            html`<path class="copied" marker-end="url(#arrow-copy)" d="M${f(x1 + off + 2)},${f(y1 + down * (off + 3))}C${f(x1 + off + 26)},${middle} ${f(x2 - off - 40)},${middle} ${f(x2 - off - 4)},${f(y2 - down * (off + 4))}"/>`,
        );
    }

    /** Uncommitted files that would go somewhere else, or come out of the stash. */
    private drawMovedFiles(overlay: Overlay, repo: Repo): void {
        const { camera, places, shelf } = this.scene;
        const landed = overlay.pills
            .filter(p => p.place)
            .map(p => {
                this.drawLead(overlay.plan.after.worktrees.find(w => w.path === p.folder)?.head ?? '', p.place!, p.lane);
                return { ...this.drawPill(p.place!, p.count, { lane: p.lane, look: 'ghost' }), gains: p.gains };
            });
        const go = (x1: number, y1: number, x2: number, y2: number) => {
            const down = y2 > y1 ? 1 : -1,
                middle = f((y1 + y2) / 2);
            this.marks.push(
                html`<path class="going" marker-end="url(#arrow-go)" d="M${f(x1)},${f(y1 + down * 13)}C${f(x1)},${middle} ${f(x2)},${middle} ${f(x2)},${f(y2 - down * 14)}"/>`,
            );
        };
        const target = landed.find(l => l.gains) ?? landed[0];
        const leaving = overlay.pills.find(p => !p.gains && places[`files:${p.folder}`] && repo.worktrees.some(w => w.path === p.folder));
        if (leaving) {
            const [x, y] = camera.point(places[`files:${leaving.folder}`]);
            if (shelf?.added) {
                go(x + 24, y, shelf.added[0], shelf.added[1] + 3);
            } else if (target && Math.abs(target.y - y) > 4) {
                go(x + 24, y, target.x + target.width / 2 - 10, target.y);
            }
        }
        if (shelf?.removed && target) {
            go(shelf.removed[0] + 16, shelf.removed[1] - 10, target.x + target.width / 2 + (shelf.added ? 12 : -10), target.y);
        }
    }

    // What is new, what is old, and what is out of sight

    private drawNew(): void {
        const { newness, layout, places, camera, stage, color } = this.scene;
        for (const { name } of layout.rows) {
            const place = places[`stub:${name}`] ?? places[layout.commits.findLast(id => layout.laneOf[id] === name) ?? ''];
            if (!place) { continue; }
            const [x, y] = camera.point(place),
                inSight = x > camera.gutter && x < stage.width && y > RULER && y < stage.height - stage.covered;
            const fresh = newness(`branch:${name}`, inSight);
            if (fresh) { this.fresh.set(name, { x, y, newness: fresh }); }
        }
        for (const [lane, { x, y, newness: opacity }] of this.fresh) {
            this.texts.push(
                html`<text class="new" opacity="${f(opacity)}" style="--c:${color(lane)}" x="${f(x + this.dot + 10)}" y="${f(y + 3.8)}">new</text>`,
            );
        }
    }

    /** What came before the first commit in the graph is only counted. */
    private drawOlder(): void {
        const { repo, layout, camera, color } = this.scene,
            first = this.place(layout.commits[0]);
        if (!repo.older || !first) { return; }
        const [x, y] = camera.point(first),
            text = `${repo.older.toLocaleString('en')} older`,
            width = textWidth(text) + 16,
            right = x - camera.column * 0.9 + 6;
        this.lines.push(
            html`<path class="edge" d="M${f(right)},${f(y)}L${f(x)},${f(y)}" style="--c:${color(layout.laneOf[layout.commits[0]])}"/>`,
        );
        this.flags.push(
            html`<g class="fold" data-older="1"><title>Show more history</title><rect x="${f(right - width)}" y="${f(y - 10)}" width="${f(width)}" height="20" rx="10"/><text x="${f(right - width + 8)}" y="${f(y + 4)}">${text}</text></g>`,
        );
    }

    /** Days along the top. The day at the left edge stays readable while its commits scroll by. */
    private drawDays(): Markup[] {
        const { layout, repo, camera, stage } = this.scene,
            bottom = f(camera.top(layout.height)),
            edge = camera.gutter + 10;
        const oldest = new Map<number, number>();
        for (const id of layout.commits) {
            const { t } = layout.places[id];
            oldest.set(t, Math.min(oldest.get(t) ?? Infinity, repo.commits[id].time));
        }
        const days: { x: number; name: string }[] = [];
        for (const [t, time] of [...oldest].sort(([a], [b]) => a - b)) {
            const name = dayName(time),
                x = camera.left(t);
            if (days.at(-1)?.name === name) { continue; }
            days.push({ x: x - this.dot, name });
            const line = x - camera.column / 2;
            if (line > camera.gutter) {
                this.ground.push(html`<line class="day" x1="${f(line)}" x2="${f(line)}" y1="${RULER}" y2="${bottom}"/>`);
            }
        }
        const passed = days.filter(d => d.x < edge).at(-1),
            labels = [...(passed ? [{ ...passed, x: edge }] : []), ...days.filter(d => d.x >= edge)];
        const wide = (name: string) => textWidth(name) + 14;
        if (passed && labels[1] && edge + wide(passed.name) > labels[1].x) { labels.shift(); }
        let free = 0;
        const drawn = labels.filter(({ x, name }) => {
            const fits = x >= free && x + wide(name) < stage.toolsLeft;
            if (fits) { free = x + wide(name); }
            return fits;
        });
        return [
            html`<rect class="ruler" width="${stage.width}" height="${RULER}"/><line class="rule" x2="${stage.width}" y1="${RULER}" y2="${RULER}"/>`,
            ...drawn.map(({ x, name }) => html`<text class="dayname" x="${f(x)}" y="18">${name}</text>`),
        ];
    }

    /** A lane whose commits are all out of sight says where they are. */
    private drawSignposts(): void {
        const { layout, repo, camera, stage, overlay, drag, places } = this.scene;
        if (overlay || drag) { return; }
        for (const { name, top, rows } of layout.rows) {
            const ids = layout.commits.filter(id => layout.laneOf[id] === name && layout.status[id] !== 'old');
            const xs = [
                ...ids,
                ...repo.worktrees.filter(w => (w.branch ?? '') === name).map(w => `files:${w.path}`),
                `stub:${name}`,
            ].flatMap(id => (places[id] ? camera.left(places[id].t) : []));
            const left = Math.max(...xs) < camera.gutter - this.dot,
                right = Math.min(...xs) > stage.width + this.dot;
            if (!xs.length || (!left && !right)) { continue; }
            const latest = ids.at(-1),
                when = latest ? ago(repo.commits[latest].time) : 'commits',
                text = left ? `← ${when}` : `${when} →`,
                width = textWidth(text) + 14;
            const x = left ? camera.gutter + 8 : stage.width - width - 8,
                y = camera.top(top + rows / 2);
            this.flags.push(
                html`<g class="fold" data-goto="${name}"><title>Show the commits of ${shortName(name)}</title><rect x="${f(x)}" y="${f(y - 10)}" width="${f(width)}" height="20" rx="10"/><text x="${f(x + 7)}" y="${f(y + 4)}">${text}</text></g>`,
            );
        }
    }

    // What the parts share

    private place(id: string): Place | undefined {
        return this.scene.overlay?.places[id] ?? this.scene.places[id];
    }

    private laneOf(id: string): string {
        return this.scene.layout.laneOf[id] ?? this.scene.overlay?.laneOf[id] ?? '';
    }

    private look(id: string): Status | 'gone' {
        return this.scene.overlay?.gone.has(id) ? 'gone' : this.scene.layout.status[id];
    }

    private isDim(lane: string): boolean {
        return this.scene.focused !== undefined && this.scene.focused !== lane;
    }
}

interface FlagLook {
    /** Only its icon. */
    readonly small?: boolean;
    /** Without the button that opens a folder's tab. */
    readonly bare?: boolean;
}

const FLAG_ICONS: Partial<Record<Flag['kind'], string>> = { folder: FOLDER, remote: CLOUD, pin: PIN, pins: PIN };

function flagText(flag: Flag & FlagLook): string {
    const tag = flag.kind === 'tag' || flag.kind === 'tags';
    if (flag.small) { return tag ? '◆' : ''; }
    return tag ? `◆ ${flag.text}` : flag.text;
}

function opensTab(flag: Flag & FlagLook): boolean {
    return flag.kind === 'folder' && !flag.small && !flag.bare;
}

function flagWidth(flag: Flag & FlagLook): number {
    const text = flagText(flag),
        weight = { head: 700, folder: 600, pin: 600 }[flag.kind as string] ?? 400;
    const padding = FLAG_ICONS[flag.kind] ? (text ? 28 : 21) : flag.kind === 'head' ? 16 : 13;
    return Math.ceil(textWidth(text, 11, weight) + padding) + (opensTab(flag) ? 17 : 0);
}

/** How far the first flag sticks out to the left of its commit. */
function lead(flag: Flag & FlagLook): number {
    return Math.min(flagWidth(flag) / 2, 24);
}

/** Shrinks flags to icons until they fit before the next commit's, the least important first. */
function fit(flags: readonly (Flag & FlagLook)[], room: number): readonly (Flag & FlagLook)[] {
    const fitted = [...flags];
    const width = () => fitted.reduce((sum, flag) => sum + flagWidth(flag) + 4, -4) - lead(fitted[0]);
    const steps: [Flag['kind'][], FlagLook][] = [
        [['tag', 'tags', 'remote', 'pins'], { small: true }],
        [['folder'], { bare: true }],
        [['folder', 'pin'], { small: true }],
    ];
    for (const [kinds, look] of steps) {
        for (let i = fitted.length - 1; i >= 0 && width() > room; i--) {
            if (kinds.includes(fitted[i].kind)) { fitted[i] = { ...fitted[i], ...look, title: fitted[i].title ?? fitted[i].text }; }
        }
    }
    return fitted;
}

function spot({ t, l }: Place): string {
    return `${f(t)}|${f(l)}`;
}

function initials(author: string): string {
    return author
        .split(/\s+/)
        .filter(Boolean)
        .map(word => [...word][0])
        .slice(0, 2)
        .join('')
        .toUpperCase();
}
