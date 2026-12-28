// Dates and text widths, as the graph writes them.

const MINUTE = 60e3,
    HOUR = 60 * MINUTE,
    DAY = 24 * HOUR;

/** `just now`, `5m ago`, `3d ago`. */
export function ago(time: number): string {
    const age = brief(time);
    return age === 'now' ? 'just now' : `${age} ago`;
}

/** `now`, `5m`, `3d`. */
export function brief(time: number): string {
    const passed = Date.now() - time;
    if (passed < MINUTE) { return 'now'; }
    if (passed < HOUR) { return `${Math.floor(passed / MINUTE)}m`; }
    if (passed < DAY) { return `${Math.floor(passed / HOUR)}h`; }
    if (passed < 60 * DAY) { return `${Math.floor(passed / DAY)}d`; }
    return passed < 730 * DAY ? `${Math.floor(passed / (30.4 * DAY))}mo` : `${Math.floor(passed / (365 * DAY))}y`;
}

/** `Today`, `3 days ago`, `2 weeks ago`, `4 months ago`. */
export function dayName(time: number): string {
    const days = Math.floor((new Date().setHours(24, 0, 0, 0) - time) / DAY);
    if (days <= 0) { return 'Today'; }
    if (days === 1) { return 'Yesterday'; }
    if (days < 7) { return `${days} days ago`; }
    if (days < 14) { return 'Last week'; }
    if (days < 60) { return `${Math.floor(days / 7)} weeks ago`; }
    return days < 730 ? `${Math.floor(days / 30.4)} months ago` : `${Math.floor(days / 365)} years ago`;
}

export function clamp(low: number, value: number, high: number): number {
    return Math.max(low, Math.min(high, value));
}

const ruler = document.createElement('canvas').getContext('2d')!;
const widths = new Map<string, number>();

/** How wide a text is drawn, in pixels. */
export function textWidth(text: string, size = 11, weight = 400): number {
    const font = `${weight} ${size}px ${getComputedStyle(document.body).fontFamily}`,
        key = `${font}|${text}`;
    let width = widths.get(key);
    if (width === undefined) {
        if (widths.size > 20000) { widths.clear(); }
        ruler.font = font;
        width = ruler.measureText(text).width;
        widths.set(key, width);
    }
    return width;
}

/** Shortens a text until it fits. */
export function cut(text: string, width: number, size = 11.5): string {
    if (textWidth(text, size) <= width) { return text; }
    let low = 1,
        high = text.length;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (textWidth(`${text.slice(0, middle)}…`, size) <= width) {
            low = middle;
        } else {
            high = middle - 1;
        }
    }
    return `${text.slice(0, low).trimEnd()}…`;
}

/** Breaks a text into two lines at most. */
export function twoLines(text: string, width: number): string[] {
    if (textWidth(text, 11.5) <= width) { return [text]; }
    const words = text.split(' ');
    let first = '';
    while (words.length && textWidth(`${first} ${words[0]}`.trim(), 11.5) <= width) { first = `${first} ${words.shift()}`.trim(); }
    return first ? [first, cut(words.join(' '), width)] : [cut(text, width)];
}
