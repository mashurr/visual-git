// Squashing, dropping, reordering and rewording are the same thing to git: rebuild a branch from some commit on, with another list.
import type { OperationOf } from './operations';

/** One commit of the rebuilt part. Several old ones become one. */
export interface Step {
    readonly commits: readonly string[];
    /** The one whose message and author stay, if not the first. */
    readonly keeps?: string;
    readonly message?: string;
}

export interface Rewrite {
    /** The last commit that stays as it is. */
    readonly base: string;
    readonly steps: readonly Step[];
}

export type RewriteOperation = OperationOf<'squash' | 'drop' | 'place' | 'reword' | 'replant'>;

/** What a step makes of a branch, given the branch's own line, oldest commit first. A string says why it can't be done. */
export function rewrite(line: readonly string[], op: RewriteOperation): Rewrite | string {
    const chosen = op.kind === 'reword' ? [op.commit] : op.commits;
    const first = line.indexOf(chosen[0]);
    if (chosen.some((id, i) => first < 0 || line[first + i] !== id)) { return 'These commits don’t follow each other on this branch'; }
    const from = (base: number, steps: Step[]): Rewrite | string =>
        base < 0 ? 'The first commit of all can’t be changed here' : { base: line[base], steps };
    const alone = (id: string): Step => ({ commits: [id] });
    switch (op.kind) {
        case 'replant':
            return { base: op.onto, steps: line.slice(first).map(alone) };
        case 'reword':
            return from(
                first - 1,
                line.slice(first).map((id, i) => (i ? alone(id) : { commits: [id], message: op.message })),
            );
        case 'drop':
            return from(first - 1, line.slice(first + chosen.length).map(alone));
        case 'squash': {
            const into = line.indexOf(op.into);
            if (into < 0) { return 'These commits aren’t on the same branch'; }
            const all = [...new Set([op.into, ...chosen])].sort((a, b) => line.indexOf(a) - line.indexOf(b));
            const start = Math.min(into, first);
            // The commit that stays keeps its place and its message
            const steps = line
                .slice(start)
                .filter(id => id === op.into || !chosen.includes(id))
                .map(id => (id === op.into ? { commits: all, message: op.message, keeps: op.into } : alone(id)));
            return from(start - 1, steps);
        }
        case 'place': {
            const after = line.indexOf(op.after);
            if (after < 0) { return 'These commits aren’t on the same branch'; }
            if (after === first - 1 || chosen.includes(op.after)) { return 'Already there'; }
            const start = Math.min(after + 1, first);
            const rest = line.slice(start).filter(id => !chosen.includes(id));
            const at = rest.indexOf(op.after) + 1;
            return from(start - 1, [...rest.slice(0, at), ...chosen, ...rest.slice(at)].map(alone));
        }
    }
}
