/** Text that is markup already and must not be escaped again. */
export class Markup {
    constructor(readonly text: string) {}

    toString(): string {
        return this.text;
    }
}

export type Content = string | number | Markup | false | null | undefined | readonly Content[];

/**
 * Writes HTML or SVG. Whatever is filled in is escaped, unless it was written with this function too: branch names and
 * commit messages come from anyone.
 */
export function html(parts: TemplateStringsArray, ...values: Content[]): Markup {
    return new Markup(parts.reduce((text, part, i) => text + write(values[i - 1]) + part));
}

function write(value: Content): string {
    if (value instanceof Markup) { return value.text; }
    if (Array.isArray(value)) { return value.map(write).join(''); }
    return value === false || value === null || value === undefined ? '' : escape(String(value));
}

const ENTITIES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

function escape(text: string): string {
    return text.replace(/[&<>"]/g, c => ENTITIES[c]);
}

/** Replaces what is inside an element. */
export function fill(element: Element, content: Markup): void {
    element.innerHTML = content.text;
}
