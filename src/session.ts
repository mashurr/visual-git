import * as path from 'node:path';
import type { Git } from './git/git';
import { SnapshotReader, type Snapshot } from './git/snapshot';
import type { Repository, Viewer } from './repository';
import { shortId, worktreeOf, type Repo } from './shared/model';
import type { Choice, Details, Fetched, Happening, Listed, Move, RequestName, Requests, Target, ToHost, ToView } from './shared/protocol';

/** How many commits of a folded stretch open up at once, and how many older ones of the main branch. */
const UNFOLDED = 5,
    OLDER = 20;

/** The choices that outlive the tab. */
export interface SavedChoices {
    readonly added: readonly string[];
    readonly hidden: readonly string[];
}

/** What a graph needs from the editor around it. */
export interface Window {
    send(message: ToView): void;
    open(target: Target, repo: Repo): void;
    copy(text: string): void;
    focused(focused: boolean): void;
    /** The graph shows something new, such as another branch to name the tab after. */
    changed(session: Session): void;
    /** The folder it shows is gone. */
    lost(): void;
}

type Answers = { readonly [K in RequestName]: (ask: Requests[K]['ask']) => Promise<Requests[K]['answer']> };

/** One graph: what it shows, and what someone does in it. */
export class Session implements Viewer {
    visible = true;
    shown?: Snapshot;
    private readonly reader: SnapshotReader;
    private readonly added: Set<string>;
    private readonly hidden: Set<string>;
    private readonly fresh = new Set<string>();
    private readonly keep = new Set<string>();
    private older = 0;
    private room = 8;
    private sent = '';

    constructor(
        private readonly repository: Repository,
        private readonly git: Git,
        readonly kind: Repo['kind'],
        private readonly window: Window,
        email: string,
        saved?: SavedChoices,
    ) {
        this.reader = new SnapshotReader(git, kind, email);
        this.added = new Set(saved?.added);
        this.hidden = new Set(saved?.hidden);
    }

    get root(): string {
        return this.git.root;
    }

    get saved(): SavedChoices {
        return { added: [...this.added], hidden: [...this.hidden] };
    }

    dispose(): void {
        this.repository.remove(this);
    }

    lost(): void {
        this.window.lost();
    }

    invalidate(folder?: string): void {
        this.reader.invalidate(folder);
    }

    async refresh(news: readonly Happening[], fetched?: Fetched): Promise<Snapshot> {
        const before = this.shown;
        for (const { branch, commits } of news) {
            // Yours, and the main branch, come up by themselves. One fetch of everybody's would fill the screen
            if (branch && commits.length) {
                this.fresh.add(branch);
                this.hidden.delete(branch);
            }
        }
        this.shown = await this.read();
        if (before && this.stay(before.repo, this.shown.repo)) { this.shown = await this.read(); }
        this.send(news, fetched);
        return this.shown;
    }

    /** Handles a message from the view. */
    async receive(message: ToHost): Promise<void> {
        switch (message.type) {
            case 'ready':
                this.sent = '';
                if (this.shown) {
                    this.send([]);
                } else {
                    await this.repository.add(this);
                }
                break;
            case 'choose':
                await this.choose(message.choice);
                break;
            case 'open':
                if (this.shown) { this.window.open(message.target, this.shown.repo); }
                break;
            case 'copy':
                this.window.copy(message.text);
                break;
            case 'focus':
                this.window.focused(message.focused);
                break;
            case 'ask':
                try {
                    const answer = await (this.answers[message.name] as (ask: unknown) => Promise<unknown>)(message.ask);
                    this.window.send({ type: 'answer', id: message.id, answer });
                } catch (error) {
                    this.window.send({ type: 'answer', id: message.id, failed: error instanceof Error ? error.message : String(error) });
                }
        }
    }

    private readonly answers: Answers = {
        do: ({ op, saw }) => this.repository.act(this, op, saw),
        foresee: ({ op }) => this.repository.foresee(this, op),
        undo: ({ to }) => this.repository.undo(to),
        redo: () => this.repository.redo(),
        fetch: () => this.repository.fetch(this.root),
        branches: () => this.listBranches(),
        details: ({ commit }) => this.details(commit),
        moves: ({ commit }) => this.moves(commit),
        conflict: ({ folder }) => this.repository.conflict(folder),
        settle: ({ folder, file, side }) => this.repository.settle(folder, file, side),
        finish: ({ folder }) => this.repository.finish(folder),
        abort: ({ folder }) => this.repository.abort(folder),
    };

    private async choose(choice: Choice): Promise<void> {
        switch (choice.kind) {
            case 'show':
                this.hidden.delete(choice.branch);
                this.added.add(choice.branch);
                break;
            case 'hide':
                this.added.delete(choice.branch);
                this.fresh.delete(choice.branch);
                this.hidden.add(choice.branch);
                break;
            case 'focus':
                this.shown?.repo.lanes.forEach(l => {
                    if (l.name !== choice.branch) { this.hidden.add(l.name); }
                });
                this.shown?.repo.worktrees.forEach(w => {
                    if (w.branch && w.branch !== choice.branch) { this.hidden.add(w.branch); }
                });
                this.fresh.clear();
                this.added.clear();
                this.added.add(choice.branch);
                this.hidden.delete(choice.branch);
                break;
            case 'suggested':
                [this.added, this.hidden, this.fresh, this.keep].forEach(set => set.clear());
                this.older = 0;
                break;
            case 'unfold': {
                const ids = await this.git.value(['rev-list', '--first-parent', `--max-count=${UNFOLDED}`, choice.commit]);
                ids.split('\n').forEach(id => this.keep.add(id));
                break;
            }
            case 'older':
                this.older += OLDER;
                break;
            case 'room':
                if (choice.lanes === this.room) { return; }
                this.room = choice.lanes;
        }
        // Before the first look there is nothing to refresh yet
        if (this.shown) { await this.refresh([]); }
    }

    private read(): Promise<Snapshot> {
        const { added, hidden, fresh, keep, older, room } = this;
        return this.reader.read({ added, hidden, fresh, keep, older, room });
    }

    /** A branch you just left, or whose folder is gone, doesn't vanish from under you. Returns whether that changes anything. */
    private stay(before: Repo, now: Repo): boolean {
        const left = before.lanes
            .map(l => l.name)
            .filter(
                name =>
                    name &&
                    now.branches[name] === undefined &&
                    worktreeOf(before, name) &&
                    !worktreeOf(now, name) &&
                    !this.hidden.has(name) &&
                    !this.added.has(name),
            );
        left.forEach(name => this.added.add(name));
        return left.length > 0;
    }

    private send(news: readonly Happening[], fetched?: Fetched): void {
        const { repo } = this.shown!,
            { history, undoneSteps } = this.repository;
        const now = JSON.stringify([repo, history.length, history[0]?.id, undoneSteps.length]);
        if (now === this.sent && !news.length) { return; }
        this.sent = now;
        this.window.send({
            type: 'state',
            state: { repo, colors: this.repository.colors.for(repo), history, undone: undoneSteps },
            news,
            fetched,
        });
        this.window.changed(this);
    }

    private async listBranches(): Promise<Listed[]> {
        const { refs, repo } = this.shown!;
        const track = await this.git.read(['for-each-ref', '--format=%(refname:lstrip=2)%1f%(upstream:trackshort)', 'refs/heads']);
        const ahead = new Set(
            track
                .split('\n')
                .map(l => l.split('\x1f'))
                .filter(([, state]) => state?.includes('>'))
                .map(([name]) => name),
        );
        return [...refs.branches.values()].map(b => ({
            name: b.name,
            author: b.author,
            time: b.time,
            own: b.own,
            local: !!b.local,
            merged: !!b.merged,
            gone: !!b.gone,
            loose: !!b.local && !b.merged && refs.remoteNames.length > 0 && (!b.remote || ahead.has(b.name)),
            folder: worktreeOf(repo, b.name)?.name,
        }));
    }

    private async details(commit: string): Promise<Details> {
        const shown = await this.git.read([
            'show',
            '--no-show-signature',
            '--diff-merges=first-parent',
            '--shortstat',
            '--format=%b%x00',
            commit,
        ]);
        const [body, stat = ''] = shown.split('\0');
        const number = (what: string) => Number(new RegExp(`(\\d+) ${what}`).exec(stat)?.[1] ?? 0);
        return { body: body.trim(), files: number('file'), added: number('insertion'), removed: number('deletion') };
    }

    /** Which submodules a commit moves, with the messages of their commits where they are known. */
    private async moves(commit: string): Promise<Move[]> {
        const { repo } = this.shown!;
        return Promise.all(
            Object.entries(repo.commits[commit]?.moves ?? {}).map(async ([name, { from, to }]) => {
                const inside = this.git.at(path.join(this.root, name)),
                    ready = !!repo.submodules.find(s => s.path === name)?.ready;
                const say = async (id: string | undefined) => {
                    const subject = id && ready ? await inside.value(['log', '-1', '--format=%s', id, '--']) : '';
                    return id && (subject ? `“${subject}”` : shortId(id));
                };
                const unpushed = !!to && ready && !!(await inside.value(['rev-list', '--max-count=1', to, '--not', '--remotes']));
                return { path: name, ready, from: await say(from), to: await say(to), toId: to, unpushed };
            }),
        );
    }
}
