import type { Git } from './git';
import { HEADS, isIn, type Refs } from './refs';
import { Fold } from './fold';
import type { Branch, Commit, Lane } from '../shared/model';

/** What is read of every commit. Only a zero byte can't be part of a name or a message. */
const LOG_FORMAT = '--format=%H%x00%P%x00%an%x00%ae%x00%ct%x00%s';
const FIELDS = 6;
/** How far back the main branch is read in one go. */
const MAIN_LIMIT = 2000;
/** How many commits of any other branch are read; the rest of a longer one is only counted. */
const LANE_LIMIT = 300;
/** How many of its newest commits a branch always shows: the main branch while you're on it, and any other. */
const OPEN_ON_MAIN = 40,
    OPEN = 10;

/** What git's own record says about a step that is taken back or repeated. */
export const UNDO_NOTE = 'visual-git: undo';
/** How many of a branch's last moves are looked at. */
const MOVES = 60;

/** A branch, read from its newest commit back to where it left the main branch. */
interface Line {
    readonly lane: Lane;
    readonly commits: readonly Commit[];
    /** How many more there are before the oldest one read. */
    readonly rest: number;
    /** The commit of the main branch it started from. */
    readonly start?: string;
}

export interface HistoryRequest {
    readonly refs: Refs;
    /** The branches to show, top to bottom. */
    readonly names: readonly string[];
    readonly head: { readonly branch?: string; readonly id: string };
    /** Commits someone wants to see that would otherwise be folded away. */
    readonly keep: ReadonlySet<string>;
    /** How many more of the main branch's older commits to show. */
    readonly older: number;
    /** The paths of the submodules. */
    readonly submodules: readonly string[];
}

export interface History {
    readonly lanes: readonly Lane[];
    readonly commits: Record<string, Commit>;
    /** Commits of the main branch before the oldest one shown. */
    readonly older: number;
}

/** Reads the commits of the branches that are shown. What was read of a branch is kept for as long as it doesn't move. */
export class HistoryReader {
    private lines = new Map<string, Promise<Line>>();
    private main?: { readonly key: string; readonly commits: Promise<Commit[]>; readonly total: Promise<number> };
    /** Commits of the main branch from before what was read of it, and how many come after each. */
    private readonly distant = new Map<string, Commit>();
    private readonly depths = new Map<string, number>();
    private readonly moves = new Map<string, Commit['moves']>();

    constructor(
        private readonly git: Git,
        private readonly email: string,
    ) {}

    async read(request: HistoryRequest): Promise<History> {
        const { refs, names, head, submodules } = request;
        const mainline = refs.mainline ? refs.branches.get(refs.mainline) : undefined;
        const mainTips = tipsOf(mainline);
        const branches = names.filter(name => name !== refs.mainline).flatMap(name => refs.branches.get(name) ?? []);
        if (!head.branch && head.id) { branches.unshift({ name: '', local: head.id, time: 0, author: '', own: true }); }
        const tips = [...new Set([...mainTips, ...branches.flatMap(tipsOf)])];
        const main = this.readMain(mainTips);
        const [mainCommits, total, lines, sides, unpushed, landed, ages] = await Promise.all([
            main.commits,
            main.total,
            this.readLines(branches, mainTips),
            mainline && this.sides(mainline),
            refs.remoteNames.length && tips.length ? this.ids(['--max-count=5000', ...tips, '--not', '--remotes']) : new Set<string>(),
            this.readLanded(tips, mainline),
            this.readAges(branches),
        ]);

        const all = new Map([...mainCommits, ...lines.flatMap(l => l.commits)].map(c => [c.id, c]));
        const ends = [...tips, ...lines.flatMap(l => l.start ?? [])];
        const distant = await this.readDistant(
            ends.filter(id => !all.has(id)),
            mainTips[0],
        );
        distant.forEach(({ commit }) => all.set(commit.id, commit));

        const onMain = head.branch ? head.branch === refs.mainline : mainCommits.some(c => c.id === head.id);
        const mainShown = onMain || (!!refs.mainline && names.includes(refs.mainline));
        const open = mainShown ? (onMain ? OPEN_ON_MAIN : OPEN) + request.older : 0;
        const fold = new Fold(all, [...ends, ...request.keep]);
        let counted = 0;
        mainTips.forEach((tip, i) => {
            const depth = fold.main(tip, open, i ? [] : distant.map(({ commit, depth }) => ({ id: commit.id, depth })));
            counted = i ? counted : depth;
        });
        lines.forEach(l => foldLine(fold, l));

        const loaded = fold.result;
        const moves = await this.readMoves(
            Object.keys(loaded).filter(id => !loaded[id].run),
            submodules,
        );
        const commits = Object.fromEntries(
            Object.values(loaded).map(c => [
                c.id,
                { ...c, pushed: !unpushed.has(c.id) || undefined, landed: landed(c.id), moves: moves.get(c.id) },
            ]),
        );
        const shown = onMain && refs.mainline && !names.includes(refs.mainline) ? [...names, refs.mainline] : names;
        const lanes = new Map<string, Lane>(lines.map(({ lane }) => [lane.name, { ...lane, madeAt: ages.get(lane.name) }]));
        if (refs.mainline && sides) { lanes.set(refs.mainline, { name: refs.mainline, ...sides }); }
        return {
            lanes: ['', ...shown].flatMap(name => lanes.get(name) ?? []),
            commits,
            older: mainShown ? Math.max(0, total - counted) : 0,
        };
    }

    private readMain(tips: readonly string[]) {
        const key = tips.join();
        if (this.main?.key !== key) {
            this.depths.clear();
            const commits = tips.length ? this.log(['--first-parent', `--max-count=${MAIN_LIMIT}`, ...tips]) : Promise.resolve([]);
            const total = tips.length ? this.count([tips[0]]) : Promise.resolve(0);
            const main = { key, commits, total };
            // What went wrong once is asked again
            [commits, total].forEach(read =>
                read.catch(() => {
                    if (this.main === main) { this.main = undefined; }
                }),
            );
            this.main = main;
        }
        return this.main;
    }

    /** When branches were made that end on the same commit as another one. Nothing else tells whose commits those are. */
    private async readAges(branches: readonly Branch[]): Promise<ReadonlyMap<string, number>> {
        const twins = branches.filter(b => b.name && b.local && branches.some(o => o !== b && o.local === b.local));
        const ages = twins.map(async ({ name }) => {
            const moves = await this.git.value(['log', '-g', '--date=unix', '--format=%gd', HEADS + name, '--']);
            return [name, Number(/@\{(\d+)\}$/.exec(moves)?.[1] ?? 0)] as const;
        });
        return new Map(await Promise.all(ages));
    }

    /** Tells which commits are part of the main branch, here or on its remote. */
    private async readLanded(tips: readonly string[], main: Branch | undefined): Promise<(id: string) => Commit['landed']> {
        const missing = async (tip: string | undefined) =>
            tip ? this.ids(['--first-parent', '--max-count=20000', ...tips, '--not', tip]) : undefined;
        const [notHere, notThere] = await Promise.all([missing(main?.local), missing(main?.remote)]);
        return id => {
            const here = notHere && !notHere.has(id),
                there = notThere && !notThere.has(id);
            return here && there ? 'both' : here ? 'here' : there ? 'there' : undefined;
        };
    }

    private async readLines(branches: readonly Branch[], mainTips: readonly string[]): Promise<Line[]> {
        const lines = new Map(
            branches.map(branch => {
                const key = [branch.name, branch.local, branch.remote, ...mainTips].join();
                return [key, this.lines.get(key) ?? this.readLine(branch, mainTips)] as const;
            }),
        );
        this.lines = lines;
        try {
            return await Promise.all(lines.values());
        } catch (error) {
            this.lines = new Map();
            throw error;
        }
    }

    private async readLine(branch: Branch, mainTips: readonly string[]): Promise<Line> {
        const range = ['--first-parent', '--exclude-first-parent-only', ...tipsOf(branch), '--not', ...mainTips];
        const [commits, sides] = await Promise.all([this.log([`--max-count=${LANE_LIMIT}`, ...range]), this.sides(branch)]);
        const ids = new Set(commits.map(c => c.id));
        let start = commits.find(c => c.parents[0] && !ids.has(c.parents[0]))?.parents[0];
        let rest = 0;
        if (commits.length === LANE_LIMIT) {
            const listing = (await this.git.read(['rev-list', '--parents', ...range])).trim().split('\n');
            rest = listing.length - LANE_LIMIT;
            start = listing[listing.length - 1].split(' ')[1];
        }
        return { lane: { name: branch.name, ...sides }, commits, rest, start };
    }

    /** How a branch stands against its remote. */
    private async sides({ name, local, remote }: Branch): Promise<Omit<Lane, 'name'>> {
        if (!local || !remote || local === remote) { return { ahead: 0, behind: 0 }; }
        const [ahead, behind] = (await this.git.read(['rev-list', '--left-right', '--count', `${local}...${remote}`]))
            .split('\t')
            .map(Number);
        return { ahead, behind, rewritten: (behind > 0 && (await this.replacedIt(name, remote))) || undefined };
    }

    /**
     * Whether a branch once had a commit and then replaced it, going by git's record of the branch's moves. A pull that was
     * taken back doesn't count: those commits are somebody else's, and they are still to come.
     */
    private async replacedIt(branch: string, commit: string): Promise<boolean> {
        const listing = await this.git.value(['log', '-g', `--max-count=${MOVES}`, '--format=%H %gs', HEADS + branch, '--']);
        const moves = withoutUndone(
            listing
                .split('\n')
                .filter(Boolean)
                .map(l => ({ id: l.slice(0, l.indexOf(' ')), why: l.slice(l.indexOf(' ') + 1) })),
        );
        const has = (id: string) => isIn(this.git, commit, id);
        let left = 1;
        while (left < moves.length && !(await has(moves[left].id))) { left++; }
        if (left >= moves.length) { return false; }
        let came = left;
        while (came + 1 < moves.length && (await has(moves[came + 1].id))) { came++; }
        return !(/^(pull|merge|visual-git: merge)\b/.test(moves[came].why) && /^(reset|visual-git: reset)\b/.test(moves[left - 1].why));
    }

    private async readDistant(ids: readonly string[], mainTip: string | undefined): Promise<{ commit: Commit; depth: number }[]> {
        const wanted = [...new Set(ids)],
            unknown = wanted.filter(id => !this.distant.has(id));
        if (unknown.length) { (await this.log(['--no-walk=unsorted', ...unknown])).forEach(c => this.distant.set(c.id, c)); }
        await Promise.all(
            wanted
                .filter(id => mainTip && !this.depths.has(id))
                .map(async id => this.depths.set(id, await this.count([`${id}..${mainTip}`]))),
        );
        return wanted.flatMap(id => {
            const commit = this.distant.get(id);
            return commit ? { commit, depth: this.depths.get(id) ?? 0 } : [];
        });
    }

    /** Which commits move a submodule, and from where to where. */
    private async readMoves(ids: readonly string[], submodules: readonly string[]): Promise<ReadonlyMap<string, Commit['moves']>> {
        const unknown = submodules.length ? ids.filter(id => !this.moves.has(id)) : [];
        if (!unknown.length) { return this.moves; }
        const listing = await this.git.read(
            [
                '-c',
                'core.quotePath=false',
                'diff-tree',
                '--stdin',
                '--root',
                '-r',
                '--raw',
                '--no-abbrev',
                '--no-renames',
                '--',
                ...submodules,
            ],
            { input: `${unknown.join('\n')}\n` },
        );
        unknown.forEach(id => this.moves.set(id, undefined));
        const pin = (mode: string, id: string) => (mode === '160000' ? id : undefined);
        let commit = '';
        for (const row of listing.split('\n').filter(Boolean)) {
            const change = /^:(\d+) (\d+) (\w+) (\w+) \w+\t(.+)$/.exec(row);
            if (!change) {
                commit = row;
            } else {
                const from = pin(change[1], change[3]),
                    to = pin(change[2], change[4]);
                if (from || to) { this.moves.set(commit, { ...this.moves.get(commit), [change[5]]: { from, to } }); }
            }
        }
        return this.moves;
    }

    private async ids(args: readonly string[]): Promise<Set<string>> {
        return new Set((await this.git.read(['rev-list', ...args])).split('\n').filter(Boolean));
    }

    private async count(range: readonly string[]): Promise<number> {
        return Number(await this.git.read(['rev-list', '--count', '--first-parent', ...range]));
    }

    private async log(args: readonly string[]): Promise<Commit[]> {
        const fields = (await this.git.read(['log', '-z', '--no-show-signature', LOG_FORMAT, ...args, '--'])).split('\0');
        const commits: Commit[] = [];
        for (let i = 0; i + FIELDS <= fields.length; i += FIELDS) {
            const [id, parents, author, email, time, subject] = fields.slice(i, i + FIELDS);
            const mine = !!this.email && email === this.email;
            commits.push({ id, author, subject, time: Number(time) * 1000, parents: parents ? parents.split(' ') : [], mine });
        }
        return commits;
    }
}

interface Move {
    /** Where the branch went. */
    readonly id: string;
    /** What git noted about it, such as `commit: Fix typo`. */
    readonly why: string;
}

/** Leaves out moves that Undo has taken back, latest first. Its own move goes to where the branch had been before. */
function withoutUndone(moves: readonly Move[]): Move[] {
    const kept: Move[] = [];
    for (let i = 0; i < moves.length; i++) {
        while (moves[i].why === UNDO_NOTE) {
            const back = moves.findIndex((m, at) => at > i && m.id === moves[i].id);
            if (back < 0) { break; }
            i = back;
        }
        kept.push(moves[i]);
    }
    return kept;
}

/** The ends of a branch: here, and on its remote. */
function tipsOf(branch: Branch | undefined): string[] {
    return [...new Set([branch?.local, branch?.remote].filter(id => id !== undefined))];
}

function foldLine(fold: Fold<Commit>, { commits, rest, start }: Line): void {
    const ids = new Set(commits.map(c => c.id)),
        inside = new Set(commits.map(c => c.parents[0]));
    commits.filter(c => !inside.has(c.id)).forEach(tip => fold.branch(tip.id, OPEN, ids));
    const oldest = rest ? commits.find(c => c.parents[0] && !ids.has(c.parents[0])) : undefined;
    if (oldest) { fold.count(oldest.parents[0], rest, oldest, start ? [start] : []); }
}
