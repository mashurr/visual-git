import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { commonDir, type EditorGit } from './editorGit';
import { Opener } from './open';
import { watchRepository } from './watch';
import { topFolder } from '../git/folders';
import { atLeast, gitVersion } from '../git/objects';
import { Repository } from '../repository';
import { Session, type SavedChoices, type Window } from '../session';
import { shortName, type Repo } from '../shared/model';
import type { Target, ToHost, ViewCommand } from '../shared/protocol';

export const VIEW_TYPE = 'visual-git.graph';
/** `git merge-tree --write-tree`, which previews and most steps are built on, came with this version. */
const NEEDED = [2, 38] as const;

type Kind = Repo['kind'];

/** What a tab remembers, so that it is there again after a restart. */
interface Remembered {
    readonly root: string;
    readonly kind: Kind;
}

interface Tab extends Remembered {
    readonly panel: vscode.WebviewPanel;
    session?: Session;
    /** Which of the shared repositories it uses. */
    repository?: string;
    closed?: boolean;
}

interface Shared {
    readonly repository: Repository;
    readonly watcher: vscode.Disposable;
}

/** All graph tabs. Tabs of the same repository share what was done in it. */
export class Graphs implements vscode.Disposable {
    private readonly tabs = new Set<Tab>();
    private readonly shared = new Map<string, Promise<Shared>>();
    private readonly changed = new vscode.EventEmitter<void>();
    private readonly opener: Opener;
    /** The one in front, or that was there last. */
    private last?: Tab;
    /** The one that has the keyboard. */
    private focused?: Tab;

    /** Another graph is in front, or the one in front shows something new. */
    readonly onDidChange = this.changed.event;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly git: EditorGit,
    ) {
        this.opener = new Opener(git);
        context.subscriptions.push(
            vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
                deserializeWebviewPanel: async (panel, state: Remembered | undefined) => {
                    if (state?.root) {
                        await this.attach(panel, state);
                    } else {
                        panel.dispose();
                    }
                },
            }),
        );
    }

    dispose(): void {
        this.tabs.forEach(tab => tab.panel.dispose());
        this.changed.dispose();
    }

    /** The repository of the graph that was used last. */
    get current(): Repo | undefined {
        return this.last?.session?.shown?.repo;
    }

    /** Opens a graph, or brings the one that is there to the front. */
    async open(folder: string, kind: Kind): Promise<Tab> {
        mustExist(folder);
        const root = await topFolder(this.git.at(folder)),
            open = [...this.tabs].find(t => t.root === root);
        if (open) {
            open.panel.reveal();
            return open;
        }
        const panel = vscode.window.createWebviewPanel(VIEW_TYPE, path.basename(root), vscode.ViewColumn.Active, {
            retainContextWhenHidden: true,
        });
        return this.attach(panel, { root, kind });
    }

    /** Passes a command of the editor on to the graph in front, or to the one used last. */
    async command(command: ViewCommand): Promise<void> {
        const tab = this.last;
        if (!tab) { return; }
        if (!tab.panel.visible) { tab.panel.reveal(); }
        await tab.panel.webview.postMessage({ type: 'command', command });
    }

    async openTarget(target: Target, repo: Repo): Promise<void> {
        const { root } = repo;
        switch (target.kind) {
            case 'commit':
                await this.opener.commit(repo, target.commit);
                break;
            case 'commits':
                await this.opener.commits(repo, target.from, target.to);
                break;
            case 'change':
                if (repo.submodules.some(s => s.path === target.file && s.ready)) {
                    await this.open(path.join(target.folder, target.file), 'submodule');
                } else {
                    await this.opener.change(target.folder, target.file);
                }
                break;
            case 'stashed':
                await this.opener.stash(repo, target.stash, target.file);
                break;
            case 'merge':
                await this.opener.merge(target.folder, target.file);
                break;
            case 'sourceControl':
                await vscode.commands.executeCommand('workbench.view.scm');
                break;
            case 'worktree':
                await this.open(target.folder, this.isWorkspace(target.folder) ? 'folder' : 'worktree');
                break;
            case 'window':
                await this.openWindow(target.folder);
                break;
            case 'outer':
                if (repo.outer) { await this.open(repo.outer.root, 'folder'); }
                break;
            case 'submodule': {
                const tab = await this.open(path.join(root, target.path), 'submodule');
                if (target.commit) {
                    await tab.panel.webview.postMessage({ type: 'command', command: { kind: 'select', commit: target.commit } });
                }
            }
        }
    }

    /** Opens a folder in another window, or brings the one that has it to the front. */
    private async openWindow(folder: string): Promise<void> {
        mustExist(folder);
        if (this.isWorkspace(folder) && !vscode.workspace.workspaceFile) {
            vscode.window.setStatusBarMessage(`This window has ${path.basename(folder)} open`, 4000);
            return;
        }
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow: true });
    }

    private isWorkspace(folder: string): boolean {
        return !!vscode.workspace.workspaceFolders?.some(w => !path.relative(w.uri.fsPath, folder));
    }

    private async attach(panel: vscode.WebviewPanel, { root, kind }: Remembered): Promise<Tab> {
        const tab: Tab = { root, kind, panel },
            { webview } = panel,
            files = vscode.Uri.joinPath(this.context.extensionUri, 'out');
        this.tabs.add(tab);
        this.last = tab;
        // Messages can arrive before git has answered the first questions
        const early: ToHost[] = [];
        let receive = (message: ToHost) => {
            early.push(message);
        };
        webview.onDidReceiveMessage((message: ToHost) => receive(message));
        panel.onDidDispose(() => this.closed(tab));
        panel.onDidChangeViewState(() => this.moved(tab));
        webview.options = { enableScripts: true, localResourceRoots: [files] };
        webview.html = this.page(webview, files, tab);
        this.name(tab);
        try {
            mustExist(root);
            const session = await this.start(tab);
            if (tab.closed) { return tab; }
            tab.session = session;
            receive = message => {
                session.receive(message).catch(error => this.failIn(tab, error));
            };
            early.forEach(receive);
        } catch (error) {
            this.failIn(tab, error);
            if (!tab.closed) { panel.dispose(); }
        }
        return tab;
    }

    private async start(tab: Tab): Promise<Session> {
        const { root, kind } = tab,
            git = this.git.at(root),
            version = await gitVersion(git);
        if (!atLeast(version, ...NEEDED)) {
            throw new Error(`Visual Git needs Git ${NEEDED.join('.')} or later. This is ${version.join('.')}`);
        }
        const email = await git.value(['config', 'user.email']),
            { repository } = await this.share(tab, email);
        const window: Window = {
            send: message => {
                if (!tab.closed) { tab.panel.webview.postMessage(message); }
            },
            open: (target, repo) => {
                this.openTarget(target, repo).catch(error => this.failIn(tab, error));
            },
            copy: text => {
                vscode.env.clipboard.writeText(text);
            },
            focused: focused => this.setFocus(tab, focused),
            lost: () => tab.panel.dispose(),
            changed: session => {
                this.context.workspaceState.update(savedKey(root), session.saved);
                this.name(tab);
                if (tab === this.last) { this.changed.fire(); }
            },
        };
        return new Session(repository, git, kind, window, email, this.context.workspaceState.get<SavedChoices>(savedKey(root)));
    }

    /** One repository for all of its folders, for as long as a tab shows one of them. */
    private async share(tab: Tab, email: string): Promise<Shared> {
        const git = this.git.at(tab.root),
            key = await commonDir(git);
        tab.repository = key;
        const shared =
            this.shared.get(key) ??
            Promise.resolve().then(() => {
                const repository = new Repository(git, this.git, email);
                return { repository, watcher: watchRepository(key, this.git, folder => repository.poke(folder)) };
            });
        this.shared.set(key, shared);
        return shared;
    }

    private async closed(tab: Tab): Promise<void> {
        tab.closed = true;
        this.tabs.delete(tab);
        tab.session?.dispose();
        this.setFocus(tab, false);
        if (this.last === tab) { this.last = [...this.tabs].at(-1); }
        this.changed.fire();
        const { repository: key } = tab,
            shared = key && this.shared.get(key);
        if (shared && ![...this.tabs].some(t => t.repository === key)) {
            this.shared.delete(key);
            const { repository, watcher } = await shared;
            repository.dispose();
            watcher.dispose();
        }
    }

    /** Ctrl+Z and the like belong to a graph only while it has the keyboard. One graph's news about that comes after another's. */
    private setFocus(tab: Tab, focused: boolean): void {
        if (!focused && this.focused !== tab) { return; }
        this.focused = focused ? tab : undefined;
        vscode.commands.executeCommand('setContext', 'visual-git.focused', focused);
    }

    private moved(tab: Tab): void {
        if (tab.session) { tab.session.visible = tab.panel.visible; }
        if (tab.panel.visible) { tab.panel.webview.postMessage({ type: 'visible' }); }
        if (tab.panel.active && this.last !== tab) {
            this.last = tab;
            this.changed.fire();
        }
        if (!tab.panel.active) { this.setFocus(tab, false); }
    }

    /** A tab is named after the branch that is checked out where it looks. A submodule goes by its own name. */
    private name({ root, kind, panel, session }: Tab): void {
        const icon = { folder: 'graph', worktree: 'folder', submodule: 'cube' }[kind],
            branch = session?.shown?.repo.head.branch;
        panel.title = kind === 'submodule' || !session?.shown ? path.basename(root) : shortName(branch);
        const file = (theme: string) => vscode.Uri.joinPath(this.context.extensionUri, 'media', `${icon}-${theme}.svg`);
        panel.iconPath = { light: file('light'), dark: file('dark') };
    }

    private page(webview: vscode.Webview, files: vscode.Uri, { root, kind }: Tab): string {
        const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join(''),
            uri = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(files, file));
        const remembered: Remembered = { root, kind },
            state = JSON.stringify(remembered).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${uri('style.css')}">
<title>Visual Git</title>
</head>
<body data-state="${state}"><script nonce="${nonce}" src="${uri('webview.js')}"></script></body>
</html>`;
    }

    /** Nobody needs to hear what went wrong in a tab they have closed. */
    private failIn(tab: Tab, error: unknown): void {
        if (!tab.closed) { showError(error); }
    }
}

function mustExist(folder: string): void {
    if (!existsSync(folder)) { throw new Error(`The folder ${path.basename(folder)} isn’t there any more`); }
}

export function showError(error: unknown): void {
    vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
}

function savedKey(root: string): string {
    return `choices:${root}`;
}
