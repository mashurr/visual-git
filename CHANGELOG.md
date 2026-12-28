# Change Log

## [0.1.1]

- Open a worktree in a new window from its label, its branch, the Worktrees list, or right after creating it.
- The button in Source Control and the graph's tab have an icon of their own, and the command is now called **Open Visual Git**.
- Opening a worktree that is no longer there says so in plain words.

## [0.1.0]

- A live graph of your branch and the branches open in your worktrees, latest change first. It opens from the branch icon in Source Control or with **Visual Git: Open Graph**.
- Commits made by agents, terminals and other programs show up by themselves. They're marked as new for a few seconds, and one note sums them up.
- Drag a branch onto another to merge or rebase it. The graph shows the result before you let go, says in plain words what will happen, and names the git command.
- Previews warn about files that will clash and about commits you'd have to force-push.
- Branches that start from commits you change come along.
- Shift-drag a box around commits, or select them with Shift-click or Shift and the arrow keys, to squash, drop, move or copy them.
- Drag a commit to another branch to copy or move it, along its branch to reorder it, onto its neighbour to squash them, or below the lanes to start a branch from it.
- Change the message of any commit, drop it, revert it, reset to it, tag it, or start a branch there.
- Split the end of a branch off into a branch of its own.
- Stash by dragging changed files to a shelf, all of them or some, and drag a stash back onto any branch. Point at one to see where it came from, or swap it with what you have now.
- Drag changed files onto another branch or worktree to take them there.
- Push, pull, publish and force-push from a button on each branch. Resting on it previews the result.
- Fetch all gets everything from every remote and sums up what's new.
- Conflicts are sorted out in the graph: pick a side for each file, or open code in the merge editor, then finish or give up.
- Undo and redo for everything done in the graph, and a history to go back several steps at once. Undo refuses if someone has changed the same things since.
- Worktrees and submodules open in tabs of their own.
- Create a branch in its own folder, switch the branch of another worktree, and remove one worktree or all with merged branches.
- Submodules: see which commits changed them, download, update or push them, and drag a label to use another commit.
- Find any branch by name or person, also with thousands of them, and choose which ones to show.
- Clean Up Branches deletes merged branches and those whose remote is gone.
- Double-click to check out a branch, tag or commit. HEAD, tags, worktree labels and `origin` can be dragged.
- Three levels of detail, from dots and lines to messages, authors and dates.
- Stashes, Worktrees and Submodules lists in Source Control.
- Works with the keyboard, in light, dark and high contrast themes, and collects nothing.
