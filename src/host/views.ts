import * as vscode from 'vscode';
import type { Graphs } from './graphs';
import { changes, count, shortId, shortName, type Repo, type Stash, type Submodule, type Worktree } from '../shared/model';
import { filesTitle, stashTitle } from '../shared/names';

/** Something in one of the sidebar's lists. */
export type Listed =
    | { readonly stash: Stash }
    | { readonly file: string; readonly stash: Stash }
    | { readonly folder: Worktree }
    | { readonly submodule: Submodule };

/** The lists that the graph adds to Source Control: stashes, worktrees and submodules. */
export function registerViews(graphs: Graphs): vscode.Disposable {
    return vscode.Disposable.from(
        list(
            graphs,
            'visual-git.stashes',
            repo => repo.stashes.map(stash => ({ stash })),
            item => ('stash' in item && !('file' in item) ? item.stash.files.map(file => ({ file, stash: item.stash })) : []),
            describeStash,
        ),
        list(
            graphs,
            'visual-git.worktrees',
            repo =>
                [...repo.worktrees]
                    .sort((a, b) => Number(b.current) - Number(a.current) || changes(b) - changes(a))
                    .map(folder => ({ folder })),
            () => [],
            describeFolder,
        ),
        list(
            graphs,
            'visual-git.submodules',
            repo => repo.submodules.map(submodule => ({ submodule })),
            () => [],
            describeSubmodule,
        ),
        graphs.onDidChange(() => {
            const repo = graphs.current,
                set = (key: string, value: boolean) => vscode.commands.executeCommand('setContext', `visual-git.${key}`, value);
            set('open', !!repo);
            set('worktrees', (repo?.worktrees.length ?? 0) > 1);
            set('submodules', !!repo?.submodules.length);
        }),
    );
}

function list(
    graphs: Graphs,
    id: string,
    roots: (repo: Repo) => Listed[],
    children: (item: Listed) => Listed[],
    describe: (item: Listed, repo: Repo) => vscode.TreeItem,
): vscode.Disposable {
    const changed = new vscode.EventEmitter<void>();
    let shown = '';
    return vscode.Disposable.from(
        changed,
        graphs.onDidChange(() => {
            // Rebuilding a list closes what was opened up in it, so that only happens when something is different
            const now = JSON.stringify(graphs.current && [graphs.current.root, graphs.current.head.branch, roots(graphs.current)]);
            if (now !== shown) {
                shown = now;
                changed.fire();
            }
        }),
        vscode.window.registerTreeDataProvider<Listed>(id, {
            onDidChangeTreeData: changed.event,
            getChildren: item => (item ? children(item) : graphs.current ? roots(graphs.current) : []),
            getTreeItem: item => describe(item, graphs.current!),
        }),
    );
}

function describeStash(item: Listed, repo: Repo): vscode.TreeItem {
    if (!('stash' in item)) { throw new Error('Not a stash'); }
    const { stash } = item;
    if ('file' in item) {
        const uri = vscode.Uri.joinPath(vscode.Uri.file(repo.root), item.file),
            row = new vscode.TreeItem(uri);
        row.description = item.file.split('/').slice(0, -1).join('/');
        row.command = { command: 'visual-git.showStashedFile', title: 'Show Changes', arguments: [item] };
        return row;
    }
    const title = stashTitle(repo, stash.id),
        files = filesTitle(stash.files),
        row = new vscode.TreeItem(title, vscode.TreeItemCollapsibleState.Collapsed);
    row.id = stash.id;
    row.description = `${shortName(stash.branch)}${title === files ? '' : ` · ${files}`}`;
    row.iconPath = new vscode.ThemeIcon('archive');
    row.tooltip = `${title}\nSet aside ${new Date(stash.time).toLocaleString()} on ${stash.branch ?? 'no branch'}`;
    row.contextValue = 'stash';
    return row;
}

function describeFolder(item: Listed, repo: Repo): vscode.TreeItem {
    if (!('folder' in item)) { throw new Error('Not a folder'); }
    const { name, branch, current, primary, path, stopped } = item.folder,
        n = changes(item.folder),
        row = new vscode.TreeItem(name);
    row.description = `${shortName(branch)} · ${stopped ? `${stopped.kind} waits` : n ? count(n, 'changed file') : 'clean'}`;
    row.iconPath = new vscode.ThemeIcon(stopped ? 'warning' : 'folder');
    row.tooltip = path;
    row.contextValue = current ? (repo.kind === 'worktree' ? 'shown' : 'here') : primary ? 'folder' : 'removable';
    row.command = { command: 'visual-git.showInGraph', title: 'Show in Graph', arguments: [item] };
    return row;
}

function describeSubmodule(item: Listed): vscode.TreeItem {
    if (!('submodule' in item)) { throw new Error('Not a submodule'); }
    const { path, ready, changed, checkedOut, pinned, unpushed } = item.submodule,
        row = new vscode.TreeItem(path);
    const state = !ready
        ? 'not downloaded'
        : changed
          ? `${count(changed, 'changed file')} inside`
          : checkedOut !== pinned
            ? 'moved, not staged'
            : unpushed
              ? 'commit only you have'
              : 'up to date';
    row.description = `${shortId(checkedOut ?? pinned ?? '')} · ${state}`;
    row.iconPath = new vscode.ThemeIcon(ready && (checkedOut !== pinned || unpushed) ? 'warning' : 'package');
    row.contextValue = ready ? 'submodule' : 'missing';
    return row;
}
