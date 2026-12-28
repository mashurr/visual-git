import { html, type Markup } from './markup';

// Small before-and-after drawings, one per kind of step. Grey is what is there now, the accent color is what the step adds.

const dot = (x: number, y: number, look = 'was', radius = 3.6) => html`<circle class="${look}" cx="${x}" cy="${y}" r="${radius}"/>`;
const path = (d: string, look = 'was') => html`<path class="${look}" d="${d}"/>`;
const files = (x: number, y: number, look = 'now') => html`<rect class="${look}" x="${x}" y="${y}" width="20" height="8" rx="4"/>`;
const big = 4.6;
const head = 'l-4,-3.5m4,3.5l-4,3.5';
const tray = path('M4,31V23H16l3,4h24l3,-4H58v8z');
const cloud = path('M24,25a6,6 0 0 1 .5,-12a8.5,8.5 0 0 1 16,-1a6.5,6.5 0 0 1 .5,13z');
const cube = 'M31,14.5l6,3v6.5l-6,3l-6,-3v-6.5zM25,17.5l6,3l6,-3M31,20.5v6.5';

const PICTURES = {
    merge: [
        path('M6,9H54'),
        path('M6,9C16,9 14,25 24,25H34'),
        path('M34,25C46,25 42,9 54,9', 'now'),
        dot(6, 9),
        dot(24, 9),
        dot(24, 25),
        dot(34, 25),
        dot(54, 9, 'now', big),
    ],
    forward: [path('M6,17H30'), path('M30,17H54', 'now'), dot(6, 17), dot(30, 17), dot(54, 17, 'now', big), path(`M34,7H48${head}`, 'now')],
    rebase: [
        path('M4,9H34'),
        path('M4,9C12,9 8,26 16,26H24', 'was faded'),
        dot(16, 26, 'was faded'),
        dot(24, 26, 'was faded'),
        path('M34,9C42,9 38,26 46,26H56', 'now'),
        dot(4, 9),
        dot(20, 9),
        dot(34, 9),
        dot(46, 26, 'now'),
        dot(56, 26, 'now'),
    ],
    copy: [
        path('M6,26H34'),
        path('M6,8H40'),
        path('M40,8H54', 'now'),
        dot(6, 26),
        dot(20, 26),
        dot(34, 26),
        dot(6, 8),
        dot(24, 8),
        dot(54, 8, 'now', big),
        path('M24,21C30,14 40,18 48,13m-5,-.5l5,.5l-2,4.5', 'now'),
    ],
    move: [
        path('M6,26H34'),
        path('M6,8H40'),
        path('M40,8H54', 'now'),
        dot(6, 26),
        dot(22, 26, 'was faded'),
        dot(6, 8),
        dot(24, 8),
        dot(54, 8, 'now', big),
        path('M26,21C32,14 40,18 48,13m-5,-.5l5,.5l-2,4.5', 'now'),
    ],
    replant: [
        path('M6,8H54'),
        path('M14,8C22,8 18,26 28,26', 'was faded'),
        path('M34,8C42,8 38,26 46,26H56', 'now'),
        dot(14, 8),
        dot(34, 8),
        dot(54, 8),
        dot(28, 26, 'was faded'),
        dot(46, 26, 'now'),
        dot(56, 26, 'now'),
    ],
    squash: [dot(6, 17), dot(15, 17), dot(24, 17), path(`M31,17H40${head}`, 'now'), dot(52, 17, 'now', 6.5)],
    drop: [path('M8,17H54'), dot(8, 17), dot(31, 17, 'was faded'), dot(54, 17), path('M26,12l10,10m0,-10l-10,10', 'bad')],
    place: [
        path('M6,20H56'),
        dot(6, 20),
        dot(22, 20),
        dot(56, 20),
        dot(39, 20, 'now', big),
        path('M54,11C48,3 42,4 39,11m-3,-4l3,4l4,-2.5', 'now'),
    ],
    branch: [
        path('M6,10H54'),
        path('M22,10C32,10 28,26 40,26H46', 'now'),
        dot(6, 10),
        dot(22, 10),
        dot(40, 10),
        dot(54, 10),
        html`<circle class="now open" cx="50" cy="26" r="3.6"/>`,
    ],
    checkOut: [path('M6,24H54'), dot(6, 24), dot(31, 24, 'now', big), dot(54, 24), path('M31,4v9m-4,-4l4,4l4,-4', 'now')],
    push: [cloud, path('M31,31V17m-4.5,4.5l4.5,-4.5l4.5,4.5', 'now')],
    pull: [cloud, path('M31,17V31m-4.5,-4.5l4.5,4.5l4.5,-4.5', 'now')],
    revert: [
        path('M6,20H34'),
        path('M34,20H54', 'now'),
        dot(6, 20),
        dot(34, 20),
        dot(54, 20, 'now', big),
        path('M52,11C46,4 38,5 35,11m-1,-5l1,5l5,-1', 'now'),
    ],
    reset: [
        path('M6,20H22'),
        path('M22,20H56', 'was faded'),
        dot(6, 20),
        dot(22, 20, 'now', big),
        dot(39, 20, 'was faded'),
        dot(56, 20, 'was faded'),
        path('M52,10H26m4,-3.5l-4,3.5l4,3.5', 'now'),
    ],
    tag: [path('M6,24H54'), dot(6, 24), dot(31, 24), dot(54, 24), path('M31,3l6,6l-6,6l-6,-6z', 'now solid')],
    stash: [tray, files(21, 3), path('M31,12V20m-3.5,-3.5l3.5,3.5l3.5,-3.5', 'now')],
    unstash: [tray, files(21, 2), path('M31,20V11m-3.5,3.5l3.5,-3.5l3.5,3.5', 'now')],
    keep: [tray, files(21, 2), files(21, 22, 'was faded'), path('M31,19V11m-3.5,3.5l3.5,-3.5l3.5,3.5', 'now')],
    swap: [tray, files(4, 2), files(38, 2, 'was'), path('M14,11V19m-3.5,-3.5l3.5,3.5l3.5,-3.5M48,19V11m-3.5,3.5l3.5,-3.5l3.5,3.5', 'now')],
    leave: [
        path('M6,9H54'),
        dot(6, 9),
        dot(54, 9, 'now', big),
        path('M12,22l3,-5h14l3,5v7H12z'),
        path('M22,12V21m-3,-3l3,3l3,-3M38,15H50m-4,-3.5l4,3.5l-4,3.5', 'now'),
    ],
    take: [
        path('M6,8H34'),
        path('M6,26H34'),
        dot(34, 8),
        dot(34, 26),
        files(40, 4, 'was faded'),
        files(40, 22),
        path('M50,13V20m-3,-3l3,3l3,-3', 'now'),
    ],
    commit: [path('M6,17H30'), dot(6, 17), dot(30, 17), path('M30,17H48', 'now'), dot(50, 17, 'now', 5)],
    pin: [
        html`<rect class="was" x="8" y="12" width="10" height="10" rx="2"/>`,
        path(`M23,17H36${head}`, 'now'),
        html`<rect class="now" x="42" y="11" width="12" height="12" rx="2.5"/>`,
    ],
    submodule: [path('M5,30V8h16l3,4h33v18z'), path(cube, 'now')],
    folder: [path('M6,11a2,2 0 0 1 2,-2h6l3,3h9a2,2 0 0 1 2,2v11a2,2 0 0 1 -2,2H8a2,2 0 0 1 -2,-2z'), path(`M33,18H52${head}`, 'now')],
    window: [
        path('M4,12a2,2 0 0 1 2,-2h5l2,2h5a2,2 0 0 1 2,2v8a2,2 0 0 1 -2,2H6a2,2 0 0 1 -2,-2z'),
        path('M36,6h20a2,2 0 0 1 2,2v18a2,2 0 0 1 -2,2H36a2,2 0 0 1 -2,-2V8a2,2 0 0 1 2,-2zM34,12h24', 'now'),
        path('M24,17h5m-2.5,-2.5l2.5,2.5l-2.5,2.5', 'now'),
    ],
    addFolder: [
        path('M4,8a2,2 0 0 1 2,-2h5l2,2h7a2,2 0 0 1 2,2v9a2,2 0 0 1 -2,2H6a2,2 0 0 1 -2,-2z'),
        path('M36,15a2,2 0 0 1 2,-2h5l2,2h9a2,2 0 0 1 2,2v10a2,2 0 0 1 -2,2H38a2,2 0 0 1 -2,-2z', 'now'),
        path('M26,18h5m-2.5,-2.5v5', 'now'),
    ],
    words: [path('M6,24H54'), dot(6, 24), dot(54, 24), dot(31, 24, 'now', big), path('M20,6h22M20,12h13', 'now')],
    remove: [path('M8,17H40', 'was faded'), dot(8, 17, 'was faded'), dot(24, 17, 'was faded'), path('M44,11l12,12m0,-12l-12,12', 'bad')],
} satisfies Record<string, readonly Markup[]>;

export type PictureName = keyof typeof PICTURES;

export function picture(name: PictureName | undefined): Markup {
    return name
        ? html`<svg class="picture" viewBox="0 0 62 34" aria-hidden="true">${PICTURES[name]}</svg>`
        : html`<span class="picture"></span>`;
}
