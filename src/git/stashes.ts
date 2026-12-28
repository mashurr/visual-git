import { splitNames, type Git } from './git';
import type { Stash } from '../shared/model';

/** Reads the stashes, newest first. What is inside one never changes, so that is read once. */
export class StashReader {
    private readonly files = new Map<string, Promise<string[]>>();

    constructor(private readonly git: Git) {}

    async read(): Promise<Stash[]> {
        const listing = await this.git.value(['log', '-g', '-z', '--format=%H%x1f%P%x1f%ct%x1f%gs', 'refs/stash', '--']);
        return Promise.all(
            splitNames(listing).map(async entry => {
                const [id, parents, time, title] = entry.split('\x1f');
                const [base, , untracked] = parents.split(' ');
                // Git writes `WIP on main: 1a2b3c Subject` by itself, and `On main: words` when someone gave a name
                const [, own, branch, message] = /^(WIP on|On) (.+?): ([^]*)$/.exec(title) ?? [, 'On', undefined, title];
                const files = this.files.get(id) ?? this.readFiles(id, base, untracked);
                this.files.set(id, files);
                files.catch(() => this.files.delete(id));
                return {
                    id,
                    base,
                    time: Number(time) * 1000,
                    files: await files,
                    message: own === 'On' ? (message ?? '') : '',
                    branch: branch === '(no branch)' ? undefined : branch,
                };
            }),
        );
    }

    /** The files in a stash, those with the most changes first. */
    private async readFiles(id: string, base: string, untracked?: string): Promise<string[]> {
        const [changes, added] = await Promise.all([
            this.git.read(['diff-tree', '-r', '--numstat', '--no-renames', '-z', base, id]),
            untracked ? this.git.read(['ls-tree', '-r', '--name-only', '-z', untracked]) : '',
        ]);
        const changed = splitNames(changes).map(entry => {
            const [, plus, minus, name] = /^(\S+)\t(\S+)\t([^]*)$/.exec(entry)!;
            return { name, lines: (Number(plus) || 0) + (Number(minus) || 0) };
        });
        return [...changed.sort((a, b) => b.lines - a.lines).map(c => c.name), ...splitNames(added)];
    }
}

/** A stash as git lists it. */
export interface StashEntry {
    readonly id: string;
    /** Git's words: `WIP on main: 1a2b3c Subject`, or `On main: words`. */
    readonly title: string;
}

export async function listStashes(git: Git): Promise<StashEntry[]> {
    const listing = await git.value(['log', '-g', '-z', '--format=%H %gs', 'refs/stash', '--']);
    return splitNames(listing).map(entry => {
        const space = entry.indexOf(' ');
        return { id: entry.slice(0, space), title: entry.slice(space + 1) };
    });
}
