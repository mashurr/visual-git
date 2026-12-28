# Visual Git

See what every agent and worktree is doing as one live graph, and merge, rebase or squash by dragging.

![Visual Git in action: agents committing in several worktrees, their branches moving up with the new commits marked, and one of them opened in its own tab](images/demo.gif)

Open it with the Visual Git icon at the top of Source Control, or run **Open Visual Git**.

## Features

- **Every worktree in one graph.** Your branch is at the top, followed by the branches open in your worktrees, latest change first. When an agent commits, its branch moves up and the commit is marked as new for a few seconds.
- **Merge by dragging.** Drop a branch on another one. Before you let go, the graph shows the result, says in plain words what will happen, and names the git command.

  ![Dragging a branch onto another, looking at the preview, and letting go to merge](images/merge.gif)

- **Rebase, or compare first.** Move over the choices while you hold the branch to see each one on the graph. Branches that start from the one you rebase come along.

  ![Holding a branch over another, comparing merge with rebase, rebasing, and undoing it](images/rebase.gif)

- **Squash a box of commits.** Hold **Shift** and drag a box around them, then squash, drop or move them together.

  ![Holding Shift, drawing a box around two commits and squashing them into one with a new message](images/squash.gif)

- **Copy and reorder commits.** Drag a commit onto another branch to copy or move it, along its own branch to reorder it, or onto its neighbour to squash the two.

  ![Copying a commit to another branch, then moving a commit to an earlier place](images/commits.gif)

- **Change a message or drop a commit**, however far back it is. Click the commit to see everything you can do with it.

  ![Editing the message of an older commit, then dropping another one](images/message.gif)

- **A stash you can see.** Drag your changed files to the shelf to set them aside, and back onto a branch when you need them. Point at a stash to see where it came from.

  ![Dragging changed files to the stash shelf, pointing at the stash, and dragging it back](images/stash.gif)

- **Started on the wrong branch?** Drag your changed files onto the right one, even if that is open in another worktree.

  ![Dragging changed files onto a branch that is open in another worktree](images/carry.gif)

- **Point before you press.** Rest on Push, Pull or any other button to see on the graph what it would do.

  ![Resting on Push and Pull to see what each would change, then pulling](images/preview.gif)

- **Conflicts without surprises.** The preview tells you which merges will clash. Pick a side for each file, or open code in the merge editor.

  ![A preview that warns about one clashing file, picking a side, and finishing the merge](images/conflicts.gif)

- **Undo anything you did here** with **Ctrl+Z** / **Cmd+Z**, one step at a time or several at once from the history. What others committed stays.

  ![Merging twice, then going back to before both merges from the history](images/undo.gif)

- **Worktrees in tabs.** Create a branch in its own folder without leaving yours, open it as a graph of its own or in a new window, and remove the folder when you're done.

  ![Creating a branch in its own folder, opening it in a tab, and removing the folder](images/worktrees.gif)

- **Clean up** every worktree and branch that is already merged, in two clicks.

  ![Removing the worktrees of merged branches, then deleting the merged branches](images/tidy.gif)

- **Fetch all** gets what others pushed on every branch at once and sums up what's new.

  ![Fetching: main comes up with new commits, and a list shows the other branches that changed](images/fetch.gif)

- **Find any branch** by name or person, even among thousands, and drag from it right away.

  ![Finding a colleague's branch among 5,000 and dragging onto it](images/find.gif)

- **Submodules.** Click the small square on a commit to see what it changed in them, open a submodule as a graph of its own, and drag its label to use another commit.

  ![Clicking a commit's square, opening the submodule, and dragging the label to a newer commit](images/submodules.gif)

- **Double-click to check out** a branch, tag or commit, or drag the HEAD label there. Tags and worktree labels can be dragged too.

  ![Dragging HEAD to an older commit, then double-clicking to come back](images/labels.gif)

- **As much detail as you need**, from dots and lines to messages, authors and dates.

  ![Switching between Overview, Messages and Details, and pointing at a commit](images/zoom.gif)

- **Always what git says.** Changes from a terminal, an agent or another program show up by themselves. If a branch changed while you were busy, your step stops and tells you who changed it.
- **Stays out of the way**: staging, committing and diffs are where they've always been, in Source Control.
- Works with the keyboard, follows your theme, and collects nothing.

## Requirements

- VS Code 1.90 or later, with the built-in Git extension enabled.
- Git 2.38 or later.

## Known Issues

- **Merge commits** can't be copied, moved or changed. Rebasing a branch that contains merges turns them into single commits, like git does.
- **Removing a worktree** deletes the files in it that git ignores, such as installed packages. Visual Git asks first if there are any.
- **Pushes** can't be undone.
- If you use several remotes, a branch only shows the one it follows.

Report issues on [GitHub](https://github.com/mashurr/visual-git/issues).

## Release Notes

See [CHANGELOG.md](CHANGELOG.md).

Git is a trademark of Software Freedom Conservancy, Inc. Visual Git is not affiliated with the Git project.
