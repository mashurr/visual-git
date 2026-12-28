import * as path from 'node:path';
import * as vscode from 'vscode';
import type { EditorGit } from './editorGit';
import { Versions } from './versions';
import { splitNames } from '../git/git';
import { shortId, type Repo } from '../shared/model';
import { stashTitle } from '../shared/names';

/** Git's name for a commit before the first one. */
const NOTHING = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** Shows files and changes in the editor's own diff and merge editors. */
export class Opener {
    constructor(private readonly git: EditorGit) {}

    /** What one commit changed. */
    async commit({ root, commits }: Repo, commit: string): Promise<void> {
        const parent = commits[commit]?.parents[0] ?? NOTHING;
        await this.changes(root, parent, commit, `${shortId(commit)} ${commits[commit]?.subject ?? ''}`);
    }

    /** What several commits changed together. */
    async commits({ root, commits }: Repo, from: string, to: string): Promise<void> {
        await this.changes(root, commits[from]?.parents[0] ?? NOTHING, to, `${shortId(from)}…${shortId(to)}`);
    }

    /** What is in a stash: everything, or one file. */
    async stash(repo: Repo, id: string, file?: string): Promise<void> {
        const title = stashTitle(repo, id),
            changed = await this.changedFiles(repo.root, `${id}^1`, id);
        const added = splitNames(await this.git.at(repo.root).value(['ls-tree', '-r', '-z', '--name-only', `${id}^3`]));
        const all: ChangedFile[] = [...changed, ...added.map(name => ({ name, after: Versions.uri(repo.root, `${id}^3`, name) }))];
        const [one] = all.filter(c => c.name === file);
        await (one ? this.diff(one, `${path.basename(one.name)} (stash)`) : this.show(repo.root, title, all));
    }

    /** An uncommitted change. */
    async change(folder: string, file: string): Promise<void> {
        const now = vscode.Uri.file(path.join(folder, file)),
            git = this.git.at(folder);
        const [exists, head] = await Promise.all([
            vscode.workspace.fs.stat(now).then(
                () => true,
                () => false,
            ),
            // Not `HEAD`, which is something else after the next commit while the editor keeps what it has read
            git.value(['log', '-1', '--format=%H', 'HEAD', '--']),
        ]);
        const known = await git.value(['rev-parse', '--verify', '--quiet', `${head}:${file}`]);
        await this.diff(
            { name: file, before: known ? Versions.uri(folder, head, file) : undefined, after: exists ? now : undefined },
            `${path.basename(file)} (Uncommitted)`,
        );
    }

    /** The merge editor for a file that both sides changed, or the file with git's marks if the editor can't open that. */
    async merge(folder: string, file: string): Promise<void> {
        const uri = vscode.Uri.file(path.join(folder, file));
        if (await this.git.show(folder)) {
            await vscode.commands.executeCommand('git.openMergeEditor', uri);
        } else {
            await vscode.window.showTextDocument(uri);
        }
    }

    private async changes(root: string, from: string, to: string, title: string): Promise<void> {
        await this.show(root, title.trim(), await this.changedFiles(root, from, to));
    }

    private async changedFiles(root: string, from: string, to: string): Promise<ChangedFile[]> {
        const fields = splitNames(await this.git.at(root).read(['diff', '--name-status', '-z', '-M', from, to])),
            files: ChangedFile[] = [];
        while (fields.length) {
            const [kind] = fields.shift()!,
                was = fields.shift()!,
                name = 'RC'.includes(kind) ? fields.shift()! : was;
            files.push({
                name,
                before: kind === 'A' ? undefined : Versions.uri(root, from, was),
                after: kind === 'D' ? undefined : Versions.uri(root, to, name),
            });
        }
        return files;
    }

    private async show(root: string, title: string, files: readonly ChangedFile[]): Promise<void> {
        if (!files.length) {
            vscode.window.setStatusBarMessage('No files changed', 4000);
        } else if (files.length === 1) {
            await this.diff(files[0], `${path.basename(files[0].name)} (${title})`);
        } else {
            await vscode.commands.executeCommand(
                'vscode.changes',
                title,
                files.map(f => [vscode.Uri.file(path.join(root, f.name)), f.before, f.after]),
            );
        }
    }

    /** Two versions next to each other, or the only one there is. */
    private async diff({ before, after }: ChangedFile, title: string): Promise<void> {
        if (before && after) {
            await vscode.commands.executeCommand('vscode.diff', before, after, title);
        } else {
            await vscode.commands.executeCommand('vscode.open', after ?? before);
        }
    }
}

interface ChangedFile {
    readonly name: string;
    readonly before?: vscode.Uri;
    readonly after?: vscode.Uri;
}
