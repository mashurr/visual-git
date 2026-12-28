import * as vscode from 'vscode';
import { Git } from '../git/git';
import type { Editor } from '../repository';

/** The part of the built-in Git extension's interface that is used here. */
interface GitApi {
    readonly git: { readonly path: string };
    readonly repositories: readonly GitRepository[];
    getRepository(uri: vscode.Uri): GitRepository | null;
    openRepository(root: vscode.Uri): Promise<GitRepository | null>;
}

export interface GitRepository {
    readonly rootUri: vscode.Uri;
    readonly state: { readonly onDidChange: vscode.Event<void> };
    readonly ui: { readonly selected: boolean };
    fetch(options: { readonly all: boolean; readonly prune: boolean }): Promise<void>;
    push(remote: string, refspec: string, setUpstream: boolean, force?: ForcePush): Promise<void>;
}

const enum ForcePush {
    WithLease = 1,
}

/** Talks to remotes through the editor's own git, which has everyone's logins. */
export class EditorGit implements Editor {
    private constructor(
        private readonly api: GitApi | undefined,
        private readonly log: vscode.LogOutputChannel,
    ) {}

    static async start(log: vscode.LogOutputChannel): Promise<EditorGit> {
        const extension = vscode.extensions.getExtension<{ readonly enabled: boolean; getAPI(version: 1): GitApi }>('vscode.git');
        const git = await extension?.activate();
        return new EditorGit(git?.enabled ? git.getAPI(1) : undefined, log);
    }

    /** The repositories that are open in Source Control. */
    get repositories(): readonly GitRepository[] {
        return this.api?.repositories ?? [];
    }

    /** Runs git in a folder, with the git that the editor uses. */
    at(folder: string): Git {
        return new Git(folder, this.api?.git.path, line => this.log.info(line));
    }

    async fetch(folder: string): Promise<void> {
        const repository = await this.repositoryOf(folder);
        await (repository ? repository.fetch({ all: true, prune: true }) : this.at(folder).write(['fetch', '--all', '--prune'])).catch(
            explain,
        );
    }

    async push(folder: string, remote: string, refspec: string, { force, track }: { force: boolean; track: boolean }): Promise<void> {
        const repository = await this.repositoryOf(folder);
        await (
            repository
                ? repository.push(remote, refspec, track, force ? ForcePush.WithLease : undefined)
                : this.at(folder).write([
                      'push',
                      ...(force ? ['--force-with-lease'] : []),
                      ...(track ? ['--set-upstream'] : []),
                      remote,
                      refspec,
                  ])
        ).catch(explain);
    }

    async getSubmodules(folder: string, paths: readonly string[], newest: boolean): Promise<void> {
        const args = ['submodule', 'update', '--init', newest ? '--remote' : '--recursive', '--', ...paths];
        await this.at(folder)
            .write(args)
            .catch(error => {
                // Not waited for: the repository would stand still until someone answers
                void this.offerTerminal(folder, paths, args);
                throw error;
            });
    }

    /** The editor lends its logins to its terminal, but not to this extension. */
    private async offerTerminal(folder: string, paths: readonly string[], args: readonly string[]): Promise<void> {
        const inTerminal = 'Run in Terminal',
            what = paths.length > 1 ? 'the submodules' : paths[0];
        const answer = await vscode.window.showErrorMessage(`Git couldn’t download ${what}. It may need to ask for a login.`, inTerminal);
        if (answer !== inTerminal) { return; }
        // Started without a shell, because the paths come from the repository
        const run = new vscode.ProcessExecution(this.api?.git.path ?? 'git', [...args], { cwd: folder });
        await vscode.tasks.executeTask(
            new vscode.Task({ type: 'visual-git' }, vscode.TaskScope.Workspace, 'git submodule update', 'Visual Git', run),
        );
    }

    async confirm(question: string, detail: string, button: string): Promise<boolean> {
        return (await vscode.window.showWarningMessage(question, { modal: true, detail }, button)) === button;
    }

    /** Opens a folder in Source Control if it isn't there yet. Older editors refuse that for folders outside the workspace. */
    async show(folder: string): Promise<boolean> {
        return !!(await this.api?.openRepository(vscode.Uri.file(folder)));
    }

    /** The editor's repository for a folder. Folders of one repository share their remotes, so any of them will do. */
    private async repositoryOf(folder: string): Promise<GitRepository | undefined> {
        const uri = vscode.Uri.file(folder),
            exact = this.repositories.find(r => r.rootUri.fsPath === uri.fsPath);
        if (exact || !this.api) { return exact; }
        const common = await commonDir(this.at(folder));
        for (const repository of this.repositories) {
            if ((await commonDir(this.at(repository.rootUri.fsPath))) === common) { return repository; }
        }
        return (await this.api.openRepository(uri)) ?? undefined;
    }
}

/** The folder where git keeps a repository. All its worktrees share it. */
export async function commonDir(git: Git): Promise<string> {
    return (await git.read(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd();
}

/** The editor's errors only say that git failed; what git said is in a field of its own. */
function explain(error: unknown): never {
    const { stderr } = error as { readonly stderr?: string };
    const lines =
        stderr
            ?.split('\n')
            .map(l => l.replace(/^(remote|error|fatal): */, '').trim())
            .filter(Boolean) ?? [];
    const line = lines.find(l => /rejected|denied|not found|could not|unable|failed/i.test(l)) ?? lines[0];
    throw line ? new Error(line.replace(/^! \[(remote )?rejected\] */, 'The remote refused: ')) : error;
}
