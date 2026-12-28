import {
    alsoChanged,
    branchOf,
    changes,
    contains,
    count,
    history,
    line,
    onlyIn,
    shortId,
    shortName,
    tipOf,
    weigh,
    worktreeOf,
    type Branch,
    type Lane,
    type Repo,
    type Worktree,
} from './model';
import { git, interactive, on, pathTo, rebased, sh, switchTo, visiting } from './commands';
import { clashText, mergeSubject, stashTitle } from './names';
import type { Operation, OperationOf } from './operations';
import { rewrite, type RewriteOperation } from './rewrite';
import { range, Refusal, replayed, Sketch, type Fresh } from './sketch';

/** What a step would do. */
export interface Plan {
    /** Said once it is done: `Merged dark-mode into main`. */
    readonly title: string;
    /** The git commands that do the same. */
    readonly commands: readonly string[];
    readonly after: Repo;
    /** Commits that would come into being. */
    readonly fresh: readonly Fresh[];
    /** How many commits it replaces that are already on a remote. */
    readonly replaced: number;
    /** Branches that move along because they start from replaced commits. */
    readonly along: readonly string[];
    /** Anything else worth knowing before doing it. */
    readonly note?: string;
}

/** What a planner fills in; the rest follows from its sketch. */
interface Outline {
    readonly title: string;
    readonly commands: readonly string[];
    readonly along?: readonly string[];
    readonly note?: string;
}

/** Works out what a step would do. A string says why it can't be done. */
export function plan(repo: Repo, op: Operation): Plan | string {
    const sketch = new Sketch(repo);
    try {
        const { along = [], ...outline } = draw(sketch, repo, op);
        const after = sketch.done();
        const note = [outline.note, folderNote(repo, op)].filter(Boolean).join(' ') || undefined;
        return { ...outline, note, along, after, fresh: sketch.fresh, replaced: countReplaced(repo, after) };
    } catch (error) {
        if (error instanceof Refusal) { return error.message; }
        throw error;
    }
}

/** How many commits that a branch shares with its remote would no longer be on it. */
function countReplaced(repo: Repo, after: Repo): number {
    const lost = Object.values(repo.branches).flatMap(({ name, local, remote }) => {
        const now = after.branches[name]?.local;
        if (!local || !remote || !now || now === local) { return []; }
        const kept = history(after, now),
            had = history(repo, local);
        return line(repo.commits, remote).filter(id => had.has(id) && !kept.has(id));
    });
    return weigh(repo.commits, [...new Set(lost)]);
}

type Planners = { readonly [K in Operation['kind']]: (sketch: Sketch, repo: Repo, op: OperationOf<K>) => Outline };

function draw(sketch: Sketch, repo: Repo, op: Operation): Outline {
    return (PLANNERS[op.kind] as (sketch: Sketch, repo: Repo, op: Operation) => Outline)(sketch, repo, op);
}

const PLANNERS: Planners = {
    merge(sketch, repo, { from, into }) {
        const theirs = tip(repo, from),
            ours = localTip(repo, into);
        free(repo, into);
        if (contains(repo, ours, theirs)) { throw new Refusal(`${shortName(into)} already has everything from ${shortName(from)}`); }
        if (contains(repo, theirs, ours)) {
            sketch.move(into, theirs);
            return {
                title: `Moved ${into} up to ${from}`,
                commands: on(repo, into, [sh`merge --ff-only ${from}`], [sh`git fetch . ${from}:${into}`]),
            };
        }
        sketch.commit(into, [ours, theirs], mergeSubject(repo, from, into));
        return { title: `Merged ${from} into ${into}`, commands: visiting(repo, into, [sh`merge --no-ff ${from}`]) };
    },

    rebase(sketch, repo, { branch, onto, at }) {
        const old = localTip(repo, branch),
            base = at ?? tip(repo, onto),
            name = at ? shortId(at) : onto;
        free(repo, branch);
        if (contains(repo, old, base)) { throw new Refusal(`${shortName(branch)} already sits on top of this`); }
        if (contains(repo, base, old)) {
            sketch.move(branch, base);
            return {
                title: `Moved ${branch} up to ${name}`,
                commands: on(repo, branch, [sh`merge --ff-only ${name}`], [sh`git branch -f ${branch} ${name}`]),
            };
        }
        const along = rebuild(sketch, branch, old, base, replayed(repo, old, base));
        const merges = onlyIn(repo, old, base).some(id => repo.commits[id].parents.length > 1);
        const stash = changes(worktreeOf(repo, branch)) > 0 && '--autostash';
        const note = merges ? 'What was merged into it comes along as single commits.' : undefined;
        return {
            title: `Rebased ${branch} onto ${name}`,
            along,
            note,
            commands: on(repo, branch, [sh`rebase ${stash} ${name}`], [sh`git rebase ${name} ${branch}`, 'git switch -']),
        };
    },

    pull(sketch, repo, { branch, rebase }) {
        const { behind, ahead } = laneOf(repo, branch),
            { local, remote, remoteRef = '' } = knownBranch(repo, branch);
        free(repo, branch);
        if (!behind || !remote) { throw new Refusal(`${shortName(branch)} has nothing to pull`); }
        const [remoteName, name] = splitRef(repo, remoteRef);
        if (!local || !ahead) {
            sketch.move(branch, remote);
            return {
                title: `Pulled ${count(behind, 'commit')} into ${branch}`,
                commands: on(repo, branch, ['pull --ff-only'], [sh`git fetch ${remoteName} ${name}:${branch}`]),
            };
        }
        if (rebase) {
            const along = rebuild(sketch, branch, local, remote, replayed(repo, local, remote));
            return { title: `Pulled ${branch}, yours on top`, along, commands: visiting(repo, branch, ['pull --rebase']) };
        }
        sketch.commit(branch, [local, remote], mergeSubject(repo, remoteRef, branch));
        return { title: `Pulled ${remoteName} into ${branch}`, commands: visiting(repo, branch, ['pull --no-rebase']) };
    },

    copy(sketch, repo, { commits, to }) {
        const old = localTip(repo, to);
        free(repo, to);
        plain(repo, commits, 'A merge can’t be copied');
        sketch.replay(
            to,
            old,
            missing(repo, commits, to).map(id => ({ commits: [id] })),
        );
        return { title: `Copied ${what(repo, commits)} to ${to}`, commands: visiting(repo, to, [sh`cherry-pick ${range(commits)}`]) };
    },

    move(sketch, repo, { commits, from, to }) {
        const old = localTip(repo, from),
            target = localTip(repo, to);
        free(repo, from, to);
        plain(repo, commits, 'A merge can’t be moved');
        const { base, steps } = rewritten(repo, { kind: 'drop', commits, branch: from });
        sketch.replay(
            to,
            target,
            missing(repo, commits, to).map(id => ({ commits: [id] })),
        );
        const became = sketch.replay(from, base, steps);
        commits.forEach(id => became.set(id, base));
        const along = sketch.bringAlong(became, old, [from, to]);
        const last = commits[commits.length - 1];
        return {
            title: `Moved ${what(repo, commits)} to ${to}`,
            along,
            commands: [
                ...visiting(repo, to, [sh`cherry-pick ${range(commits)}`]),
                ...rebased(repo, from, [`${shortId(commits[0])}^`, shortId(last)]),
            ],
        };
    },

    replant(sketch, repo, op) {
        if (contains(repo, op.onto, op.commits[0])) { throw new Refusal('That commit is already above these'); }
        const along = change(sketch, repo, op);
        const first = op.commits[0];
        return {
            title: `Moved ${what(repo, op.commits)} onto ${shortId(op.onto)}`,
            along,
            commands: rebased(repo, op.branch, [shortId(op.onto), `${shortId(first)}^`]),
        };
    },

    squash(sketch, repo, op) {
        const along = change(sketch, repo, op),
            all = new Set([op.into, ...op.commits]);
        return {
            title: `Squashed ${count(weigh(repo.commits, [...all]), 'commit')} into one`,
            along,
            commands: interactive(repo, op.branch, [...all], ids => ids.map(id => `${id === op.into ? 'pick' : 'fixup'} ${shortId(id)}`)),
        };
    },

    drop(sketch, repo, op) {
        const end = localTip(repo, op.branch) === op.commits[op.commits.length - 1],
            back = `${shortId(op.commits[0])}^`;
        const along = change(sketch, repo, op);
        return {
            title: `Dropped ${what(repo, op.commits)}`,
            along,
            commands: end
                ? on(repo, op.branch, [sh`reset --keep ${back}`], [sh`git branch -f ${op.branch} ${back}`])
                : interactive(repo, op.branch, op.commits, ids => ids.map(id => `drop ${shortId(id)}`)),
        };
    },

    place(sketch, repo, op) {
        const own = line(repo.commits, localTip(repo, op.branch)),
            earlier = own.indexOf(op.after) < own.indexOf(op.commits[0]);
        const along = change(sketch, repo, op);
        return {
            title: `Moved ${what(repo, op.commits)} ${earlier ? 'earlier' : 'later'}`,
            along,
            commands: interactive(repo, op.branch, [op.after, ...op.commits], () => ['reordered']),
        };
    },

    reword(sketch, repo, op) {
        const last = localTip(repo, op.branch) === op.commit,
            along = change(sketch, repo, op);
        return {
            title: 'Changed the message',
            along,
            commands: last
                ? visiting(repo, op.branch, [sh`commit --amend --only -m ${op.message}`])
                : interactive(repo, op.branch, [op.commit], ids => ids.map(id => `reword ${shortId(id)}`)),
        };
    },

    revert(sketch, repo, { commit }) {
        const { subject } = repo.commits[commit];
        const branch = repo.head.branch ?? '';
        free(repo, branch);
        plain(repo, [commit], 'A merge can’t be reverted here');
        if (!branch) { throw new Refusal('Make a branch here first'); }
        const undone = /^Revert "(.*)"$/.exec(subject)?.[1];
        sketch.commit(branch, [repo.head.id], undone ? `Reapply "${undone}"` : `Revert "${subject}"`);
        return { title: `Reverted “${subject}”`, commands: [sh`git revert --no-edit ${shortId(commit)}`] };
    },

    reset(sketch, repo, { commit }) {
        const { branch } = repo.head;
        free(repo, branch);
        if (!branch) { throw new Refusal('You aren’t on a branch'); }
        if (commit === repo.head.id) { throw new Refusal(`${shortName(branch)} is already here`); }
        sketch.move(branch, commit);
        return { title: `${branch} is back at ${shortId(commit)}`, commands: [sh`git reset --keep ${shortId(commit)}`] };
    },

    branch(sketch, repo, { name, at }) {
        unused(repo, name);
        free(repo, repo.head.branch);
        sketch.move(name, at);
        sketch.checkOut({ branch: name });
        return { title: `Created ${name}`, commands: [sh`git switch -c ${name} ${shortId(at)}`] };
    },

    split(sketch, repo, { branch, from, name }) {
        unused(repo, name);
        free(repo, branch);
        const old = localTip(repo, branch),
            own = line(repo.commits, old),
            moved = own.slice(own.indexOf(from));
        const base = repo.commits[from].parents[0];
        if (!base) { throw new Refusal('Nothing would be left on the branch'); }
        sketch.move(name, old);
        const isHere = branch === repo.head.branch;
        if (isHere) { sketch.checkOut({ branch: name }); }
        sketch.move(branch, base);
        const back = `${shortId(from)}^`;
        return {
            title: `Moved ${count(weigh(repo.commits, moved), 'commit')} to ${name}`,
            commands: isHere
                ? [sh`git switch -c ${name}`, sh`git branch -f ${branch} ${back}`]
                : [
                      sh`git branch ${name} ${branch}`,
                      ...on(repo, branch, [sh`reset --keep ${back}`], [sh`git branch -f ${branch} ${back}`]),
                  ],
        };
    },

    switch(sketch, repo, { branch, leave }) {
        const known = knownBranch(repo, branch),
            open = worktreeOf(repo, branch);
        free(repo, repo.head.branch);
        if (open) {
            throw new Refusal(
                open.current ? `You’re already on ${shortName(branch)}` : `${shortName(branch)} is already open in ${open.name}`,
            );
        }
        const commands = [switchTo(known)];
        const folder = sketch.folder(),
            left = leave ? sketch.takeChanges(folder) : [];
        if (leave) {
            if (!left.length) { throw new Refusal('No changes to leave behind'); }
            sketch.addStash(folder, left);
            commands.unshift('git stash push -u');
        }
        if (!known.local) { sketch.move(branch, known.remote!); }
        sketch.checkOut({ branch });
        return { title: left.length ? `On ${branch}. ${count(left.length, 'file')} left behind` : `On ${branch}`, commands };
    },

    look(sketch, repo, { commit }) {
        free(repo, repo.head.branch);
        const name = Object.keys(repo.tags).find(t => repo.tags[t] === commit) ?? shortId(commit);
        if (!repo.head.branch && repo.head.id === commit) { throw new Refusal('You’re already looking at this commit'); }
        sketch.checkOut({ commit });
        return { title: `Looking at ${name}`, commands: [sh`git switch --detach ${name}`] };
    },

    push(sketch, repo, { branch, upTo }) {
        const { remote, remoteRef } = knownBranch(repo, branch),
            { behind, rewritten: changed } = laneOf(repo, branch);
        const target = upTo ?? localTip(repo, branch),
            name = shortName(branch);
        const [remoteName, there] = remoteRef ? splitRef(repo, remoteRef) : [repo.remotes[0], branch];
        if (!remoteName) { throw new Refusal('This repository has no remote yet'); }
        if (remote === target) { throw new Refusal(`${name} is already on ${remoteName}`); }
        const force = !!remote && !contains(repo, target, remote);
        if (force && !changed) {
            throw new Refusal(`${remoteName} has ${behind ? count(behind, 'commit') : 'commits'} you don’t have. Pull first`);
        }
        const sent = remote ? weigh(repo.commits, onlyIn(repo, target, remote)) : 0;
        sketch.setRemote(branch, `${remoteName}/${there}`, target);
        const source = upTo && upTo !== localTip(repo, branch) ? `${shortId(upTo)}:` : there === branch ? '' : `${branch}:`;
        return {
            title: force ? `Force-pushed ${branch}` : remote ? `Pushed ${count(sent, 'commit')}` : `Published ${branch}`,
            commands: [sh`git push ${force ? '--force-with-lease' : !remote && '-u'} ${remoteName} ${source}${there}`],
        };
    },

    delete(sketch, repo, { branches }) {
        for (const name of branches) {
            const open = worktreeOf(repo, name);
            if (open) {
                throw new Refusal(
                    open.current
                        ? `You’re on ${shortName(name)}. Switch to another branch first`
                        : `${shortName(name)} is open in ${open.name}. Remove that folder first`,
                );
            }
            if (repo.branches[name]) { sketch.deleteBranch(name); }
        }
        const merged = branches.every(name => repo.branches[name]?.merged);
        return {
            title: branches.length > 1 ? `Deleted ${count(branches.length, 'branch', 'branches')}` : `Deleted ${branches[0]}`,
            commands: [sh`git branch ${merged ? '-d' : '-D'} ${branches}`],
        };
    },

    tag(sketch, repo, { name, commit }) {
        if (repo.tags[name]) { throw new Refusal(`${name} already exists`); }
        sketch.setTag(name, commit);
        return { title: `Tagged ${shortId(commit)} as ${name}`, commands: [sh`git tag ${name} ${shortId(commit)}`] };
    },

    moveTag(sketch, repo, { name, commit }) {
        if (repo.tags[name] === commit) { throw new Refusal(`${name} is already here`); }
        sketch.setTag(name, commit);
        return { title: `Moved ${name}`, commands: [sh`git tag -f ${name} ${shortId(commit)}`] };
    },

    deleteTag(sketch, _repo, { name }) {
        sketch.setTag(name, undefined);
        return { title: `Deleted tag ${name}`, commands: [sh`git tag -d ${name}`] };
    },

    pushTag(_sketch, repo, { name }) {
        if (!repo.remotes.length) { throw new Refusal('This repository has no remote yet'); }
        return { title: `Pushed tag ${name}`, commands: [sh`git push ${repo.remotes[0]} refs/tags/${name}`] };
    },

    addFolder(sketch, repo, { name, branch, at }) {
        if (at) { unused(repo, branch); }
        const open = worktreeOf(repo, branch);
        if (open) {
            throw new Refusal(
                open.current ? `${shortName(branch)} is open in this folder` : `${shortName(branch)} is already open in ${open.name}`,
            );
        }
        const path = `${repo.root}/../${name}`;
        if (repo.worktrees.some(w => w.name === name)) { throw new Refusal(`There is already a folder called ${name}`); }
        const known = repo.branches[branch];
        if (!known?.local) { sketch.move(branch, at ?? knownBranch(repo, branch).remote!); }
        sketch.addFolder(path, name, branch);
        const place = `../${name}`;
        const source = at
            ? ['-b', branch, place, shortId(at)]
            : known?.local
              ? [place, branch]
              : ['--track', '-b', branch, place, known?.remoteRef];
        return { title: at ? `Created ${branch} in ${name}` : `Opened ${branch} in ${name}`, commands: [sh`git worktree add ${source}`] };
    },

    switchFolder(sketch, repo, { folder: path, branch }) {
        const folder = sketch.folder(path),
            known = knownBranch(repo, branch),
            open = worktreeOf(repo, branch);
        free(repo, folder.branch);
        if (open) {
            throw new Refusal(
                open.current ? `${shortName(branch)} is open in this folder` : `${shortName(branch)} is already open in ${open.name}`,
            );
        }
        if (!known.local) { sketch.move(branch, known.remote!); }
        sketch.checkOutIn(path, branch);
        return { title: `${folder.name} is on ${branch}`, commands: [switchTo(known, git(repo, folder))] };
    },

    removeFolders(sketch, repo, { folders }) {
        const commands: string[] = [],
            names: string[] = [];
        for (const path of folders) {
            const folder = sketch.folder(path);
            if (folder.primary) { throw new Refusal('This is the folder the repository was cloned into, so git won’t remove it'); }
            if (folder.current) { throw new Refusal('This graph shows that folder. Remove it from another tab'); }
            if (folder.locked) { throw new Refusal(`${folder.name} is locked`); }
            if (folder.stopped) { throw new Refusal(`Finish or abort the ${folder.stopped.kind} in ${folder.name} first`); }
            const left = sketch.takeChanges(folder);
            if (left.length) {
                sketch.addStash(folder, left);
                commands.push(`${git(repo, folder)} stash push -u`);
            }
            sketch.removeFolder(path);
            commands.push(sh`git worktree remove ${pathTo(repo, folder)}`);
            names.push(folder.name);
        }
        return { title: names.length > 1 ? `Removed ${count(names.length, 'folder')}` : `Removed the folder ${names[0]}`, commands };
    },

    stash(sketch, repo, { folder: path, name, files }) {
        const folder = sketch.folder(path),
            taken = sketch.takeChanges(folder, c => !files || files.includes(c.path));
        free(repo, folder.branch);
        if (!folder.head) { throw new Refusal('Commit something first. Git can’t stash before the first commit'); }
        if (!taken.length) { throw new Refusal('No changes to set aside'); }
        sketch.addStash(folder, taken, name);
        const some = files && taken.length < changes(folder) ? ['--', ...files] : [];
        const title = name ? `Set aside “${name}”` : `Set aside ${count(files ? taken.length : changes(folder), 'changed file')}`;
        return {
            title: folder.current ? title : `${title} in ${folder.name}`,
            commands: [`${git(repo, folder)} ${sh`stash push -u ${name && ['-m', name]} ${some}`}`],
        };
    },

    unstash(sketch, repo, { stash: id, keep, folder: path }) {
        const folder = sketch.folder(path);
        free(repo, folder.branch);
        bringBack(sketch, repo, id, folder);
        if (!keep) { sketch.removeStash(id); }
        const where = folder.current ? '' : ` in ${folder.name}`;
        return {
            title: keep ? `Copied “${stashTitle(repo, id)}” back${where}` : `Brought back “${stashTitle(repo, id)}”${where}`,
            commands: [`${git(repo, folder)} stash ${keep ? 'apply' : 'pop'} ${stashAt(repo, id)}`],
        };
    },

    swap(sketch, repo, { stash: id }) {
        const folder = sketch.folder(),
            mine = sketch.takeChanges(folder);
        free(repo, folder.branch);
        if (!mine.length) { throw new Refusal('No changes to swap with'); }
        sketch.addStash(folder, mine);
        bringBack(sketch, repo, id, sketch.folder());
        sketch.removeStash(id);
        return {
            title: `Swapped in “${stashTitle(repo, id)}”`,
            commands: ['git stash push -u', sh`git stash pop ${stashAt(repo, id, 1)}`],
        };
    },

    unstashOn(sketch, repo, { stash: id, branch }) {
        const known = knownBranch(repo, branch),
            open = worktreeOf(repo, branch);
        free(repo, repo.head.branch);
        if (open) { throw new Refusal(`${shortName(branch)} is already open in ${open.name}`); }
        if (!known.local) { sketch.move(branch, known.remote!); }
        sketch.checkOut({ branch });
        bringBack(sketch, repo, id, sketch.folder());
        sketch.removeStash(id);
        return {
            title: `Brought back “${stashTitle(repo, id)}” on ${branch}`,
            commands: [switchTo(known), sh`git stash pop ${stashAt(repo, id)}`],
        };
    },

    unstashNew(sketch, repo, { stash: id, name }) {
        unused(repo, name);
        free(repo, repo.head.branch);
        if (changes(sketch.folder())) { throw new Refusal('Set your current changes aside first'); }
        const { base } = stashOf(repo, id);
        sketch.move(name, base);
        sketch.checkOut({ branch: name });
        bringBack(sketch, repo, id, sketch.folder());
        sketch.removeStash(id);
        return {
            title: `Brought back “${stashTitle(repo, id)}” on ${name}`,
            commands: [sh`git stash branch ${name} ${stashAt(repo, id)}`],
        };
    },

    dropStash(sketch, repo, { stash: id }) {
        sketch.removeStash(id);
        return { title: `Deleted “${stashTitle(repo, id)}”`, commands: [sh`git stash drop ${stashAt(repo, id)}`] };
    },

    moveChanges(sketch, repo, { from, to }) {
        const source = sketch.folder(from),
            target = sketch.folder(to),
            files = sketch.takeChanges(source);
        free(repo, source.branch, target.branch);
        if (!files.length) { throw new Refusal('No changes to move'); }
        noClash(
            files.map(f => f.path),
            target,
            'Commit or set those aside first',
        );
        sketch.putChanges(target, files);
        const where = target.current ? 'this folder' : target.name;
        return {
            title: `Moved ${count(changes(source), 'changed file')} to ${where}`,
            commands: [`${git(repo, source)} stash push -u`, `${git(repo, target)} stash pop`],
        };
    },

    getSubmodules: (_sketch, _repo, { paths }) => ({
        title: paths.length > 1 ? `Downloaded ${count(paths.length, 'submodule')}` : `Downloaded ${paths[0]}`,
        commands: [sh`git submodule update --init ${paths.length > 1 && '--recursive'} ${paths}`],
    }),
    resetSubmodule: (_sketch, _repo, { path }) => ({
        title: `${path} is back at its recorded commit`,
        commands: [sh`git submodule update ${path}`],
    }),
    updateSubmodule: (_sketch, _repo, { path }) => ({
        title: `${path} moved to the newest commit`,
        commands: [sh`git submodule update --remote ${path}`],
    }),
    pushSubmodule: (_sketch, _repo, { path }) => ({ title: `Pushed ${shortName(path)}`, commands: [sh`git -C ${path} push`] }),
    removeSubmodule: (_sketch, _repo, { path }) => ({
        title: `Removed the files of ${path}`,
        commands: [sh`git submodule deinit ${path}`],
    }),

    pin(sketch, repo, { commit }) {
        const { outer } = repo;
        if (!outer) { throw new Refusal('This repository isn’t a submodule'); }
        const by = shortName(outer.branch);
        if (commit === (outer.staged ?? outer.pinned)) { throw new Refusal(`${by} already uses this commit`); }
        const up = outer.path
            .split('/')
            .map(() => '..')
            .join('/');
        const commands = [sh`git -C ${up} add ${outer.path}`];
        if (repo.head.id !== commit) {
            free(repo, repo.head.branch);
            sketch.checkOut({ commit });
            commands.unshift(sh`git switch --detach ${shortId(commit)}`);
        }
        sketch.setPin(commit);
        return { title: `${by} now uses “${repo.commits[commit].subject}”`, commands };
    },
};

// What the planners share

function knownBranch(repo: Repo, name: string): Branch {
    const branch = repo.branches[name];
    if (!branch) { throw new Refusal(`${shortName(name)} isn’t there any more`); }
    return branch;
}

function localTip(repo: Repo, name: string): string {
    const { local } = knownBranch(repo, name);
    if (!local) { throw new Refusal(`Check out ${shortName(name)} first`); }
    return local;
}

function tip(repo: Repo, ref: string): string {
    const id = tipOf(repo, ref);
    if (!id) { throw new Refusal(`${shortName(ref)} isn’t there any more`); }
    return id;
}

function laneOf(repo: Repo, name: string): Lane {
    return repo.lanes.find(l => l.name === name) ?? { name, ahead: 0, behind: 0 };
}

/** `origin/feature/x` in its two parts: the remote, and the branch's name there. */
function splitRef(repo: Repo, remoteRef: string): [string, string] {
    const remote = repo.remotes.find(r => remoteRef.startsWith(`${r}/`)) ?? remoteRef.split('/')[0];
    return [remote, remoteRef.slice(remote.length + 1)];
}

/** Refuses while a merge or rebase waits in the folder of one of these branches. */
function free(repo: Repo, ...branches: (string | undefined)[]): void {
    for (const name of branches) {
        const folder = name ? worktreeOf(repo, name) : repo.worktrees.find(w => w.current);
        if (folder?.stopped) {
            throw new Refusal(`Finish or abort the ${folder.stopped.kind}${folder.current ? '' : ` in ${folder.name}`} first`);
        }
    }
}

function plain(repo: Repo, commits: readonly string[], why: string): void {
    if (commits.some(id => repo.commits[id].parents.length > 1)) { throw new Refusal(why); }
}

/** The commits a branch doesn't have yet. */
function missing(repo: Repo, commits: readonly string[], branch: string): readonly string[] {
    const has = history(repo, localTip(repo, branch)),
        found = commits.filter(id => !has.has(id));
    if (!found.length) { throw new Refusal(`${shortName(branch)} already has ${commits.length > 1 ? 'these' : 'this'}`); }
    return found;
}

function unused(repo: Repo, name: string): void {
    if (repo.branches[name]?.local) { throw new Refusal(`${name} already exists`); }
}

function rewritten(repo: Repo, op: RewriteOperation) {
    const own = line(repo.commits, localTip(repo, op.branch)),
        result = rewrite(own, op);
    if (typeof result === 'string') { throw new Refusal(result); }
    plain(
        repo,
        result.steps.flatMap(s => s.commits),
        'There is a merge in the way, so this can’t be changed here',
    );
    return result;
}

/** Draws a branch being rebuilt, with everything that starts from its old commits. Returns which branches came along. */
function change(sketch: Sketch, repo: Repo, op: RewriteOperation): string[] {
    free(repo, op.branch);
    const old = localTip(repo, op.branch),
        { base, steps } = rewritten(repo, op);
    const became = sketch.replay(op.branch, base, steps);
    if (op.kind === 'drop') { op.commits.forEach(id => became.set(id, base)); }
    return sketch.bringAlong(became, old, [op.branch]);
}

function rebuild(sketch: Sketch, branch: string, old: string, onto: string, commits: readonly string[]): string[] {
    return sketch.bringAlong(
        sketch.replay(
            branch,
            onto,
            commits.map(id => ({ commits: [id] })),
        ),
        old,
        [branch],
    );
}

function what(repo: Repo, commits: readonly string[]): string {
    return commits.length > 1 ? count(weigh(repo.commits, commits), 'commit') : `“${repo.commits[commits[0]].subject}”`;
}

function stashOf(repo: Repo, id: string) {
    const stash = repo.stashes.find(s => s.id === id);
    if (!stash) { throw new Refusal('That stash isn’t there any more'); }
    return stash;
}

function stashAt(repo: Repo, id: string, later = 0): string {
    return `stash@{${repo.stashes.findIndex(s => s.id === id) + later}}`;
}

function bringBack(sketch: Sketch, repo: Repo, id: string, folder: Worktree): void {
    const { files } = stashOf(repo, id);
    noClash(files, folder, 'Commit first, or swap');
    sketch.putChanges(
        folder,
        files.map(path => ({ path, kind: 'M' })),
    );
}

/** Git won't write over a file that is also changed in the folder. */
function noClash(files: readonly string[], folder: Worktree, advice: string): void {
    const hit = alsoChanged(folder, files);
    if (hit.length) { throw new Refusal(`${clashText(hit, folder)}. ${advice}`); }
}

/** Says where a step runs, when that isn't the folder the graph shows. */
function folderNote(repo: Repo, op: Operation): string | undefined {
    const branch =
        op.kind === 'merge'
            ? op.into
            : op.kind === 'copy'
              ? op.to
              : 'branch' in op && !['switch', 'push', 'addFolder', 'switchFolder'].includes(op.kind)
                ? op.branch
                : undefined;
    const folder = branch && branchOf(repo, branch) ? worktreeOf(repo, branch) : undefined;
    return folder && !folder.current ? `Runs in the ${folder.name} folder, where ${shortName(branch)} is open.` : undefined;
}
