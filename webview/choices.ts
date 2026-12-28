import {
    alsoChanged,
    branchOf,
    changes,
    contains,
    count,
    here,
    line,
    onlyIn,
    ownerOf,
    shortName,
    spokenName,
    tipOf,
    weigh,
    worktreeOf,
    type Branch,
    type Lane,
    type Repo,
    type Worktree,
} from '../src/shared/model';
import type { Operation } from '../src/shared/operations';
import { clashText, filesTitle, stashTitle } from '../src/shared/names';
import { plan, type Plan } from '../src/shared/plan';
import type { Target } from '../src/shared/protocol';
import type { Layout } from './layout';
import type { PictureName } from './pictures';

/** Something the graph asks before it can go on. */
export interface Ask {
    readonly title: string;
    readonly value: string;
    readonly button: string;
    /** Branch, tag and folder names have rules; other texts don't. */
    readonly kind: 'branch' | 'tag' | 'folder' | 'text';
    /** Files to pick from. */
    readonly files?: readonly string[];
    /** Offer to open the new branch in a folder of its own. */
    readonly offerFolder?: boolean;
    readonly make: (value: string, options: { readonly files?: readonly string[]; readonly ownFolder: boolean }) => Operation;
}

/** One thing someone can do: what it is called, what it does in one sentence, and the step itself. */
export interface Choice {
    readonly picture?: PictureName;
    readonly label: string;
    readonly say?: string;
    readonly op?: Operation;
    /** For things that aren't steps: what to open, or what to do in the view. */
    readonly open?: Target;
    readonly run?: ViewAction;
    readonly ask?: Ask;
    readonly danger?: boolean;
}

export type ViewAction = { readonly kind: 'hide' | 'focus'; readonly branch: string } | { readonly kind: 'copy'; readonly text: string };

/** A choice that was checked against the repository. */
export interface Offer extends Choice {
    readonly plan?: Plan;
}

/** Choices that can be done, or why none can. */
export interface Offers {
    readonly items: readonly Offer[];
    readonly why?: string;
}

/** What someone is dragging. */
export type Dragged =
    | { readonly kind: 'branch'; readonly branch: string; /** Dragged by its last commit. */ readonly commit?: string }
    | { readonly kind: 'commits'; readonly commits: readonly string[] }
    | { readonly kind: 'head' | 'pin' }
    | { readonly kind: 'remote'; readonly branch: string }
    | { readonly kind: 'tag'; readonly tag: string }
    | { readonly kind: 'folder'; readonly folder: string }
    | { readonly kind: 'files'; readonly folder: string }
    | { readonly kind: 'stash'; readonly stash: string };

/** Where it is held: over a lane and maybe one of its commits, below all lanes, or over the stash. */
export type DropTarget = { readonly lane: string; readonly commit?: string } | 'new' | 'stash';

/** A choice that may not apply; the conditions before it decide. */
type Maybe = Choice | false | '' | undefined;

/** What someone can do with the things in the graph. */
export class Choices {
    constructor(
        private readonly repo: Repo,
        private readonly layout: Layout,
    ) {}

    /** Leaves out what can't be done, and tells why if that is everything. */
    check(choices: readonly Maybe[], otherwise?: string): Offers {
        let why: string | undefined;
        const items = choices
            .filter(c => !!c)
            .flatMap((choice): Offer[] => {
                const planned = choice.op && plan(this.repo, choice.op);
                if (typeof planned === 'string') {
                    why ??= planned;
                    return [];
                }
                return [{ ...choice, plan: planned }];
            });
        return { items, why: items.length ? undefined : (otherwise ?? why) };
    }

    // What there is to do with a commit, a branch, a folder, a stash

    forCommits(ids: readonly string[]): readonly Offer[] {
        const { repo, layout } = this,
            [first] = ids,
            last = ids[ids.length - 1],
            current = repo.head.branch;
        const branch = ownerOf(repo, first, layout.laneOf[first]),
            onCurrent = contains(repo, repo.head.id, first);
        const copy = current && !onCurrent && this.copy(ids, current);
        const compare: Choice =
            ids.length > 1
                ? { label: 'Open changes', open: { kind: 'commits', from: first, to: last } }
                : { label: 'Open changes', open: { kind: 'commit', commit: first } };
        const hash: Choice = { label: ids.length > 1 ? 'Copy hashes' : 'Copy hash', run: { kind: 'copy', text: ids.join('\n') } };
        if (ids.length > 1) {
            const isEnd = branch && repo.branches[branch].local === last;
            return this.check([
                branch && { ...this.squash(branch, ids.slice(1), first), label: `Squash ${ids.length} into one` },
                branch && this.drop(branch, ids),
                isEnd && this.split(branch, first),
                copy,
                compare,
                hash,
            ]).items;
        }
        const commit = repo.commits[first],
            own = branch ? line(repo.commits, repo.branches[branch].local) : [];
        const changeable = !!branch && own.indexOf(first) > 0 && commit.parents.length === 1;
        const change = changeable
            ? [this.squash(branch, [first], commit.parents[0]), this.reword(branch, first), this.drop(branch, [first])]
            : [];
        const unpushed = layout.status[first] === 'local',
            end = this.branchEndingAt(first),
            isEnd = branch && repo.branches[branch].local === first;
        const open = end && worktreeOf(repo, end);
        return this.check([
            open ? !open.current && this.openFolder(open) : end ? this.checkOut(end) : first !== repo.head.id && this.look(first),
            this.newBranch(first),
            copy,
            repo.outer && this.pin(first),
            ...(unpushed ? change : []),
            onCurrent && commit.parents.length === 1 && this.revert(first),
            ...(unpushed ? [] : change),
            end && !open && this.addFolder(end),
            unpushed && !isEnd && !!branch && this.push(branch, first),
            unpushed && !isEnd && changeable && this.split(branch, first),
            onCurrent && !!current && first !== repo.head.id && line(repo.commits, repo.head.id).includes(first) && this.reset(first),
            this.addTag(first),
            compare,
            hash,
        ]).items;
    }

    forBranch(name: string): readonly Offer[] {
        const { repo } = this,
            current = repo.head.branch,
            { mainline } = repo;
        if (!name) { return this.check([this.newBranch(repo.head.id)]).items; }
        const branch = repo.branches[name],
            lane = this.lane(name),
            open = worktreeOf(repo, name),
            ref = branch.local ? name : branch.remoteRef!;
        const own = branch.local && name !== mainline ? onlyIn(repo, branch.local, this.mainTip()).filter(id => !repo.commits[id].run) : [];
        const other = name !== current;
        return this.check([
            other && (open ? this.openFolder(open) : this.checkOut(name)),
            open && (other || repo.kind === 'worktree') && this.openWindow(open),
            other && !open && this.leave(name),
            other && !!current && this.merge(ref, current),
            other && !!current && { ...this.rebase(current, ref), label: `Rebase ${shortName(current)} onto it` },
            !!mainline && name !== mainline && current !== mainline && !!branch.local && this.merge(name, mainline),
            lane.behind > 0 && this.pull(name),
            lane.behind > 0 && lane.ahead > 0 && this.pull(name, true),
            !!branch.local && (lane.ahead > 0 || !branch.remote || lane.rewritten) && this.push(name),
            own.length > 1 &&
                own.length === onlyIn(repo, branch.local, this.mainTip()).length && {
                    ...this.squash(name, own.slice(1), own[0]),
                    label: `Squash all ${own.length}`,
                },
            !other && this.newBranch(repo.head.id),
            other && !open && this.addFolder(name),
            open && !open.current && changes(open) > 0 && this.stashIn(open),
            open && !open.current && this.removeFolder(open),
            other && !open && !!branch.local && name !== mainline && this.remove(name),
            other && { label: 'Show only this branch', run: { kind: 'focus', branch: name } },
            other && { label: 'Hide this lane', run: { kind: 'hide', branch: name } },
            { label: 'Copy name', run: { kind: 'copy', text: name } },
        ]).items;
    }

    forFolder(folder: Worktree): readonly Offer[] {
        return this.check([
            this.openFolder(folder),
            this.openWindow(folder),
            changes(folder) > 0 && this.moveChanges(folder, here(this.repo)!),
            changes(folder) > 0 && this.stashIn(folder),
            this.removeFolder(folder),
        ]).items;
    }

    forFiles(): readonly Offer[] {
        return this.check([
            this.stashHere(),
            { picture: 'commit', label: 'Commit', say: 'Write a message in Source Control.', open: { kind: 'sourceControl' } },
        ]).items;
    }

    forStash(id: string): readonly Offer[] {
        return this.check([
            ...this.bringBack(id),
            this.unstashNew(id),
            { label: 'Show changes', open: { kind: 'stashed', stash: id } },
            this.dropStash(id),
        ]).items;
    }

    forTag(name: string): readonly Offer[] {
        return this.check([
            this.pushTag(name),
            this.look(this.repo.tags[name]),
            this.deleteTag(name),
            { label: 'Copy name', run: { kind: 'copy', text: name } },
        ]).items;
    }

    // What a drop would mean

    forDrop(dragged: Dragged, target: DropTarget): Offers {
        const { repo } = this,
            current = repo.head.branch ?? '';
        if (dragged.kind === 'files') { return this.dropFiles(dragged.folder, target); }
        if (target === 'stash') { return { items: [] }; }
        if (dragged.kind === 'stash') { return this.dropStashOn(dragged.stash, target); }
        const lane = target === 'new' ? undefined : target.lane,
            commit = target === 'new' ? undefined : target.commit;
        const branch = lane ? repo.branches[lane] : undefined,
            isEnd = !commit || commit === (branch?.local ?? branch?.remote);
        switch (dragged.kind) {
            case 'branch':
                return this.dropBranch(dragged.branch, dragged.commit, target);
            case 'commits':
                return this.dropCommits(dragged.commits, target);
            case 'head': {
                if (lane === undefined || (lane === current && isEnd)) { return { items: [] }; }
                if (!isEnd || !lane) { return this.check([commit !== undefined && this.look(commit)]); }
                const open = worktreeOf(repo, lane);
                return this.check(open ? [this.openFolder(open)] : [this.checkOut(lane), this.leave(lane)]);
            }
            case 'remote':
                if (lane !== dragged.branch) { return { items: [], why: `Drop on ${shortName(dragged.branch)} to push` }; }
                return branch?.local
                    ? this.check([this.push(lane, commit && this.layout.status[commit] === 'local' ? commit : undefined)])
                    : { items: [] };
            case 'tag':
                return commit ? this.check([this.moveTag(dragged.tag, commit)]) : { items: [], why: 'Drop on a commit' };
            case 'folder': {
                const folder = repo.worktrees.find(w => w.path === dragged.folder);
                return !folder || !lane || lane === folder.branch ? { items: [] } : this.check([this.switchFolder(folder, lane)]);
            }
            case 'pin': {
                const to = commit ?? branch?.local ?? branch?.remote;
                return to ? this.check([this.pin(to)]) : { items: [] };
            }
        }
    }

    private dropBranch(name: string, commit: string | undefined, target: DropTarget): Offers {
        const { repo } = this,
            branch = repo.branches[name],
            ref = branch.local ? name : branch.remoteRef!;
        if (target === 'new') { return this.check([this.newBranch(tipOf(repo, ref)!)]); }
        if (target === 'stash') { return { items: [] }; }
        const { lane } = target,
            other = repo.branches[lane];
        if (lane === name) {
            const { ahead, behind } = this.lane(name);
            return this.check([
                !!branch.local && behind > 0 && this.pull(name),
                !!branch.local && behind > 0 && ahead > 0 && this.pull(name, true),
            ]);
        }
        if (!other) { return { items: [], why: 'Name a branch there first' }; }
        if (target.commit && target.commit !== other.local && target.commit !== other.remote) {
            return branch.local ? this.check([this.rebase(name, lane, target.commit)]) : { items: [], why: 'Check it out first' };
        }
        const onto = other.local ? lane : other.remoteRef!;
        const single = commit && other.local && repo.commits[commit].parents.length === 1 && onlyIn(repo, commit, other.local).length > 1;
        return this.check([
            !!other.local && this.merge(ref, lane),
            !!branch.local && this.rebase(name, onto),
            !!single && { ...this.copy([commit], lane), label: 'Copy last commit only' },
        ]);
    }

    private dropCommits(ids: readonly string[], target: DropTarget): Offers {
        const { repo, layout } = this,
            [first] = ids,
            last = ids[ids.length - 1],
            owner = ownerOf(repo, first, layout.laneOf[first]);
        const isEnd = !!owner && repo.branches[owner].local === last;
        if (target === 'stash') { return { items: [] }; }
        if (target === 'new') {
            return this.check([this.newBranch(last), isEnd && layout.status[first] === 'local' && this.split(owner, first)]);
        }
        const { lane, commit } = target;
        if (lane === layout.laneOf[first]) {
            if (!owner || !commit || ids.includes(commit) || !line(repo.commits, repo.branches[owner].local).includes(commit)) {
                return { items: [] };
            }
            return this.check([this.place(owner, ids, commit), this.squash(owner, ids, commit)]);
        }
        const other = repo.branches[lane];
        if (!other?.local) { return { items: [], why: other ? `Check out ${shortName(lane)} first` : 'Name a branch there first' }; }
        const move = !!owner && this.move(ids, owner, lane);
        return this.check([!!commit && isEnd && commit !== other.local && this.replant(ids, owner, commit), this.copy(ids, lane), move]);
    }

    private dropFiles(path: string, target: DropTarget): Offers {
        const { repo } = this,
            folder = repo.worktrees.find(w => w.path === path)!,
            mine = here(repo)!;
        // A drop has said enough; the name can wait
        if (target === 'stash') { return this.check([folder.current ? { ...this.stashHere(), ask: undefined } : this.stashIn(folder)]); }
        if (target === 'new') {
            return folder.current
                ? this.check([
                      {
                          ...this.newBranch(repo.head.id),
                          picture: 'take',
                          label: 'New branch with these',
                          say: 'A new branch starts here, and your changes go with you.',
                      },
                  ])
                : { items: [] };
        }
        if (target.lane === (folder.branch ?? '')) { return { items: [] }; }
        const there = worktreeOf(repo, target.lane);
        if (there) { return this.check([this.moveChanges(folder, there)]); }
        if (target.lane === '' && !repo.head.branch) { return this.check([this.moveChanges(folder, mine)]); }
        return folder.current
            ? this.check([this.takeTo(target.lane)])
            : { items: [], why: `${shortName(target.lane)} isn’t open in a folder` };
    }

    private dropStashOn(id: string, target: DropTarget): Offers {
        const { repo } = this;
        if (target === 'new') { return this.check([this.unstashNew(id)]); }
        if (target === 'stash') { return { items: [] }; }
        if (target.lane === (repo.head.branch ?? '')) { return this.check(this.bringBack(id)); }
        const there = worktreeOf(repo, target.lane);
        return this.check(there ? [this.unstash(id, false, there), this.unstash(id, true, there)] : [this.unstashOn(id, target.lane)]);
    }

    // The steps, in words

    private merge(from: string, into: string): Choice {
        const { repo } = this,
            theirs = tipOf(repo, from),
            ours = repo.branches[into]?.local,
            name = spokenName(repo, from);
        const n = weigh(repo.commits, onlyIn(repo, theirs, ours)),
            forward = !!ours && !!theirs && contains(repo, theirs, ours);
        return {
            picture: forward ? 'forward' : 'merge',
            label: `Merge into ${shortName(into)}`,
            op: { kind: 'merge', from, into },
            say: forward
                ? `${shortName(into)} has nothing new of its own, so it just moves up ${count(n, 'commit')}.`
                : `${shortName(into)} gets ${count(n, 'commit')} from ${name}, joined by one new commit. ${name} stays as it is.`,
        };
    }

    private rebase(branch: string, onto: string, at?: string): Choice {
        const { repo } = this,
            base = at ?? tipOf(repo, onto),
            n = weigh(repo.commits, onlyIn(repo, repo.branches[branch]?.local, base));
        const where = at ? `“${repo.commits[at].subject}”` : spokenName(repo, onto),
            name = shortName(branch);
        return {
            picture: 'rebase',
            label: at ? 'Rebase onto this commit' : `Rebase onto ${where}`,
            op: { kind: 'rebase', branch, onto, at },
            say: n
                ? `${name}’s ${count(n, 'commit')} ${n === 1 ? 'gets' : 'get'} rebuilt on top of ${where}.`
                : `${name} has no commits of its own, so it simply moves up to ${where}.`,
        };
    }

    pull(branch: string, rebase = false): Choice {
        const { ahead, behind } = this.lane(branch),
            remote = this.remoteOf(branch),
            op = { kind: 'pull', branch, rebase } as const;
        if (rebase) {
            return {
                picture: 'rebase',
                label: 'Pull, mine on top',
                op,
                say: `${capital(remote)}’s ${count(behind, 'commit')} first, then your ${ahead} rebuilt after ${behind > 1 ? 'them' : 'it'}. Keeps one straight line.`,
            };
        }
        if (ahead) {
            return {
                picture: 'merge',
                label: 'Pull and merge',
                op,
                say: `Joins ${remote}’s ${count(behind, 'commit')} and your ${ahead} with one new commit.`,
            };
        }
        return { picture: 'pull', label: 'Pull', op, say: `${shortName(branch)} moves up to match ${remote}.` };
    }

    push(branch: string, upTo?: string): Choice {
        const { repo } = this,
            { ahead, rewritten } = this.lane(branch),
            known = repo.branches[branch],
            remote = this.remoteOf(branch);
        const op = { kind: 'push', branch, upTo } as const;
        if (upTo && upTo !== known.local) {
            return {
                picture: 'push',
                label: 'Push up to here',
                op,
                say: `${capital(remote)} gets this commit and those before it. Later ones stay with you.`,
            };
        }
        if (!known.remote) {
            return { picture: 'push', label: 'Publish', op, say: `Puts ${shortName(branch)} on ${remote} so others can see it.` };
        }
        if (rewritten) {
            return {
                picture: 'push',
                label: 'Force-push',
                op,
                say: `Replaces the old version on ${remote} with yours. This can’t be undone.`,
            };
        }
        return { picture: 'push', label: `Push ${ahead}`, op, say: `${capital(remote)} catches up with your commits.` };
    }

    private copy(commits: readonly string[], to: string): Choice {
        const several = commits.length > 1;
        return {
            picture: 'copy',
            label: `Copy to ${shortName(to)}`,
            op: { kind: 'copy', commits, to },
            say: several
                ? `Copies land on ${shortName(to)}. The originals stay where they are.`
                : `A copy lands on ${shortName(to)}. The original stays where it is.`,
        };
    }

    private move(commits: readonly string[], from: string, to: string): Choice {
        const several = commits.length > 1;
        return {
            picture: 'move',
            label: `Move to ${shortName(to)}`,
            op: { kind: 'move', commits, from, to },
            say: `${several ? 'They land' : 'It lands'} on ${shortName(to)} and ${several ? 'leave' : 'leaves'} ${shortName(from)}.`,
        };
    }

    private replant(commits: readonly string[], branch: string, onto: string): Choice {
        return {
            picture: 'replant',
            label: 'Continue from here',
            op: { kind: 'replant', commits, branch, onto },
            say: `The end of ${shortName(branch)} (${count(commits.length, 'commit')}) now grows out of “${this.repo.commits[onto].subject}”.`,
        };
    }

    private squash(branch: string, commits: readonly string[], into: string): Choice {
        const { subject } = this.repo.commits[into],
            n = new Set([into, ...commits]).size;
        const op = { kind: 'squash', branch, commits, into } as const;
        return {
            picture: 'squash',
            label:
                commits.length > 1
                    ? `Squash ${n} into one`
                    : `Squash into “${subject.length > 16 ? `${subject.slice(0, 15).trimEnd()}…` : subject}”`,
            op,
            say: `${count(n, 'commit')} become one. No changes are lost.`,
            ask: {
                title: 'Message of the new commit',
                value: subject,
                button: 'Squash',
                kind: 'text',
                make: message => ({ ...op, message: message === subject ? undefined : message }),
            },
        };
    }

    private drop(branch: string, commits: readonly string[]): Choice {
        const several = commits.length > 1;
        return {
            picture: 'drop',
            danger: true,
            label: several ? `Drop ${commits.length} commits` : 'Drop commit',
            op: { kind: 'drop', branch, commits },
            say: `${several ? 'Their' : 'Its'} changes disappear from ${shortName(branch)}.`,
        };
    }

    private place(branch: string, commits: readonly string[], after: string): Choice {
        const { repo } = this,
            what = commits.length > 1 ? count(commits.length, 'commit') : `“${repo.commits[commits[0]].subject}”`;
        return {
            picture: 'place',
            label: 'Place after this',
            op: { kind: 'place', branch, commits, after },
            say: `Reorders ${shortName(branch)}: ${what} ${commits.length > 1 ? 'come' : 'comes'} right after “${repo.commits[after].subject}”.`,
        };
    }

    private reword(branch: string, commit: string): Choice {
        const { subject } = this.repo.commits[commit],
            op = { kind: 'reword', branch, commit, message: subject } as const;
        return {
            picture: 'words',
            label: 'Edit message',
            say: 'Same changes, new message.',
            op,
            ask: { title: 'Edit the message', value: subject, button: 'Save', kind: 'text', make: message => ({ ...op, message }) },
        };
    }

    private revert(commit: string): Choice {
        return {
            picture: 'revert',
            label: 'Revert',
            op: { kind: 'revert', commit },
            say: 'Adds a new commit that undoes this one. History stays intact.',
        };
    }

    private reset(commit: string): Choice {
        const name = shortName(this.repo.head.branch);
        return {
            picture: 'reset',
            danger: true,
            label: `Reset ${name} to here`,
            op: { kind: 'reset', commit },
            say: `${name} jumps back to this commit.${changes(here(this.repo)) ? ' Your uncommitted changes stay.' : ''}`,
        };
    }

    newBranch(at: string): Choice {
        const value = this.freeName('feature/new-idea');
        return {
            picture: 'branch',
            label: 'New branch here',
            say: 'A new lane starts at this commit. Nothing is copied.',
            op: { kind: 'branch', name: value, at },
            ask: {
                title: 'Name the new branch',
                value,
                button: 'Create',
                kind: 'branch',
                offerFolder: this.repo.kind !== 'submodule',
                make: (name, { ownFolder }) =>
                    ownFolder ? { kind: 'addFolder', branch: name, at, name: this.folderFor(name) } : { kind: 'branch', name, at },
            },
        };
    }

    private split(branch: string, from: string): Choice {
        const value = this.freeName(`${branch}-2`);
        return {
            picture: 'move',
            label: 'Move to a new branch',
            say: `This commit and everything after it leave ${shortName(branch)} for a new lane.`,
            op: { kind: 'split', branch, from, name: value },
            ask: {
                title: 'Name the new branch',
                value,
                button: 'Create',
                kind: 'branch',
                make: name => ({ kind: 'split', branch, from, name }),
            },
        };
    }

    checkOut(branch: string): Choice {
        const local = this.repo.branches[branch]?.local,
            dirty = changes(here(this.repo)) > 0;
        return {
            picture: 'checkOut',
            label: local && dirty ? 'Check out, take changes' : 'Check out',
            op: { kind: 'switch', branch },
            say: local
                ? `You work on ${shortName(branch)} from here.${dirty ? ' Your changes come along.' : ''}`
                : `Makes your own copy of ${shortName(branch)} and switches to it.`,
        };
    }

    private leave(branch: string): Choice | false {
        return (
            changes(here(this.repo)) > 0 && {
                picture: 'leave',
                label: 'Check out, leave changes',
                op: { kind: 'switch', branch, leave: true },
                say: `Your changes wait in the stash while you’re on ${shortName(branch)}. When you come back, you’re offered them.`,
            }
        );
    }

    private look(commit: string): Choice {
        return {
            picture: 'checkOut',
            label: 'Check out commit',
            op: { kind: 'look', commit },
            say: 'Your files go back to this moment. You won’t be on a branch until you make one.',
        };
    }

    private remove(branch: string): Choice {
        return {
            picture: 'remove',
            danger: true,
            label: `Delete ${shortName(branch)}`,
            op: { kind: 'delete', branches: [branch] },
            say: this.repo.branches[branch]?.merged
                ? 'It’s fully merged, so no commits are lost.'
                : 'Commits that exist only here go with it. Undo brings them back.',
        };
    }

    private addTag(commit: string): Choice {
        const value = this.nextVersion();
        return {
            picture: 'tag',
            label: 'Add tag',
            say: 'Pins a name to this commit.',
            op: { kind: 'tag', name: value, commit },
            ask: { title: 'Name the tag', value, button: 'Create', kind: 'tag', make: name => ({ kind: 'tag', name, commit }) },
        };
    }

    private moveTag(name: string, commit: string): Choice {
        return {
            picture: 'tag',
            label: 'Move tag here',
            op: { kind: 'moveTag', name, commit },
            say: 'A remote that has this tag keeps it at the old spot.',
        };
    }

    private pushTag(name: string): Choice {
        return { picture: 'push', label: `Push tag ${name}`, op: { kind: 'pushTag', name }, say: 'Others can see it after this.' };
    }

    private deleteTag(name: string): Choice {
        return {
            picture: 'remove',
            danger: true,
            label: `Delete tag ${name}`,
            op: { kind: 'deleteTag', name },
            say: 'Removes the name, not the commit.',
        };
    }

    openFolder(folder: Worktree): Choice {
        return {
            picture: 'folder',
            label: `Open ${folder.branch ? shortName(folder.branch) : folder.name}`,
            open: { kind: 'worktree', folder: folder.path },
            say: `It’s checked out in the folder ${folder.name}, and git allows a branch in one folder at a time. Opens in its own tab.`,
        };
    }

    openWindow(folder: Worktree): Choice {
        return {
            picture: 'window',
            label: 'Open in new window',
            open: { kind: 'window', folder: folder.path },
            say: `Opens the folder ${folder.name} in a window of its own, to work on its files.`,
        };
    }

    private addFolder(branch: string): Choice | false {
        const value = this.folderFor(branch);
        return (
            this.repo.kind !== 'submodule' && {
                picture: 'addFolder',
                label: 'Open in new folder',
                op: { kind: 'addFolder', branch, name: value },
                say: `Checks out ${shortName(branch)} in a folder of its own, so you can work on both at once. Nothing here changes.`,
                ask: {
                    title: 'Name the folder',
                    value,
                    button: 'Create folder',
                    kind: 'folder',
                    make: name => ({ kind: 'addFolder', branch, name }),
                },
            }
        );
    }

    private switchFolder(folder: Worktree, branch: string): Choice {
        return {
            picture: 'checkOut',
            label: `Switch ${folder.name} to ${shortName(branch)}`,
            op: { kind: 'switchFolder', folder: folder.path, branch },
            say: `That folder moves to ${shortName(branch)}. This one stays where it is.`,
        };
    }

    private removeFolder(folder: Worktree): Choice {
        const n = changes(folder),
            what = folder.branch ? shortName(folder.branch) : 'Its commit';
        return {
            picture: 'remove',
            danger: true,
            label: 'Remove folder',
            op: { kind: 'removeFolders', folders: [folder.path] },
            say: `${what} and its commits stay.${n ? ` The ${count(n, 'uncommitted file')} go to a stash first.` : ''} Files that git ignores, such as installed packages, are deleted.`,
        };
    }

    private stashHere(): Choice {
        const folder = here(this.repo)!,
            files = folder.changed.filter(c => !c.submodule).map(c => c.path),
            value = filesTitle(files),
            n = changes(folder);
        return {
            picture: 'stash',
            label: 'Set aside',
            op: { kind: 'stash' },
            say: `${n > 1 ? `Your ${n} changed files go` : 'Your changed file goes'} to the stash, and your folder is back at the last commit. Bring ${n > 1 ? 'them' : 'it'} back any time, on any branch.`,
            ask: {
                title: 'Set aside as',
                value,
                button: 'Set aside',
                kind: 'text',
                files: folder.unlisted ? undefined : files,
                make: (name, { files }) => ({ kind: 'stash', name: name === value ? undefined : name, files }),
            },
        };
    }

    private stashIn(folder: Worktree): Choice {
        return {
            picture: 'stash',
            label: 'Set aside',
            op: { kind: 'stash', folder: folder.path },
            say: `The changes in ${folder.name} go to the stash. All folders share it, so you can bring them back here.`,
        };
    }

    private takeTo(branch: string): Choice {
        return {
            picture: 'take',
            label: `Take to ${shortName(branch)}`,
            op: { kind: 'switch', branch },
            say: `You switch to ${shortName(branch)} and your changes come along. For when you started on the wrong branch.`,
        };
    }

    private moveChanges(from: Worktree, to: Worktree): Choice {
        return {
            picture: 'take',
            label: to.current ? 'Move here' : `Move to ${to.name}`,
            op: { kind: 'moveChanges', from: from.path, to: to.path },
            say: `The changes leave ${from.current ? 'this folder' : `the ${from.name} folder`} and turn up in ${to.current ? 'this one' : `the ${to.name} folder`}.`,
        };
    }

    /** Swapping instead, when a file in the stash is changed here too. */
    private bringBack(id: string): Choice[] {
        const files = this.repo.stashes.find(s => s.id === id)?.files ?? [];
        return alsoChanged(here(this.repo), files).length ? [this.swap(id)] : [this.unstash(id, false), this.unstash(id, true)];
    }

    unstash(id: string, keep: boolean, folder?: Worktree): Choice {
        const n = this.repo.stashes.find(s => s.id === id)?.files.length ?? 0,
            where = folder ? `the ${folder.name} folder` : `your folder, on ${shortName(this.repo.head.branch)}`;
        return {
            picture: keep ? 'keep' : 'unstash',
            label: keep ? 'Bring back a copy' : 'Bring back',
            op: { kind: 'unstash', stash: id, keep, folder: folder?.path },
            say: `${n > 1 ? `The ${n} files go` : 'The file goes'} back into ${where}.${keep ? ' The stash stays too, for use elsewhere.' : ''}`,
        };
    }

    private swap(id: string): Choice {
        return {
            picture: 'swap',
            label: 'Swap',
            op: { kind: 'swap', stash: id },
            say: `Your current changes go to the stash, and “${stashTitle(this.repo, id)}” comes out.`,
        };
    }

    private unstashOn(id: string, branch: string): Choice {
        return {
            picture: 'unstash',
            label: `Bring back on ${shortName(branch)}`,
            op: { kind: 'unstashOn', stash: id, branch },
            say: `You switch to ${shortName(branch)}, and the files come out of the stash there.${changes(here(this.repo)) ? ' Your current changes come along too.' : ''}`,
        };
    }

    private unstashNew(id: string): Choice {
        const value = this.freeName(`feature/${slug(stashTitle(this.repo, id)) || 'from-stash'}`);
        return {
            picture: 'branch',
            label: 'New branch from it',
            op: { kind: 'unstashNew', stash: id, name: value },
            say: 'Starts a branch at the commit where you set this aside, so it always fits.',
            ask: {
                title: 'Name the new branch',
                value,
                button: 'Create',
                kind: 'branch',
                make: name => ({ kind: 'unstashNew', stash: id, name }),
            },
        };
    }

    private dropStash(id: string): Choice {
        return {
            picture: 'remove',
            danger: true,
            label: 'Delete',
            op: { kind: 'dropStash', stash: id },
            say: 'Takes these changes off the shelf.',
        };
    }

    private pin(commit: string): Choice {
        const { outer, name } = this.repo,
            by = shortName(outer?.branch);
        return {
            picture: 'pin',
            label: `Use in ${by}`,
            op: { kind: 'pin', commit },
            say: `${by} records this commit of ${name} the next time you commit there.${this.layout.status[commit] === 'local' ? ` Only you have it so far, so push ${name} too.` : ''}`,
        };
    }

    // Names and facts

    /** Why a stash can't simply come back, for its description. */
    clashOf(id: string): string | undefined {
        const folder = here(this.repo)!,
            hit = alsoChanged(folder, this.repo.stashes.find(s => s.id === id)?.files ?? []);
        return hit.length ? clashText(hit, folder) : undefined;
    }

    private lane(name: string): Lane {
        return this.repo.lanes.find(l => l.name === name) ?? { name, ahead: 0, behind: 0 };
    }

    private remoteOf(name: string): string {
        const ref = this.repo.branches[name]?.remoteRef;
        return this.repo.remotes.find(r => ref?.startsWith(`${r}/`)) ?? this.repo.remotes[0] ?? 'origin';
    }

    private mainTip(): string | undefined {
        const main: Branch | undefined = this.repo.branches[this.repo.mainline ?? ''];
        return main?.remote ?? main?.local;
    }

    /** The branch whose last commit this is; the one drawn here before others. */
    private branchEndingAt(commit: string): string | undefined {
        const { repo, layout } = this,
            lane = layout.laneOf[commit],
            drawn = branchOf(repo, lane);
        if (lane === repo.head.branch) { return undefined; }
        if (drawn && (drawn.local ?? drawn.remote) === commit) { return lane; }
        return Object.values(repo.branches).find(b => b.local === commit && b.name !== repo.head.branch)?.name;
    }

    private freeName(name: string): string {
        return free(name, n => !!this.repo.branches[n]);
    }

    private folderFor(branch: string): string {
        const main = this.repo.worktrees.find(w => w.primary)?.name ?? this.repo.name;
        return free(`${main}-${shortName(branch).replace(/\//g, '-')}`, n => this.repo.worktrees.some(w => w.name === n));
    }

    /** One more than the latest version in the graph: `v2.4.0` after `v2.3.1`. */
    private nextVersion(): string {
        const versions = Object.keys(this.repo.tags)
            .map(t => /^(v?)(\d+)\.(\d+)\.(\d+)$/.exec(t))
            .filter(v => v !== null);
        const newer = (a: RegExpExecArray, b: RegExpExecArray) => Number(b[2]) - Number(a[2]) || Number(b[3]) - Number(a[3]);
        const [latest] = versions.sort(newer);
        return free(latest ? `${latest[1]}${latest[2]}.${Number(latest[3]) + 1}.0` : 'v0.1.0', n => !!this.repo.tags[n]);
    }
}

/** The name itself, or with the first number that makes it a new one. */
function free(name: string, taken: (name: string) => boolean): string {
    if (!taken(name)) { return name; }
    let n = 2;
    while (taken(`${name}-${n}`)) { n++; }
    return `${name}-${n}`;
}

/** `SettingsPage.tsx +2` becomes `settings-page`. */
function slug(title: string): string {
    return title
        .replace(/ \+\d+$/, '')
        .replace(/\.\w+$/, '')
        .replace(/([a-z])([A-Z])/g, '$1-$2')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
}

function capital(word: string): string {
    return word[0].toUpperCase() + word.slice(1);
}
