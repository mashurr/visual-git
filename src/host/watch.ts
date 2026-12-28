import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { EditorGit } from './editorGit';

/** What changes in git's folder when someone does something. The objects are left out: refs change right after them. */
const PATTERNS = [
    '{HEAD,index,packed-refs,FETCH_HEAD,MERGE_HEAD,CHERRY_PICK_HEAD,REVERT_HEAD}',
    '{refs,reftable,rebase-merge,rebase-apply}/**',
    'worktrees/**',
];

/** Notices when something happens to a repository, whoever does it. `changed` gets the folder, if only one can be affected. */
export function watchRepository(gitDir: string, git: EditorGit, changed: (folder?: string) => void): vscode.Disposable {
    const watchers = PATTERNS.map(pattern =>
        vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(gitDir), pattern)),
    );
    const happened = async ({ fsPath }: vscode.Uri) => {
        if (!fsPath.endsWith('.lock')) { changed(await folderOf(gitDir, fsPath)); }
    };
    const listeners = watchers.flatMap(w => [w.onDidChange(happened), w.onDidCreate(happened), w.onDidDelete(happened)]);
    // The editor watches the files of the folders it has open, and tells when git's answer about them changes
    const states = git.repositories.map(r => r.state.onDidChange(() => changed(r.rootUri.fsPath)));
    const saved = vscode.workspace.onDidSaveTextDocument(() => changed());
    return vscode.Disposable.from(...watchers, ...listeners, ...states, saved);
}

/** The folder a file in git's folder is about. Git keeps a small folder for every extra worktree. */
async function folderOf(gitDir: string, file: string): Promise<string | undefined> {
    const [top, name] = path.relative(gitDir, file).split(path.sep);
    if (top !== 'worktrees' || !name) { return undefined; }
    const link = await fs.readFile(path.join(gitDir, top, name, 'gitdir'), 'utf8').catch(() => undefined);
    return link && path.normalize(path.dirname(link.trim()));
}
