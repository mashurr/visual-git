import { html, type Markup } from './markup';

// Small shapes inside the graph, about 11 pixels wide
export const FOLDER = 'M1,3.2a1,1 0 0 1 1,-1h2.6l1.2,1.5h4.2a1,1 0 0 1 1,1v4.3a1,1 0 0 1 -1,1h-8a1,1 0 0 1 -1,-1z';
export const OPEN = 'M4.6,2.4H2v6.6h6.6V6.4M6.3,2h2.7v2.7M9,2 5.2,5.8';
export const PIN = 'M5.5,10.8c-2.5,-2.9 -3.7,-4.7 -3.7,-6.3a3.7,3.7 0 0 1 7.4,0c0,1.6 -1.2,3.4 -3.7,6.3zM5.5,3.3v2.2';
export const CLOUD = 'M3.4,8.6a2.3,2.3 0 0 1 .2,-4.6a3.1,3.1 0 0 1 5.9,-.4a2.5,2.5 0 0 1 .3,5z';
export const PEN = 'M1.5,8.5l.5,-2.2l5,-5l1.7,1.7l-5,5z';

// Icons for buttons, 16 pixels square
const ICONS = {
    sync: 'M13 7.5A5 5 0 0 0 4 5M3 8.5A5 5 0 0 0 12 11M4 2.3V5h2.7M12 13.7V11H9.3',
    terminal: 'm3 4.5 3.5 3.5L3 11.5M8.5 11.5H13',
    search: 'M11.2 7a4.2 4.2 0 1 1-8.4 0 4.2 4.2 0 0 1 8.4 0ZM10.2 10.2l3.3 3.3',
    open: 'M6.5 3.5H3v9.5h9.5V9.5M9 3h4v4M13 3 7.5 8.5',
    folder: 'M2 4.5a1 1 0 0 1 1-1h3.3l1.5 1.8H13a1 1 0 0 1 1 1v5.7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z',
    bin: 'M3.5 4.5h9M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5',
    up: 'M8 13V3M4 7l4-4 4 4',
    down: 'M8 3v10M4 9l4 4 4-4',
    in: 'M3 8h9M9 4.5 12.5 8 9 11.5',
    plus: 'M8 3v10M3 8h10',
    cube: 'M8 2 13.5 5v6L8 14l-5.5-3V5zM2.5 5 8 8l5.5-3M8 8v6',
    tray: 'M2.5 8.5 4.2 3.5h7.6l1.7 5v4h-11zM2.5 8.5h3.2l.8 1.5h3l.8-1.5h3.2',
} as const;

export type IconName = keyof typeof ICONS;

export function icon(name: IconName): Markup {
    return html`<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="${ICONS[name]}"/></svg>`;
}
