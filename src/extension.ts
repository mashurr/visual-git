import * as vscode from 'vscode';
import { EditorGit } from './host/editorGit';
import { Graphs, showError } from './host/graphs';
import { Versions } from './host/versions';
import { registerViews, type Listed } from './host/views';
import type { Operation } from './shared/operations';
import type { ViewCommand } from './shared/protocol';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    const log = vscode.window.createOutputChannel('Visual Git', { log: true });
    const git = await EditorGit.start(log),
        graphs = new Graphs(context, git);
    const command = (name: string, run: (...args: never[]) => unknown) =>
        vscode.commands.registerCommand(`visual-git.${name}`, async (...args: never[]) => {
            try {
                await run(...args);
            } catch (error) {
                showError(error);
            }
        });
    const pass = (name: string, message: ViewCommand) => command(name, () => graphs.command(message));
    /** For an entry of a sidebar list: a step in the graph. */
    const step = (name: string, make: (item: Listed) => Operation | undefined) =>
        command(name, async (item: Listed) => {
            const op = make(item);
            if (op) { await graphs.command({ kind: 'do', op }); }
        });

    context.subscriptions.push(
        log,
        graphs,
        Versions.register(git),
        registerViews(graphs),
        command('open', async (from?: { readonly rootUri?: vscode.Uri }) => {
            const root = from?.rootUri?.fsPath ?? (await chooseRepository(git));
            if (root) { await graphs.open(root, 'folder'); }
        }),
        pass('undo', { kind: 'undo' }),
        pass('redo', { kind: 'redo' }),
        pass('history', { kind: 'history' }),
        pass('findBranch', { kind: 'branches' }),
        pass('cleanUp', { kind: 'cleanUp' }),
        pass('toggleSubmodules', { kind: 'submodules' }),
        pass('stash', { kind: 'do', op: { kind: 'stash' } }),
        step('unstash', item => ('stash' in item ? { kind: 'unstash', stash: item.stash.id } : undefined)),
        step('unstashCopy', item => ('stash' in item ? { kind: 'unstash', stash: item.stash.id, keep: true } : undefined)),
        step('dropStash', item => ('stash' in item ? { kind: 'dropStash', stash: item.stash.id } : undefined)),
        step('removeWorktree', item => ('folder' in item ? { kind: 'removeFolders', folders: [item.folder.path] } : undefined)),
        step('getSubmodule', item => ('submodule' in item ? { kind: 'getSubmodules', paths: [item.submodule.path] } : undefined)),
        command('removeMergedWorktrees', async () => {
            const folders =
                graphs.current?.worktrees
                    .filter(
                        w =>
                            !w.current &&
                            !w.primary &&
                            !w.locked &&
                            !w.changed.length &&
                            !w.stopped &&
                            w.branch &&
                            graphs.current?.branches[w.branch]?.merged,
                    )
                    .map(w => w.path) ?? [];
            if (folders.length) {
                await graphs.command({ kind: 'do', op: { kind: 'removeFolders', folders } });
            } else {
                vscode.window.showInformationMessage('No worktree is on a merged branch without changes.');
            }
        }),
        command('showStashedFile', async (item: Listed) => {
            if ('file' in item && graphs.current) {
                await graphs.openTarget({ kind: 'stashed', stash: item.stash.id, file: item.file }, graphs.current);
            }
        }),
        command('showInGraph', async (item: Listed) => {
            if ('stash' in item) { await graphs.command({ kind: 'showStash', stash: item.stash.id }); }
            if ('folder' in item && item.folder.branch) { await graphs.command({ kind: 'showBranch', branch: item.folder.branch }); }
        }),
        command('openInTab', async (item: Listed) => {
            if (!graphs.current) { return; }
            if ('folder' in item) { await graphs.openTarget({ kind: 'worktree', folder: item.folder.path }, graphs.current); }
            if ('submodule' in item) { await graphs.openTarget({ kind: 'submodule', path: item.submodule.path }, graphs.current); }
        }),
        command('openInWindow', async (item: Listed) => {
            if ('folder' in item && graphs.current) {
                await graphs.openTarget({ kind: 'window', folder: item.folder.path }, graphs.current);
            }
        }),
    );
}

/** The repository someone most likely means, or the one they pick. */
async function chooseRepository(git: EditorGit): Promise<string | undefined> {
    const roots = git.repositories.map(r => r.rootUri.fsPath),
        active = vscode.window.activeTextEditor?.document.uri;
    if (active?.scheme === 'file') {
        const [inside] = roots.filter(root => active.fsPath.startsWith(root)).sort((a, b) => b.length - a.length);
        if (inside) { return inside; }
    }
    const workspace = roots.filter(root => vscode.workspace.workspaceFolders?.some(w => w.uri.fsPath === root));
    if (workspace.length === 1 || roots.length === 1) { return workspace[0] ?? roots[0]; }
    if (roots.length) { return vscode.window.showQuickPick(roots, { placeHolder: 'Which repository?' }); }
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const root = await git
            .at(folder.uri.fsPath)
            .value(['rev-parse', '--show-toplevel'])
            .catch(() => '');
        if (root) { return root; }
    }
    vscode.window.showInformationMessage('Open a folder with a Git repository first.');
    return undefined;
}
