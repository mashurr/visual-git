import * as path from 'node:path';
import { abort, runUntilClash } from './conflicts';
import { moveFiles } from './files';
import { checkOut, readFolders, readStopped, readUncommitted, refuseIfStopped, type Head } from './folders';
import type { Git } from './git';
import { readPin, Recorder, updateRefs, type Entry } from './journal';
import { Clash, clashing, Objects, type Replayed } from './objects';
import { currentBranch, HEADS, isIn, missingFrom, type Refs } from './refs';
import { addFolder, isNamed, removeFolder } from './removal';
import { restack, stackedOn, type BranchMove } from './restack';
import { listStashes, type StashEntry } from './stashes';
import { applyStash, dropStash, fit, pushFiles, pushStash, readStash, type Loose } from './stashing';
import { changes, worktreeOf, type Branch, type Repo, type StoppedKind, type Worktree } from '../shared/model';
import type { Operation, OperationOf } from '../shared/operations';
import { mergeSubject } from '../shared/names';
import type { Plan } from '../shared/plan';
import { rewrite, type RewriteOperation } from '../shared/rewrite';

/** Talks to remotes. The editor does that, because it has everyone's logins. */
export interface Network {
    push(folder: string, remote: string, refspec: string, options: { readonly force: boolean; readonly track: boolean }): Promise<void>;
    getSubmodules(folder: string, paths: readonly string[], newest: boolean): Promise<void>;
}

/** A step, worked out against git's database but not done yet. */
interface Prepared {
    /** Files that need a person once it runs. It will stop there and wait. */
    readonly clashes?: readonly string[];
    run(record: Recorder): Promise<void>;
}

export interface Outcome {
    /** Missing when it stopped halfway. */
    readonly entry?: Entry;
    readonly paused?: Paused;
    /** Branches that start from replaced commits but couldn't come along. */
    readonly leftBehind: readonly string[];
}

/** A step that waits for someone to settle the files that clash. */
export interface Paused {
    /** The folder it waits in. */
    readonly folder: string;
    readonly plan: Plan;
    readonly record: Recorder;
    /** Does what is left to do once git is through. Returns the branches that couldn't come along. */
    complete(): Promise<readonly string[]>;
}

/** Does what the graph's gestures ask for. */
export class Performer {
    private readonly leftBehind: string[] = [];
    private stoppedIn?: string;
    /** What is left to do after a step that stopped, once it has made the commit at `tip`. */
    private afterwards?: (record: Recorder, tip: string) => Promise<void>;

    constructor(
        private readonly git: Git,
        private readonly repo: Repo,
        private readonly refs: Refs,
        private readonly network: Network,
    ) {}

    /** Which files would clash. Throws if the step can't be done at all. Leaves no trace. */
    foresee(op: Operation): Promise<readonly string[]> {
        return Objects.tryOut(this.git, async objects => (await this.prepare(objects, op)).clashes ?? []);
    }

    async perform(op: Operation, plan: Plan): Promise<Outcome> {
        const prepared = await this.prepare(await Objects.open(this.git), op);
        const record = await Recorder.start(this.git);
        try {
            await prepared.run(record);
        } catch (error) {
            // All of it or nothing: what was done before something went wrong is taken back
            await record.rollBack().catch(() => { /* the first error says more */ });
            throw error;
        }
        if (this.stoppedIn) {
            return { paused: { folder: this.stoppedIn, plan, record, complete: () => this.complete(record) }, leftBehind: [] };
        }
        return { entry: await record.finish(plan.title, plan.commands), leftBehind: this.leftBehind };
    }

    private async complete(record: Recorder): Promise<readonly string[]> {
        const tip = await record.landed();
        if (tip) { await this.afterwards?.(record, tip); }
        return this.leftBehind;
    }

    private prepare(objects: Objects, op: Operation): Promise<Prepared> {
        switch (op.kind) {
            case 'merge':
                return this.merge(objects, op.into, op.from);
            case 'rebase':
                return this.rebase(objects, op.branch, op.at ?? op.onto);
            case 'pull':
                return this.pull(objects, op);
            case 'copy':
                return this.copy(objects, op);
            case 'move':
                return this.move(objects, op);
            case 'replant':
            case 'squash':
            case 'drop':
            case 'place':
            case 'reword':
                return this.rewrite(objects, op);
            case 'revert':
                return this.revert(objects, op.commit);
            case 'reset':
                return this.reset(op.commit);
            case 'unstash':
                return this.unstash(objects, op);
            case 'swap':
                return this.swap(objects, op.stash);
            case 'unstashOn':
                return this.unstashOn(objects, op);
            case 'unstashNew':
                return this.unstashNew(objects, op);
            case 'moveChanges':
                return this.moveChanges(objects, op);
            case 'removeFolders':
                return this.removeFolders(op.folders);
            default:
                return Promise.resolve({ run: record => this.simple(record, op) });
        }
    }

    // Joining and rebuilding branches

    private async merge(objects: Objects, into: string, from: string): Promise<Prepared> {
        const ours = this.local(into),
            theirs = this.tip(from),
            folder = this.folderOf(into);
        const forward = await isIn(this.git, ours, theirs);
        if (forward && !folder) {
            return { run: record => this.moveBranches(record, [{ name: into, from: ours, to: theirs }], `merge ${from}: Fast-forward`) };
        }
        if (forward) { return { run: record => this.inFolder(record, into, ['merge', '--ff-only', this.fullName(from)]) }; }
        const message = mergeSubject(this.repo, from, into);
        const merged = await clashing(() => objects.merge(ours, theirs, `${message}\n`));
        if (folder || merged.clashes) {
            return {
                clashes: merged.clashes,
                run: record => this.inFolder(record, into, ['merge', '--no-ff', '-m', message, this.fullName(from)]),
            };
        }
        return {
            run: record =>
                this.moveBranches(record, [{ name: into, from: ours, to: merged.result }], `merge ${from}: Merge made by visual-git`),
        };
    }

    private async rebase(objects: Objects, branch: string, onto: string): Promise<Prepared> {
        const old = this.local(branch),
            base = this.refs.heads[onto] ?? this.refs.remotes[onto] ?? onto;
        const listing = await this.git.read([
            'rev-list',
            '--reverse',
            '--topo-order',
            '--no-merges',
            '--right-only',
            '--cherry-mark',
            `${base}...${old}`,
        ]);
        // Git marks commits whose change is there already with an equals sign, and the others with a plus
        const commits = listing
            .split('\n')
            .filter(Boolean)
            .map(l => ({ id: l.slice(1), there: l.startsWith('=') }));
        const replayed = await clashing(() =>
            objects.replay(
                base,
                commits.filter(c => !c.there).map(({ id }) => ({ commits: [id] })),
            ),
        );
        /** Commits whose change is there already count as the one before them. */
        const bringAlong = (record: Recorder, copyOf: (id: string) => string | undefined) => {
            const became = new Map<string, string>();
            let last = base;
            for (const { id } of commits) { became.set(id, (last = copyOf(id) ?? last)); }
            return this.bringAlong(record, objects, became, old, [branch]);
        };
        if (replayed.clashes) {
            const stash = changes(this.folderOf(branch) ?? this.folder()) ? ['--autostash'] : [];
            return {
                clashes: replayed.clashes,
                run: record => {
                    this.afterwards = async (_, tip) => {
                        const replaced = commits.filter(c => !c.there).map(c => c.id),
                            copies = await this.ownCommits(base, tip);
                        // If some were left out, nobody can tell which copy belongs to which
                        if (copies.length === replaced.length) {
                            await bringAlong(record, id => copies[replaced.indexOf(id)]);
                        } else {
                            const ids = commits.map(c => c.id);
                            this.leftBehind.push(...(await stackedOn(this.git, this.refs, ids, old, [branch])).map(b => b.name));
                        }
                    };
                    // The branches on top come along afterwards, one by one: git wouldn't say which it moved
                    return this.inFolder(record, branch, ['rebase', '--no-update-refs', ...stash, this.fullName(onto)]);
                },
            };
        }
        return {
            run: async record => {
                const { tip, became } = replayed.result;
                await this.moveBranches(record, [{ name: branch, from: old, to: tip }], `rebase: onto ${onto}`);
                await bringAlong(record, id => became.get(id));
            },
        };
    }

    /** The commits after `base`, oldest first and without merges. */
    private async ownCommits(base: string, tip: string): Promise<string[]> {
        return (await this.git.read(['rev-list', '--reverse', '--topo-order', '--no-merges', `${base}..${tip}`]))
            .split('\n')
            .filter(Boolean);
    }

    private pull(objects: Objects, { branch, rebase }: OperationOf<'pull'>): Promise<Prepared> {
        const { remoteRef } = this.branch(branch);
        if (!remoteRef) { throw new Error(`${branch} isn’t on a remote`); }
        return rebase ? this.rebase(objects, branch, remoteRef) : this.merge(objects, branch, remoteRef);
    }

    private async copy(objects: Objects, { commits, to }: OperationOf<'copy'>): Promise<Prepared> {
        const old = this.local(to),
            missing = await missingFrom(this.git, old, commits);
        const replayed = await clashing(() =>
            objects.replay(
                old,
                missing.map(id => ({ commits: [id] })),
            ),
        );
        if (replayed.clashes) {
            return { clashes: replayed.clashes, run: record => this.inFolder(record, to, ['cherry-pick', ...missing], missing.length) };
        }
        if (replayed.result.tip === old) { throw new Error(`${to} already has these changes`); }
        return { run: record => this.moveBranches(record, [{ name: to, from: old, to: replayed.result.tip }], 'cherry-pick') };
    }

    private async move(objects: Objects, { commits, from, to }: OperationOf<'move'>): Promise<Prepared> {
        const old = this.local(from),
            target = this.local(to);
        const missing = await missingFrom(this.git, target, commits);
        const landed = await advise(
            objects.replay(
                target,
                missing.map(id => ({ commits: [id] })),
            ),
            'Copy them first, settle the clash, then drop the originals',
        );
        const rest = await this.rebuild(objects, { kind: 'drop', commits, branch: from });
        return {
            run: async record => {
                await this.moveBranches(
                    record,
                    [
                        { name: to, from: target, to: landed.tip },
                        { name: from, from: old, to: rest.tip },
                    ],
                    `move ${commits.length} commits`,
                );
                await this.bringAlong(record, objects, rest.became, old, [from, to]);
            },
        };
    }

    private async rewrite(objects: Objects, op: RewriteOperation): Promise<Prepared> {
        const old = this.local(op.branch),
            advice = op.kind === 'replant' ? 'Drop on the lane to handle it as a whole' : 'Try it in smaller steps';
        const rebuilt = await advise(this.rebuild(objects, op), advice);
        return {
            run: async record => {
                await this.moveBranches(record, [{ name: op.branch, from: old, to: rebuilt.tip }], op.kind);
                await this.bringAlong(record, objects, rebuilt.became, old, [op.branch]);
            },
        };
    }

    /** Rebuilds a branch in git's database, from the first commit that changes. */
    private async rebuild(objects: Objects, op: RewriteOperation): Promise<Replayed> {
        const own = (
            await this.git.read(['rev-list', '--first-parent', '--reverse', '--parents', '--max-count=5000', this.local(op.branch)])
        )
            .trim()
            .split('\n')
            .map(l => l.split(' '));
        const ids = own.map(([id]) => id),
            steps = rewrite(ids, op);
        if (typeof steps === 'string') { throw new Error(steps); }
        const merges = new Set(own.filter(ids => ids.length > 2).map(([id]) => id));
        if (steps.steps.some(s => s.commits.some(id => merges.has(id)))) {
            throw new Error('There is a merge in the way, so this can’t be changed here');
        }
        const replayed = await objects.replay(steps.base, steps.steps);
        // In the branch's own order, and with dropped commits counted as the one before them
        const became = new Map(
            ids.flatMap(id => {
                const now = replayed.became.get(id) ?? (op.kind === 'drop' && op.commits.includes(id) ? steps.base : undefined);
                return now ? [[id, now] as const] : [];
            }),
        );
        return { tip: replayed.tip, became };
    }

    private async revert(objects: Objects, commit: string): Promise<Prepared> {
        const { branch, id } = this.repo.head;
        const undone = await clashing(async () => objects.apply(await objects.tree(id), commit, { backwards: true }));
        if (undone.result === (await objects.tree(id))) { throw new Error('These changes are gone already'); }
        return { clashes: undone.clashes, run: record => this.inFolder(record, branch!, ['revert', '--no-edit', commit]) };
    }

    private async reset(commit: string): Promise<Prepared> {
        const { branch, id } = this.repo.head;
        return { run: record => this.moveBranches(record, [{ name: branch!, from: id, to: commit }], `reset: moving to ${commit}`) };
    }

    /** Moves the branches that start from replaced commits onto the new ones. */
    private async bringAlong(
        record: Recorder,
        objects: Objects,
        replaced: ReadonlyMap<string, string>,
        old: string,
        changed: readonly string[],
    ): Promise<void> {
        const { moves, stuck } = await restack({ git: this.git, objects, repo: this.repo, refs: this.refs }, replaced, old, changed);
        this.leftBehind.push(...stuck);
        for (const move of moves) {
            // Changed files in another folder may be in the way. Then that branch stays, and the others still go
            await this.moveBranches(record, [move], 'rebase: along with the branch it started from').catch(() => {
                this.leftBehind.push(move.name);
            });
        }
    }

    // Uncommitted changes

    private async unstash(objects: Objects, { stash, keep, folder }: OperationOf<'unstash'>): Promise<Prepared> {
        const target = this.folder(folder),
            git = this.git.at(target.path);
        const files = await this.fits(objects, stash, target.head, target);
        return {
            run: async record => {
                await record.uncommitted(git, { files, pins: [] }, 'after');
                await applyStash(git, stash);
                if (!keep) { await this.drop(record, stash); }
            },
        };
    }

    private async swap(objects: Objects, stash: string): Promise<Prepared> {
        const incoming = await this.fits(objects, stash, this.folder().head);
        return {
            run: async record => {
                const { files, pins } = await readUncommitted(this.git);
                await record.uncommitted(this.git, { files: [...new Set([...files, ...incoming])], pins }, 'after');
                await record.setAside(this.git, await pushStash(this.git));
                await applyStash(this.git, stash);
                await this.drop(record, stash);
            },
        };
    }

    private async unstashOn(objects: Objects, { stash, branch }: OperationOf<'unstashOn'>): Promise<Prepared> {
        const known = this.branch(branch),
            files = await this.fits(objects, stash, known.local ?? known.remote!);
        return {
            run: async record => {
                await record.uncommitted(this.git, { files, pins: [] }, 'after');
                await this.switchTo(record, known);
                await applyStash(this.git, stash);
                await this.drop(record, stash);
            },
        };
    }

    private async unstashNew(objects: Objects, { stash, name }: OperationOf<'unstashNew'>): Promise<Prepared> {
        const { base } = this.repo.stashes.find(s => s.id === stash) ?? {};
        if (!base) { throw new Error('That stash isn’t there any more'); }
        const files = await this.fits(objects, stash, base);
        return {
            run: async record => {
                await record.uncommitted(this.git, { files, pins: [] }, 'after');
                await this.newBranch(record, name, base);
                await applyStash(this.git, stash, { staged: true });
                await this.drop(record, stash);
            },
        };
    }

    private async moveChanges(objects: Objects, { from, to }: OperationOf<'moveChanges'>): Promise<Prepared> {
        const source = this.folder(from),
            target = this.folder(to),
            at = this.git.at(source.path),
            there = this.git.at(target.path);
        const fits = async (loose: Loose) => {
            const { why, files } = await fit(this.git, objects, loose, target.head, target);
            if (why) { throw new Error(why); }
            return files;
        };
        const known = source.changed.filter(c => c.kind !== '?' && !c.submodule).flatMap(c => (c.was ? [c.path, c.was] : [c.path]));
        await fits({
            base: await objects.tree(source.head),
            work: await objects.uncommitted(at, known),
            added: source.changed.filter(c => c.kind === '?').map(c => c.path),
        });
        return {
            run: async record => {
                // Again with what is really on its way, which may have changed since
                const stash = await this.setAside(record, at),
                    files = await fits(await readStash(this.git, objects, stash.id));
                await record.uncommitted(there, { files, pins: [] }, 'after');
                await applyStash(there, stash.id);
                await dropStash(this.git, stash.id);
                record.unstashed(stash);
            },
        };
    }

    /** Takes a stash off the list. */
    private async drop(record: Recorder, id: string): Promise<void> {
        const stash = (await listStashes(this.git)).find((s: StashEntry) => s.id === id);
        if (!stash) { throw new Error('That stash isn’t there any more'); }
        await dropStash(this.git, id);
        record.unstashed(stash);
    }

    /** Refuses when a stash doesn't fit on a commit. Returns the files that it changes there. */
    private async fits(objects: Objects, stash: string, commit: string, folder?: Worktree): Promise<readonly string[]> {
        const { why, files } = await fit(this.git, objects, await readStash(this.git, objects, stash), commit, folder);
        if (why) { throw new Error(`${why}. Make a new branch from the stash: there it always fits`); }
        return files;
    }

    /** Sets all changes of a folder aside, or some files. */
    private async setAside(record: Recorder, git: Git, name?: string, files?: readonly string[]): Promise<StashEntry> {
        await record.uncommitted(git, files ? { files, pins: [] } : await readUncommitted(git), 'before');
        const stash = files ? await pushFiles(git, files, name) : await pushStash(git, name);
        await record.setAside(git, stash);
        return stash;
    }

    // Folders

    private async addFolder(record: Recorder, { name, branch, at }: OperationOf<'addFolder'>): Promise<void> {
        const folder = path.join(path.dirname(this.git.root), name),
            known = this.refs.branches.get(branch);
        const head = at ?? known?.local ?? known?.remote;
        if (!head) { throw new Error(`${branch} isn’t there any more`); }
        if (!at && known?.local) {
            await this.refuseIfOpen(branch);
            await addFolder(this.git, folder, { branch, head });
        } else {
            const source = at
                ? ['--no-track', '-b', branch, folder, at]
                : ['--track', '-b', branch, folder, this.fullName(known!.remoteRef!)];
            await checkOut(this.git, ['worktree', 'add', ...source], folder, { branch, head });
            record.moved({ ref: HEADS + branch, to: head });
        }
        record.checkedOut(folder, undefined, { branch, head });
    }

    private async removeFolders(folders: readonly string[]): Promise<Prepared> {
        return {
            run: async record => {
                // One may be inside another, so the innermost goes first
                for (const folder of folders.map(f => this.folder(f)).sort((a, b) => b.path.length - a.path.length)) {
                    const git = this.git.at(folder.path);
                    if (changes(folder)) {
                        await this.setAside(record, git);
                        await record.settle(git);
                    }
                    await removeFolder(this.git, folder.path);
                    record.checkedOut(folder.path, headOf(folder), undefined);
                }
            },
        };
    }

    // Branches, tags and what is checked out

    private async newBranch(record: Recorder, name: string, at: string): Promise<void> {
        const here = this.folder();
        await checkOut(this.git, ['switch', '-c', name, '--no-track', at], here.path, { branch: name, head: at });
        record.moved({ ref: HEADS + name, to: at });
        record.checkedOut(here.path, headOf(here), { branch: name, head: at });
    }

    private async split(record: Recorder, { branch, from, name }: OperationOf<'split'>): Promise<void> {
        const old = this.local(branch),
            base = (await this.git.read(['rev-parse', `${from}^`])).trim();
        const moves = [
            { name, to: old },
            { name: branch, from: old, to: base },
        ];
        if (branch !== this.repo.head.branch) {
            await this.moveBranches(record, moves, 'split');
            return;
        }
        await this.newBranch(record, name, old);
        const back = { ref: HEADS + branch, from: old, to: base };
        await updateRefs(this.git, [back], 'visual-git: split');
        record.moved(back);
    }

    private async switchTo(record: Recorder, branch: Branch, folder = this.folder()): Promise<void> {
        const { name, local, remote, remoteRef } = branch,
            next = { branch: name, head: local ?? remote! };
        if (local) { await this.refuseIfOpen(name); }
        // Git would also refuse for the sake of folders that are long gone
        const target = local ? ['--ignore-other-worktrees', name] : ['-c', name, '--track', this.fullName(remoteRef!)];
        await checkOut(this.git.at(folder.path), ['switch', ...target], folder.path, next);
        if (!local) { record.moved({ ref: HEADS + name, to: next.head }); }
        record.checkedOut(folder.path, headOf(folder), next);
    }

    private async look(record: Recorder, commit: string): Promise<void> {
        const here = this.folder();
        await checkOut(this.git, ['switch', '--detach', commit], here.path, { head: commit });
        record.checkedOut(here.path, headOf(here), { head: commit });
    }

    private async deleteBranches(record: Recorder, names: readonly string[]): Promise<void> {
        const moves = names.map(name => ({ ref: HEADS + name, from: this.local(name) }));
        await this.refuseIfOpen(...names);
        await updateRefs(this.git, moves, 'visual-git: delete');
        record.moved(...moves);
        // As `git branch -d` would, which stops halfway if one of them can't go
        for (const name of names) {
            await this.git.write(['config', '--local', '--remove-section', `branch.${name}`], { ok: [0, 128], quiet: true });
        }
    }

    /** Refuses if one of these branches is checked out somewhere. */
    private async refuseIfOpen(...names: readonly string[]): Promise<void> {
        const open = (await readFolders(this.git)).find(f => f.branch && names.includes(f.branch));
        if (open) { throw new Error(`${open.branch} is checked out in ${path.basename(open.path)}`); }
    }

    private async changeTag(record: Recorder, name: string, args: readonly string[]): Promise<void> {
        const ref = `refs/tags/${name}`,
            read = async () => (await this.git.value(['rev-parse', '--verify', '--quiet', ref])) || undefined;
        const from = await read();
        await this.git.write(['tag', ...args]);
        record.moved({ ref, from, to: await read() });
    }

    // Remotes and submodules

    private async push(record: Recorder, { branch, upTo }: OperationOf<'push'>): Promise<void> {
        const { remoteRef, local, remote } = this.branch(branch),
            target = upTo ?? local!,
            whole = target === local;
        const remoteName = this.repo.remotes.find(r => remoteRef?.startsWith(`${r}/`)) ?? this.repo.remotes[0];
        const name = remoteRef?.slice(remoteName.length + 1) ?? branch,
            force = !!remote && !(await isIn(this.git, remote, target));
        await this.network.push(this.git.root, remoteName, `${whole ? HEADS + branch : target}:${HEADS}${name}`, {
            force,
            track: !remote && whole,
        });
        record.cannotUndo(`it is on ${remoteName} now`);
    }

    private async pushSubmodule(record: Recorder, submodule: string): Promise<void> {
        const inside = this.git.at(path.join(this.git.root, submodule));
        const [branch] = (await inside.read(['for-each-ref', '--contains=HEAD', '--format=%(refname)', HEADS])).split('\n');
        if (!branch) { throw new Error(`That commit is on no branch in ${submodule}. Open it and make one first`); }
        const [remote] = (await inside.read(['remote'])).split('\n');
        if (!remote) { throw new Error(`${submodule} has no remote`); }
        await this.network.push(inside.root, remote, `${branch}:${branch}`, { force: false, track: false });
        record.cannotUndo(`it is on ${remote} now`);
    }

    /** Checks out another commit in a submodule, unless that would leave work behind that is hard to find again. */
    private async moveSubmodule(record: Recorder, submodule: string, move: () => Promise<unknown>): Promise<void> {
        const inside = this.git.at(path.join(this.git.root, submodule));
        if (!(await isNamed(inside))) {
            throw new Error(
                `What is checked out in ${submodule} is on no branch, so it would be hard to find again. Open it and make a branch first`,
            );
        }
        await move();
        record.cannotUndo('git keeps no record of it');
    }

    private async usePin(record: Recorder, commit: string): Promise<void> {
        const outer = this.repo.outer!,
            before = await readPin(this.git, outer);
        if (this.repo.head.id !== commit) { await this.look(record, commit); }
        await this.git.at(outer.root).write(['add', '--', outer.path], { literal: true });
        record.pinned({ root: outer.root, path: outer.path, before, after: commit });
    }

    /** Steps that need no working out beforehand. */
    private async simple(record: Recorder, op: Operation): Promise<void> {
        const { git, network } = this;
        switch (op.kind) {
            case 'branch':
                return this.newBranch(record, op.name, op.at);
            case 'split':
                return this.split(record, op);
            case 'switch':
                if (op.leave) { await this.setAside(record, git); }
                return this.switchTo(record, this.branch(op.branch));
            case 'look':
                return this.look(record, op.commit);
            case 'delete':
                return this.deleteBranches(record, op.branches);
            case 'tag':
                return this.changeTag(record, op.name, ['--no-sign', '--', op.name, op.commit]);
            case 'moveTag':
                return this.changeTag(record, op.name, ['--no-sign', '-f', '--', op.name, op.commit]);
            case 'deleteTag':
                return this.changeTag(record, op.name, ['-d', '--', op.name]);
            case 'push':
                return this.push(record, op);
            case 'pushTag': {
                const [remote] = this.repo.remotes;
                await network.push(git.root, remote, `refs/tags/${op.name}`, { force: false, track: false });
                return record.cannotUndo(`it is on ${remote} now`);
            }
            case 'addFolder':
                return this.addFolder(record, op);
            case 'switchFolder':
                return this.switchTo(record, this.branch(op.branch), this.folder(op.folder));
            case 'stash': {
                const { path: folder, changed } = this.folder(op.folder);
                // A renamed file has an old name too
                const files = op.files?.flatMap(name => [name, changed.find(c => c.path === name)?.was ?? []].flat());
                await this.setAside(record, git.at(folder), op.name, files);
                return;
            }
            case 'dropStash':
                return this.drop(record, op.stash);
            case 'getSubmodules':
                await network.getSubmodules(git.root, op.paths, false);
                return record.cannotUndo('git keeps no record of it');
            case 'updateSubmodule':
                return this.moveSubmodule(record, op.path, () => network.getSubmodules(git.root, [op.path], true));
            case 'resetSubmodule':
                return this.moveSubmodule(record, op.path, () => git.write(['submodule', 'update', '--', op.path]));
            case 'removeSubmodule':
                await git.write(['submodule', 'deinit', '--', op.path]);
                return record.cannotUndo('download it again instead');
            case 'pushSubmodule':
                return this.pushSubmodule(record, op.path);
            case 'pin':
                return this.usePin(record, op.commit);
            default:
                throw new Error(`Unknown step: ${op.kind}`);
        }
    }

    // What the steps share

    private branch(name: string): Branch {
        const branch = this.refs.branches.get(name);
        if (!branch) { throw new Error(`${name} isn’t there any more`); }
        return branch;
    }

    private local(name: string): string {
        const { local } = this.branch(name);
        if (!local) { throw new Error(`Check out ${name} first`); }
        return local;
    }

    private tip(ref: string): string {
        const id = this.refs.heads[ref] ?? this.refs.remotes[ref];
        if (!id) { throw new Error(`${ref} isn’t there any more`); }
        return id;
    }

    /** A branch's full name, so that git can't take it for a tag. Commits stay as they are. */
    private fullName(ref: string): string {
        return this.refs.heads[ref] ? HEADS + ref : this.refs.remotes[ref] ? `refs/remotes/${ref}` : ref;
    }

    private folderOf(branch: string): Worktree | undefined {
        return worktreeOf(this.repo, branch);
    }

    private folder(folder?: string): Worktree {
        const found = this.repo.worktrees.find(w => (folder ? w.path === folder : w.current));
        if (!found) { throw new Error('That folder isn’t there any more'); }
        return found;
    }

    /**
     * Runs a command where a branch is open; if that is nowhere, it is checked out here first. Notices when git stops
     * halfway. `picks` is how many commits the command adds one by one.
     */
    private async inFolder(record: Recorder, branch: string, command: readonly string[], picks = 1): Promise<void> {
        const open = this.folderOf(branch),
            folder = open ?? this.folder(),
            git = this.git.at(folder.path);
        await refuseIfStopped(git);
        if (!open) {
            await this.switchTo(record, this.branch(branch));
        } else if ((await currentBranch(git)) !== branch) {
            throw new Error(`Something else is checked out in ${folder.name} by now`);
        }
        await record.runs({ kind: command[0] as StoppedKind, folder: folder.path, branch, from: this.local(branch), picks });
        const hasStopped = await runUntilClash(git, command).catch(async error => {
            // Nothing clashes, so there is nothing to wait for: a hook said no
            const stopped = await readStopped(git);
            if (stopped) { await abort(git, stopped.kind); }
            throw error;
        });
        if (hasStopped) { this.stoppedIn = git.root; }
    }

    /** Moves branches to commits that exist already, and the files of the folders they are open in. */
    private async moveBranches(record: Recorder, moves: readonly BranchMove[], reason: string): Promise<void> {
        const refs = moves.map(({ name, from, to }) => ({ ref: HEADS + name, from, to })),
            open = await readFolders(this.git);
        const folders = moves.flatMap(({ name, from, to }) =>
            from && from !== to ? open.filter(f => f.branch === name).map(folder => ({ folder, from, to })) : [],
        );
        await Promise.all(folders.map(({ folder }) => refuseIfStopped(this.git.at(folder.path))));
        await moveFiles(
            folders.map(({ folder, from, to }) => ({ git: this.git.at(folder.path), from, to })),
            () => updateRefs(this.git, refs, `visual-git: ${reason}`),
        );
        record.moved(...refs);
        folders.forEach(({ folder: { path: name, branch }, from, to }) =>
            record.checkedOut(name, { branch, head: from }, { branch, head: to }),
        );
    }
}

function headOf({ branch, head }: Head): Head {
    return { branch, head };
}

/** Adds what to do instead to the news that something would clash. */
async function advise<T>(work: Promise<T>, advice: string): Promise<T> {
    return work.catch(error => {
        throw error instanceof Clash ? new Error(`${error.message}. ${advice}`) : error;
    });
}
