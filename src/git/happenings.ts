import type { Folder } from './folders';
import type { Git } from './git';
import type { Refs } from './refs';
import { basename } from 'node:path';
import { count, shortId } from '../shared/model';
import type { Fetched, Happening } from '../shared/protocol';

/** The most new commits that are named one by one. */
const NAMED = 50;

/** What can change without the graph doing it. */
export interface Outside {
    readonly refs: Pick<Refs, 'heads' | 'remotes' | 'tags' | 'branches' | 'mainline' | 'remoteNames'>;
    readonly folders: readonly Folder[];
    readonly stashes: readonly string[];
}

export type News = Omit<Happening, 'id' | 'time' | 'outside'>;

/** Tells what happened between two looks at a repository. Git keeps a record of what was done in each folder, but not by whom. */
export async function whatHappened(git: Git, before: Outside, after: Outside): Promise<{ news: News[]; fetched?: Fetched }> {
    const news: News[] = [];
    const explained = new Set<string>();
    for (const folder of after.folders) {
        const was = before.folders.find(f => f.path === folder.path);
        if (!was) {
            news.push({
                title: `opened ${folder.branch ?? shortId(folder.head)} in a new folder`,
                where: basename(folder.path),
                branch: folder.branch,
                commits: [],
            });
            if (folder.branch) { explained.add(folder.branch); }
        } else if (was.head !== folder.head || was.branch !== folder.branch) {
            const title = await lastDone(git.at(folder.path), was.head);
            const commits = was.branch === folder.branch ? await newCommits(git, was.head, folder.head) : [];
            news.push({
                title: title ?? `moved ${folder.branch ?? 'to another commit'}`,
                where: basename(folder.path),
                branch: folder.branch,
                commits,
            });
            if (folder.branch) { explained.add(folder.branch); }
        }
    }
    for (const folder of before.folders.filter(f => !after.folders.some(a => a.path === f.path))) {
        news.push({ title: 'was removed', where: basename(folder.path), branch: folder.branch, commits: [] });
    }
    for (const [name, was, now] of differences(before.refs.heads, after.refs.heads)) {
        if (explained.has(name)) { continue; }
        const commits = was && now ? await newCommits(git, was, now) : [];
        news.push({
            title: !was
                ? `${name} was created`
                : !now
                  ? `${name} was deleted`
                  : commits.length
                    ? `${name} got ${count(commits.length, 'new commit')}`
                    : `${name} was moved`,
            where: '',
            branch: name,
            commits,
        });
    }
    for (const [name, was, now] of differences(before.refs.tags, after.refs.tags)) {
        news.push({ title: `The tag ${name} was ${!was ? 'added' : !now ? 'deleted' : 'moved'}`, where: '', commits: [] });
    }
    const stashed = after.stashes.filter(id => !before.stashes.includes(id)).length;
    if (stashed) { news.push({ title: `${count(stashed, 'new stash', 'new stashes')}`, where: '', commits: [] }); }

    const remote = differences(before.refs.remotes, after.refs.remotes);
    // Git's record of a remote's branch says whether it moved because of a push from here, or a fetch
    const isPush = async ([ref, , now]: Difference) =>
        !!now &&
        after.refs.heads[ownName(after, ref)] === now &&
        (await git.value(['log', '-g', '--max-count=1', '--format=%gs', `refs/remotes/${ref}`, '--'])).includes('push');
    const pushes = await Promise.all(remote.map(isPush));
    remote
        .filter((_, i) => pushes[i])
        .forEach(([ref]) => news.push({ title: `${ownName(after, ref)} was pushed`, where: '', branch: ownName(after, ref), commits: [] }));
    const got = remote.filter((_, i) => !pushes[i]);
    if (!got.length) { return { news }; }
    const names = (list: typeof got) => list.map(([ref]) => ownName(after, ref));
    const fetched = {
        changed: names(got.filter(([, was, now]) => was && now)),
        added: names(got.filter(([, was]) => !was)),
        deleted: names(got.filter(([, , now]) => !now)),
    };
    news.push(await describeFetch(git, after, got, fetched));
    return { news, fetched };
}

/** `6 new on main, news on table-virtualization, 13 other branches changed, 3 new, 2 deleted`. */
async function describeFetch(git: Git, { refs }: Outside, got: readonly Difference[], fetched: Fetched): Promise<News> {
    const main = got.find(([ref, was, now]) => was && now && ref === refs.branches.get(refs.mainline ?? '')?.remoteRef);
    const commits = main ? await newCommits(git, main[1]!, main[2]!) : [];
    const yours = fetched.changed.filter(name => name !== refs.mainline && refs.heads[name]);
    const others = fetched.changed.length - yours.length - (main ? 1 : 0);
    const parts = [
        main &&
            (commits.length
                ? `${commits.length === NAMED ? `${NAMED} or more` : commits.length} new on ${refs.mainline}`
                : `${refs.mainline} was changed`),
        yours.length && `news on ${yours.length > 2 ? `${yours.length} of your branches` : yours.join(' and ')}`,
        others &&
            `${count(others, main || yours.length ? 'other branch' : 'branch', main || yours.length ? 'other branches' : 'branches')} changed`,
        fetched.added.length && `${fetched.added.length} new`,
        fetched.deleted.length && `${fetched.deleted.length} deleted`,
    ];
    return {
        title: parts.filter(Boolean).join(', '),
        where: refs.remoteNames[0] ?? '',
        branch: main ? refs.mainline : yours[0],
        commits,
        fetched: true,
    };
}

type Difference = readonly [name: string, was: string | undefined, now: string | undefined];

function differences(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): Difference[] {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .filter(name => before[name] !== after[name])
        .map(name => [name, before[name], after[name]]);
}

/** The name this machine uses for a remote's branch. */
function ownName({ refs }: Outside, remoteRef: string): string {
    const remote = refs.remoteNames.find(r => remoteRef.startsWith(`${r}/`));
    return [...refs.branches.values()].find(b => b.remoteRef === remoteRef)?.name ?? remoteRef.slice((remote?.length ?? -1) + 1);
}

async function newCommits(git: Git, from: string, to: string): Promise<string[]> {
    if (!from || !to) { return []; }
    return (await git.value(['rev-list', '--first-parent', '--reverse', `--max-count=${NAMED}`, to, `^${from}`]))
        .split('\n')
        .filter(Boolean);
}

/** What was done last in a folder, in words, going by git's own record of it. */
async function lastDone(git: Git, since: string): Promise<string | undefined> {
    const entries = (await git.value(['log', '-g', '--max-count=30', '--format=%H%x1f%gs', 'HEAD', '--']))
        .split('\n')
        .filter(Boolean)
        .map(l => l.split('\x1f'));
    const until = entries.findIndex(([id]) => id === since);
    const done = (until < 0 ? entries.slice(0, 1) : entries.slice(0, until)).map(([, what]) => what);
    if (!done.length) { return undefined; }
    const title = inWords(done[0]);
    return done.length > 1 && done.every(what => /^commit(:| \((amend|initial|merge)\))/.test(what))
        ? `made ${done.length} commits, last ${title.replace(/^committed /, '')}`
        : title;
}

/** Translates an entry of git's record, such as `commit: Fix typo` or `checkout: moving from a to b`. */
export function inWords(entry: string): string {
    const [, action, said] = /^([^:]*)(?:: ?([^]*))?$/.exec(entry) as unknown as [string, string, string | undefined];
    const [verb] = action.split(' ');
    switch (verb) {
        case 'commit':
            return action.includes('(amend)')
                ? `changed the last commit, “${said}”`
                : action.includes('(merge)')
                  ? `merged: “${said}”`
                  : `committed “${said}”`;
        case 'checkout':
            return `switched to ${said?.replace(/^moving from .+ to /, '').replace(/^([0-9a-f]{7})[0-9a-f]{33,}$/, '$1')}`;
        case 'merge':
            return `merged ${action.slice(6)}`;
        case 'pull':
            return 'pulled';
        case 'rebase':
            return 'rebased';
        case 'reset':
            return `reset to ${said?.replace(/^moving to /, '').replace(/^([0-9a-f]{7})[0-9a-f]{33,}$/, '$1')}`;
        case 'cherry-pick':
            return `copied “${said}”`;
        case 'revert':
            return `reverted: “${said}”`;
        case 'visual-git':
            return `${said}`;
        default:
            return entry || 'changed';
    }
}
