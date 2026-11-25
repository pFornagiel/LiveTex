# Changelog

## Unreleased

- Review comments: comment on passages in the editor (`Ctrl+Alt+M`) or by clicking a sentence in the PDF preview. Comments are highlighted in the editor with a hover card to reply, resolve, edit or delete; the preview shows them as pins and in a comments rail; the Explorer lists them by file. They follow their text through edits and outside changes, and are stored in `.livetex/comments.json` (never uploaded by Overleaf's Git sync). New setting `comments.enabled`.
- Two-way sync of review comments with Overleaf's review panel: comments, replies, edits, resolving and deleting, after each Overleaf sync and shortly after a comment changes. Needs a one-time sign-in to Overleaf in a browser window that LiveTex opens (Overleaf's Git token does not cover comments). New commands Sync Comments with Overleaf, Sign In to Overleaf (for Comments), Sign Out of Overleaf (Comments), Set Overleaf Session Cookie and Check Overleaf Comment Access; new setting `overleaf.syncComments`.
- The preview now recovers after "Developer: Reload Webviews" instead of staying on "Starting…".
- Fixed builds that kept showing (and writing to disk) an old version of the document:
  - an open diff view replaced the current text of a file with the committed one;
  - with latexmk, a build could be skipped as up to date after undoing an edit, compiling or discarding unsaved changes in an included file or bibliography, switching from preview images to the originals, or changing the build options or `latexmkrc`;
  - a transparent PNG replaced by a small one, or deleted, kept its old copy in the preview.

## 0.4.0

- Renamed the extension from LaTeX Live Preview to **LiveTex**. The extension ID is now `local.livetex`.
- All command and setting IDs moved from `latexLive.*` to `livetex.*`. Existing `latexLive.*` settings are not migrated; rename them in your `settings.json`.

## 0.3.0

- Two-way sync with Overleaf projects through Overleaf's Git integration: link a folder, clone a project, sync, abort a merge, open the project on Overleaf, and manage Git tokens.
- New settings `overleaf.autoPull` and `overleaf.pushOnSave`.
- Build options that travel with the document: the `% !TEX program` magic comment and a project `latexmkrc`.

## 0.2.0

- Live PDF preview compiled from unsaved buffers through a shadow copy, with Tectonic or an installed TeX distribution via `latexmk`.
- SyncTeX in both directions, Export PDF, and the PDF written next to the root file on save.
- Fast single-pass preview builds and cached flattened copies of large transparent PNGs.
- Root document detection, a compiler log, and errors in the Problems panel.
