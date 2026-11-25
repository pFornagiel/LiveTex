# Installing the LiveTex review-comments build

This is a preview build of LiveTex from the `feature/review-comments` branch. It adds review comments: in the editor and the PDF preview, and synced both ways with Overleaf's review panel.

The instructions have two parts:

- **Part A** is for a coding agent (or you in a terminal). It builds the extension and installs it.
- **Part B** is for you. The Overleaf sign-ins happen in a browser window, so an agent can't do them for you.

---

## Part A: build and install (agent steps)

> **For the agent:** run these steps in order. Stop and report if a step fails. Don't sign in to Overleaf or ask the user for tokens or cookies; Part B covers that and the user does it themselves.

### 1. Check the prerequisites

```bash
node --version   # needs v22 or newer
git --version
code --version || cursor --version   # at least one of these must be on PATH
```

If `code`/`cursor` is not on PATH: in VS Code run **Shell Command: Install 'code' command in PATH**. In Cursor run **Shell Command: Install 'cursor' command**. If Node is older than 22, install a newer one first (for example with `nvm install 22`).

### 2. Get the branch

```bash
git clone --branch feature/review-comments https://github.com/pFornagiel/LiveTex.git livetex-review-comments
cd livetex-review-comments
```

If the repo is already cloned:

```bash
git fetch origin feature/review-comments
git checkout feature/review-comments
git pull --ff-only
```

### 3. Build the `.vsix`

```bash
npm ci
npm test          # optional, should report all tests passing
npm run package   # writes livetex-0.4.0.vsix in the repo root
```

### 4. Install it

Use whichever editor the user uses (or both):

```bash
code   --install-extension livetex-0.4.0.vsix --force   # VS Code
cursor --install-extension livetex-0.4.0.vsix --force   # Cursor
```

`--force` replaces an older LiveTex 0.4.0 that is already installed. Check it worked:

```bash
code --list-extensions --show-versions | grep -i livetex     # or: cursor --list-extensions ...
# expected: local.livetex@0.4.0
```

### 5. Tell the user

Tell the user that the extension is installed and that they need to **reload the editor window**: Command Palette → **Developer: Reload Window**. Then point them to Part B.

---

## Part B: first use and signing in (you do these)

### 1. Open a LaTeX project

Open a folder that contains a `.tex` file, open the file, and click the preview button in the editor title bar (or run **LiveTex: Open Live Preview**). If you have no TeX distribution installed, LiveTex offers to download Tectonic. Accept that; the first compile then takes a minute or two.

Comments work right away without any sign-in. They are stored in `.livetex/comments.json` in the folder.

### 2. Connect the folder to Overleaf (Git token)

You only need this if the project lives on Overleaf. It needs an Overleaf plan with Git integration.

1. On overleaf.com: **Account Settings → Git Integration → Generate token**. Copy the token.
2. In the editor, run one of these:
   - **LiveTex: Clone Overleaf Project…** to download an Overleaf project into a new folder, or
   - **LiveTex: Link Folder to Overleaf Project…** to connect the folder you already have open.
3. Paste the project URL from your browser's address bar (`https://www.overleaf.com/project/<id>`), then the token.
4. When you link a folder, LiveTex lists the files it will upload. Check the list and confirm.

The token stays in the editor's secret storage. To replace or remove it, run **LiveTex: Set Overleaf Git Token…** or **LiveTex: Forget Overleaf Git Tokens**.

After that, the **Overleaf** item in the status bar (or **LiveTex: Sync with Overleaf**) syncs the files.

### 3. Sign in for comment sync (browser sign-in)

The Git token doesn't give access to Overleaf's comments, so comment sync needs a separate, one-time sign-in:

1. Run **LiveTex: Sync Comments with Overleaf**. You can also use **LiveTex: Sign In to Overleaf (for Comments)…** or the sync button in the **LaTeX Comments** view in the Explorer.
2. Choose **Sign In with Browser**. LiveTex opens Chrome, Edge, Brave or Chromium **on a separate profile** (not your normal browser profile) at the Overleaf login page.
3. Sign in the way you usually do (email/password, Google, institutional SSO). **Leave the window open.** LiveTex picks up the session and closes the window by itself.

After that, comments sync automatically after every Overleaf sync and a couple of seconds after you change a comment.

**No Chromium-based browser?** Sign in to overleaf.com in any browser and open DevTools → Application/Storage → Cookies → `https://www.overleaf.com`. Copy the value of the `overleaf_session2` cookie. Then run **LiveTex: Set Overleaf Session Cookie…** and paste it. Treat that value like a password.

**Signing out:** **LiveTex: Sign Out of Overleaf (Comments)** removes the saved session and the sign-in browser profile.

### 4. Using comments

- **In the editor:** select text, then press `Ctrl+Alt+M` (or right-click → **LiveTex: Add Comment**). Hover over the highlighted text to reply, resolve, edit or delete.
- **In the PDF preview:** click the comments button in the toolbar, click **+ Comment**, then click a sentence in the PDF and type in the rail on the right.
- **All comments:** the **LaTeX Comments** view in the Explorer.

### If something doesn't work

- **Comment sync fails:** run **LiveTex: Check Overleaf Comment Access**. It writes what works and what doesn't to the LiveTex output (**LiveTex: Show Compiler Output**). Send that output along with your bug report.
- **Session expired:** run **LiveTex: Sign In to Overleaf (for Comments)…** again. Usually no password is needed, because the sign-in profile is kept.
- **Preview stuck on "Starting…":** run **Developer: Reload Window**.
- Overleaf has no public API for comments. This build uses the same private protocol as the Overleaf editor, so Overleaf could break it at any time. Documents that Overleaf has moved to its newer `history-ot` format are skipped, with a note in the output.

### Turning it off

Settings: `livetex.comments.enabled` (all comment features) and `livetex.overleaf.syncComments` (only the Overleaf sync).
