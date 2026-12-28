// Everything the graph can do, as plain data. The view describes a step this way, previews it, and sends it to the extension.
import { branchOf, type Branch, type Repo } from './model';

export type Operation =
    // Joining and rebuilding branches. `from` and `onto` may be a remote's branch, such as `origin/main`
    | { readonly kind: 'merge'; readonly from: string; readonly into: string }
    | {
          readonly kind: 'rebase';
          readonly branch: string;
          readonly onto: string;
          /** A commit, when not its last one. */ readonly at?: string;
      }
    | { readonly kind: 'pull'; readonly branch: string; readonly rebase?: boolean }
    // Commits are always listed oldest first, and follow each other on one branch
    | { readonly kind: 'copy'; readonly commits: readonly string[]; readonly to: string }
    | { readonly kind: 'move'; readonly commits: readonly string[]; readonly from: string; readonly to: string }
    | { readonly kind: 'replant'; readonly commits: readonly string[]; readonly branch: string; readonly onto: string }
    | {
          readonly kind: 'squash';
          readonly commits: readonly string[];
          readonly branch: string;
          readonly into: string;
          readonly message?: string;
      }
    | { readonly kind: 'drop'; readonly commits: readonly string[]; readonly branch: string }
    | { readonly kind: 'place'; readonly commits: readonly string[]; readonly branch: string; readonly after: string }
    | { readonly kind: 'reword'; readonly commit: string; readonly branch: string; readonly message: string }
    | { readonly kind: 'revert'; readonly commit: string }
    | { readonly kind: 'reset'; readonly commit: string }
    // Branches and tags
    | { readonly kind: 'branch'; readonly name: string; readonly at: string }
    | { readonly kind: 'split'; readonly branch: string; readonly from: string; readonly name: string }
    | { readonly kind: 'switch'; readonly branch: string; /** Leave uncommitted changes in a stash. */ readonly leave?: boolean }
    | { readonly kind: 'look'; readonly commit: string }
    | { readonly kind: 'push'; readonly branch: string; readonly upTo?: string }
    | { readonly kind: 'delete'; readonly branches: readonly string[] }
    | { readonly kind: 'tag'; readonly name: string; readonly commit: string }
    | { readonly kind: 'moveTag'; readonly name: string; readonly commit: string }
    | { readonly kind: 'deleteTag'; readonly name: string }
    | { readonly kind: 'pushTag'; readonly name: string }
    // Folders. They go by their path, and a new one by its name next to this one
    | { readonly kind: 'addFolder'; readonly name: string; readonly branch: string; /** Start the branch here. */ readonly at?: string }
    | { readonly kind: 'switchFolder'; readonly folder: string; readonly branch: string }
    | { readonly kind: 'removeFolders'; readonly folders: readonly string[] }
    // Uncommitted changes. Without a folder, those in the one the graph shows
    | { readonly kind: 'stash'; readonly folder?: string; readonly name?: string; readonly files?: readonly string[] }
    | { readonly kind: 'unstash'; readonly stash: string; readonly keep?: boolean; readonly folder?: string }
    | { readonly kind: 'swap'; readonly stash: string }
    | { readonly kind: 'unstashOn'; readonly stash: string; readonly branch: string }
    | { readonly kind: 'unstashNew'; readonly stash: string; readonly name: string }
    | { readonly kind: 'dropStash'; readonly stash: string }
    | { readonly kind: 'moveChanges'; readonly from?: string; readonly to?: string }
    // Submodules, by path
    | { readonly kind: 'getSubmodules'; readonly paths: readonly string[] }
    | { readonly kind: 'resetSubmodule'; readonly path: string }
    | { readonly kind: 'updateSubmodule'; readonly path: string }
    | { readonly kind: 'pushSubmodule'; readonly path: string }
    | { readonly kind: 'removeSubmodule'; readonly path: string }
    | { readonly kind: 'pin'; readonly commit: string };

export type OperationOf<K extends Operation['kind']> = Extract<Operation, { kind: K }>;

/** The branches a step reads or moves. If one of them changed since someone chose the step, it must not run. */
function branchesOf(op: Operation): readonly string[] {
    switch (op.kind) {
        case 'merge':
            return [op.from, op.into];
        case 'rebase':
            return [op.branch, op.onto];
        case 'copy':
            return [op.to];
        case 'move':
            return [op.from, op.to];
        case 'delete':
            return op.branches;
        case 'pull':
        case 'replant':
        case 'squash':
        case 'drop':
        case 'place':
        case 'reword':
        case 'split':
        case 'switch':
        case 'push':
        case 'addFolder':
        case 'switchFolder':
        case 'unstashOn':
            return [op.branch];
        default:
            return [];
    }
}

/** Steps that build on the branch or commit that is checked out. */
export function usesHead(op: Operation): boolean {
    return ['revert', 'reset', 'switch', 'look', 'unstash', 'swap', 'stash', 'unstashOn', 'unstashNew', 'moveChanges'].includes(op.kind);
}

/** Where branches were when someone chose a step. */
export interface Seen {
    readonly head: Repo['head'];
    readonly branches: Readonly<Record<string, Pick<Branch, 'local' | 'remote'>>>;
}

/** What a graph showed of the branches that a step is about. */
export function seenBy(repo: Repo, op: Operation): Seen {
    const branches = branchesOf(op).flatMap(ref => branchOf(repo, ref) ?? []);
    return { head: repo.head, branches: Object.fromEntries(branches.map(({ name, local, remote }) => [name, { local, remote }])) };
}

/** The branch that a step puts new commits at the end of. */
export function grownBranch(repo: Repo, op: Operation): string | undefined {
    switch (op.kind) {
        case 'merge':
            return op.into;
        case 'copy':
        case 'move':
            return op.to;
        case 'rebase':
        case 'pull':
            return op.branch;
        case 'revert':
            return repo.head.branch;
        default:
            return undefined;
    }
}
