import { icon } from './icons';
import { fill, html } from './markup';

/** The elements the graph is made of. */
export type Page = Record<
    | 'title'
    | 'stage'
    | 'svg'
    | 'lanes'
    | 'lanesTop'
    | 'above'
    | 'below'
    | 'tools'
    | 'fetch'
    | 'levels'
    | 'hint'
    | 'main'
    | 'dock'
    | 'clash'
    | 'shelf'
    | 'choices'
    | 'menu'
    | 'panel'
    | 'card'
    | 'held'
    | 'result'
    | 'note'
    | 'wait'
    | 'spoken',
    HTMLElement
>;

export function buildPage(body: HTMLElement): Page {
    fill(
        body,
        html`<div class="title-strip" data-part="title" hidden></div>
        <main class="stage" data-part="stage" tabindex="-1" aria-label="Git graph">
            <svg class="graph" data-part="svg"></svg>
            <div class="lanes" data-part="lanes"></div><div class="lanes-top" data-part="lanesTop"></div>
            <button type="button" class="more-lanes above" data-part="above" hidden></button><button type="button" class="more-lanes" data-part="below" hidden></button>
            <div class="tools" data-part="tools"><button type="button" class="fetch" data-part="fetch">${icon('sync')}<span></span><i></i></button><div class="levels" data-part="levels" role="group" aria-label="Detail">${['Overview', 'Messages', 'Details'].map((name, i) => html`<button type="button" data-level="${i}" aria-pressed="false">${name}</button>`)}</div></div>
            <p class="hint" data-part="hint" hidden>Drag a branch onto another. Shift-drag a box around commits.</p>
            <div class="main-strip" data-part="main" hidden></div>
            <div class="dock" data-part="dock" hidden></div><div class="clash-panel" data-part="clash" hidden></div><div class="shelf" data-part="shelf" hidden></div>
            <div class="card" data-part="card" hidden></div><div class="held" data-part="held" hidden></div>
            <div class="note" data-part="note" hidden></div><div class="note waiting" data-part="wait" hidden></div><div class="result" data-part="result" hidden></div>
            <div class="choices" data-part="choices" role="group" aria-label="What to do" hidden></div><div class="menu" data-part="menu" role="menu" hidden></div><div class="panel" data-part="panel" role="dialog" hidden></div>
        </main><div class="spoken" data-part="spoken" aria-live="polite"></div>`,
    );
    return Object.fromEntries([...body.querySelectorAll<HTMLElement>('[data-part]')].map(e => [e.dataset.part, e])) as Page;
}
