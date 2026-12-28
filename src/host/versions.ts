import * as vscode from 'vscode';
import type { EditorGit } from './editorGit';

const SCHEME = 'visual-git';

interface Version {
    /** The folder to run git in. */
    readonly root: string;
    /** The commit. */
    readonly ref: string;
    /** The file's path in the repository. */
    readonly file: string;
}

/** Lets the editor open files as they were in a commit, images included. */
export class Versions implements vscode.FileSystemProvider {
    readonly onDidChangeFile = new vscode.EventEmitter<vscode.FileChangeEvent[]>().event;
    private readonly sizes = new Map<string, number>();

    constructor(private readonly git: EditorGit) {}

    static register(git: EditorGit): vscode.Disposable {
        return vscode.workspace.registerFileSystemProvider(SCHEME, new Versions(git), { isReadonly: true, isCaseSensitive: true });
    }

    /** The address of a file as it was in a commit. */
    static uri(root: string, ref: string, file: string): vscode.Uri {
        const version: Version = { root, ref, file };
        return vscode.Uri.joinPath(vscode.Uri.file(root), file).with({ scheme: SCHEME, query: JSON.stringify(version) });
    }

    async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        const key = uri.toString(),
            size = this.sizes.get(key) ?? (await this.readFile(uri)).byteLength;
        this.sizes.set(key, size);
        // A commit never changes
        return { type: vscode.FileType.File, ctime: 0, mtime: 0, size };
    }

    async readFile(uri: vscode.Uri): Promise<Uint8Array> {
        const { root, ref, file } = JSON.parse(uri.query) as Version,
            git = this.git.at(root),
            name = `${ref}:${file}`;
        const id = await git.value(['rev-parse', '--verify', '--quiet', name]);
        if (!id) { throw vscode.FileSystemError.FileNotFound(uri); }
        // For a submodule there is only the commit it is at, which is in another repository
        const kind = await git.value(['cat-file', '-t', id]);
        return kind === 'blob' ? git.bytes(['cat-file', 'blob', id]) : Buffer.from(`Subproject commit ${id}\n`);
    }

    watch(): vscode.Disposable {
        return new vscode.Disposable(() => { /* nothing to watch */ });
    }

    readDirectory(): [string, vscode.FileType][] {
        return [];
    }

    createDirectory = readOnly;
    writeFile = readOnly;
    delete = readOnly;
    rename = readOnly;
}

function readOnly(): never {
    throw vscode.FileSystemError.NoPermissions('A commit can’t be edited');
}
