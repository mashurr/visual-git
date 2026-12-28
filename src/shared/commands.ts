import { line, shortId, worktreeOf, type Branch, type Repo, type Worktree } from './model';

// Git commands, as someone would type them in the folder the graph shows. They are there to be copied, and names come from
// anyone, so everything that is filled in is quoted.

type Word = string | false | undefined;

/** Writes a command. A list becomes several words, and what is false or missing is left out. */
export function sh(parts: TemplateStringsArray, ...values: (Word | readonly Word[])[]): string {
    return values
        .reduce<string>((text, value, i) => {
            const words = [value]
                .flat()
                .filter(word => !!word)
                .map(word => quote(word as string))
                .join(' ');
            return (words ? text + words : text.replace(/ $/, '')) + parts[i + 1];
        }, parts[0])
        .trimEnd();
}

/** One word for a shell. Double quotes only where nothing in them means anything. */
function quote(text: string): string {
    if (/^([\w@%+=:,./^-][\w@%+=:,./^~-]*|stash@\{\d+\})$/.test(text)) { return text; }
    return /["\\$`!]/.test(text) ? `'${text.replace(/'/g, `'\\''`)}'` : `"${text}"`;
}

/** The way to another folder from this one: `../web-dark`. */
export function pathTo(repo: Repo, folder: Worktree): string {
    const from = repo.root.split(/[\\/]/),
        to = folder.path.split(/[\\/]/);
    let same = 0;
    while (same < Math.min(from.length, to.length) && from[same] === to[same]) { same++; }
    return [...from.slice(same).map(() => '..'), ...to.slice(same)].join('/') || '.';
}

/** `git`, or `git -C ../web-dark` for another folder. */
export function git(repo: Repo, folder: Worktree | undefined): string {
    return !folder || folder.current ? 'git' : sh`git -C ${pathTo(repo, folder)}`;
}

/** Commands for a branch: in the folder where it is open, or else these. */
export function on(repo: Repo, branch: string, there: readonly string[], elsewhere: readonly string[]): readonly string[] {
    const folder = worktreeOf(repo, branch);
    return folder ? there.map(c => `${git(repo, folder)} ${c}`) : elsewhere;
}

/** Commands that need the branch checked out. If it isn't, that takes a visit. */
export function visiting(repo: Repo, branch: string, commands: readonly string[]): readonly string[] {
    return on(repo, branch, commands, [sh`git switch ${branch}`, ...commands.map(c => `git ${c}`), 'git switch -']);
}

/** `git rebase --onto` for a branch, wherever it is open. */
export function rebased(repo: Repo, branch: string, range: readonly string[]): readonly string[] {
    return on(repo, branch, [sh`rebase --onto ${range}`], [sh`git rebase --onto ${range} ${branch}`, 'git switch -']);
}

/** `git rebase -i` from the first of some commits on. What to do in the list follows as comments. */
export function interactive(
    repo: Repo,
    branch: string,
    commits: readonly string[],
    todo: (ids: readonly string[]) => readonly string[],
): readonly string[] {
    const own = line(repo.commits, repo.branches[branch]?.local),
        ids = [...commits].sort((a, b) => own.indexOf(a) - own.indexOf(b));
    return [...visiting(repo, branch, [sh`rebase -i ${`${shortId(ids[0])}^`}`]), ...todo(ids).map(t => `# ${t}`)];
}

/** Checks out a branch, and makes it first if only the remote has it. */
export function switchTo(branch: Branch, folder = 'git'): string {
    return `${folder} ${branch.local ? sh`switch ${branch.name}` : sh`switch --track ${branch.remoteRef}`}`;
}
