// core/git-manager.ts
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import { simpleGit, CheckRepoActions } from 'simple-git';
import type { SimpleGit } from 'simple-git';
import { SECRET_MASK } from './secret-sentinels';

interface VersioningSettings {
  author_name?: string;
  author_email?: string;
  git_enabled?: boolean;
  git_repo_url?: string;
  git_token?: string;
}

interface SettingsManagerLike {
  getSettings(): { versioning?: VersioningSettings };
}

interface LogManagerLike {
  add(level: string, source: string, message: string): void;
}

interface CommitEntry {
  hash: string;
  shortHash: string;
  date: string;
  message: string;
  author: string;
}

interface GitStatus {
  hasRepo: boolean;
  hasRemote: boolean;
  ahead: number;
  dirty: boolean;
  lastPushError: string | null;
  // Repo-relative paths with staged-worthy changes (new/modified/renamed — the same set commit()
  // stages by default). Lets the UI disable the per-file Commit button instead of only reporting
  // "nothing to commit" after the message dialog. Deletions deliberately excluded, matching
  // commit()'s own opt-in-only handling of them.
  changedFiles: string[];
}

interface DeletedScriptEntry {
  path: string;
  lastCommitHash: string;
  lastCommitDate: string;
}

interface GitResult {
  success: boolean;
  error?: string;
}

// Only these live-in-repo directories/files are ever versioned. settings.json (.storage/) and the
// runtime store (data/) are deliberately excluded — they change on every automation tick and would
// flood history with noise instead of real code changes (that's the zip backup's job instead).
const GITIGNORE_CONTENT = ['.storage/', 'data/', 'node_modules/', ''].join('\n');
const PUSHED_REF = 'refs/jsa/last-pushed';
const TRACKED_EXTENSIONS = ['.ts', '.js', '.blocks'];

class GitManager extends EventEmitter {
  private settingsManager: SettingsManagerLike;
  private logManager: LogManagerLike;
  private scriptsDir: string;
  private git: SimpleGit;
  private lastPushError: string | null = null;

  constructor(settingsManager: SettingsManagerLike, logManager: LogManagerLike, scriptsDir: string) {
    super();
    this.settingsManager = settingsManager;
    this.logManager = logManager;
    this.scriptsDir = scriptsDir;
    this.git = simpleGit(scriptsDir);
  }

  private getVersioningSettings(): VersioningSettings {
    return this.settingsManager.getSettings().versioning || {};
  }

  /** Checks whether SCRIPTS_DIR itself is a repo ROOT (has its own .git directly inside it) —
   * deliberately NOT the default checkIsRepo(), which checks "is this path inside ANY repo's
   * work tree" and returns true whenever SCRIPTS_DIR happens to be a subdirectory of an
   * unrelated outer repo (e.g. this addon's own project checkout in local dev mode, where
   * SCRIPTS_DIR defaults to `<repo>/scripts`). That false positive meant ensureRepo() never
   * actually ran `git init` there, and every commit() silently operated on the addon's own
   * project history instead of a dedicated scripts repo — caught live when a user's first
   * commit reported "nothing to commit" despite never having versioned anything. */
  async hasRepo(): Promise<boolean> {
    try {
      return await this.git.checkIsRepo(CheckRepoActions.IS_REPO_ROOT);
    } catch {
      return false;
    }
  }

  private async applyAuthorConfig(): Promise<void> {
    const settings = this.getVersioningSettings();
    await this.git.raw(['config', 'user.name', settings.author_name || 'JS Automations']);
    await this.git.raw(['config', 'user.email', settings.author_email || 'jsa@localhost']);
  }

  /** Lazily initializes the local repo (first commit attempt only, not at boot — a fresh install
   * shouldn't get a surprise .git) plus a .gitignore that keeps settings/store out of history. */
  async ensureRepo(): Promise<void> {
    const gitignorePath = path.join(this.scriptsDir, '.gitignore');
    if (!fs.existsSync(gitignorePath)) {
      fs.writeFileSync(gitignorePath, GITIGNORE_CONTENT, 'utf8');
    }
    if (await this.hasRepo()) return;

    await this.git.init();
    await this.applyAuthorConfig();
    this.logManager.add('debug', 'System', '[Git] Initialized local repository in SCRIPTS_DIR.');
  }

  /** Commits currently staged-worthy changes (new + modified, deletions only if opted in via the
   * delete-dialog checkbox). Returns hash: null when there was nothing to commit.
   *
   * `paths`, when given, scopes staging to exactly those paths — this is what the editor's
   * per-script Commit button passes (just the open file), so clicking Commit on one script
   * never sweeps up unrelated pending changes elsewhere in the repo. Omitting `paths` stages
   * everything pending (used by nothing in the UI today, kept as the flexible default). */
  async commit(
    message: string,
    options: { includeDeletions?: boolean; paths?: string[] } = {}
  ): Promise<{ hash: string | null; filesChanged: number }> {
    await this.ensureRepo();
    await this.applyAuthorConfig();

    const status = await this.git.status();
    let toStage = [...status.not_added, ...status.modified, ...status.renamed.map((r) => r.to)];
    if (options.includeDeletions) toStage.push(...status.deleted);
    if (options.paths) {
      const scope = new Set(options.paths);
      // .gitignore is infrastructure ensureRepo() creates, not a user file the wizard could ever
      // let someone select — fold it into every scoped commit so it doesn't sit untracked forever.
      toStage = toStage.filter((p) => scope.has(p) || p === '.gitignore');
      toStage.push(...(await this.changedCompanionsOf(options.paths, !!options.includeDeletions)));
    }
    if (toStage.length === 0) {
      return { hash: null, filesChanged: 0 };
    }
    await this.git.add(toStage);

    // Pathspec-scoped commit (not a bare `git commit`) — even if something unrelated was
    // already sitting staged in the index for any reason, only toStage's paths end up in this
    // commit. Belt-and-suspenders on top of the add() above already only staging that scope.
    const result = await this.git.commit(message, toStage);
    this.logManager.add('debug', 'System', `[Git] Committed ${toStage.length} file(s): ${result.commit}.`);
    this.emit('git_status_changed');
    return { hash: result.commit || null, filesChanged: toStage.length };
  }

  /**
   * Changed companion files of scripts: notes (notes/<script>.md) and card sources (cards/<script>-*.js). They travel
   * with the commit of their script and are never committed on their own. Asked from git directly with -uall: the
   * plain status reports a brand-new untracked folder as one entry, not as the files in it.
   */
  private async changedCompanions(): Promise<{ file: string; base: string; library: boolean; deleted: boolean }[]> {
    const out = await this.git.raw(['status', '--porcelain', '-uall', '--', 'notes', 'cards']);
    const found: { file: string; base: string; library: boolean; deleted: boolean }[] = [];
    for (const line of out.split('\n')) {
      if (line.length < 4) continue;
      const file = line.slice(3).trim();
      const note = /^notes\/(libraries\/)?([^/]+)\.md$/.exec(file);
      const card = /^cards\/([a-z0-9_]+)-[a-z0-9_-]*\.js$/.exec(file);
      const deleted = line[0] === 'D' || line[1] === 'D';
      if (note) found.push({ file, base: note[2], library: !!note[1], deleted });
      else if (card) found.push({ file, base: card[1], library: false, deleted });
    }
    return found;
  }

  /** The changed companion files that belong to the given script paths. */
  private async changedCompanionsOf(scriptPaths: string[], includeDeletions: boolean): Promise<string[]> {
    const owners = new Set(
      scriptPaths
        .filter((p) => /\.(js|ts)$/.test(p))
        .map((p) => `${p.startsWith('libraries/')}:${path.basename(p).replace(/\.(js|ts)$/, '')}`)
    );
    if (owners.size === 0) return [];
    return (await this.changedCompanions())
      .filter((c) => owners.has(`${c.library}:${c.base}`) && (includeDeletions || !c.deleted))
      .map((c) => c.file);
  }

  async log(filePath?: string): Promise<CommitEntry[]> {
    if (!(await this.hasRepo())) return [];
    const result = await this.git.log(filePath ? { file: filePath, maxCount: 200 } : { maxCount: 200 });
    return result.all.map((c) => ({
      hash: c.hash,
      shortHash: c.hash.slice(0, 7),
      date: c.date,
      message: c.message,
      author: c.author_name,
    }));
  }

  async showFileAtCommit(hash: string, filePath: string): Promise<string> {
    return this.git.show([`${hash}:${filePath}`]);
  }

  /** Diffs a file's content between two commits — for browsing history, not the common
   * commit-vs-current-editor-buffer case (the frontend does that one client-side against the
   * already-open Monaco buffer, using just showFileAtCommit for the historical side). */
  async diff(hashBefore: string, hashAfter: string, filePath: string): Promise<{ before: string; after: string }> {
    const [before, after] = await Promise.all([
      this.showFileAtCommit(hashBefore, filePath).catch(() => ''),
      this.showFileAtCommit(hashAfter, filePath).catch(() => ''),
    ]);
    return { before, after };
  }

  /** Restores one file's working-tree content to a past commit. Working tree only — never
   * auto-commits; the user reviews and commits explicitly afterward, same as any other change. */
  async restoreFileToCommit(hash: string, filePath: string): Promise<void> {
    await this.git.raw(['checkout', hash, '--', filePath]);
  }

  /** Non-destructive undo: creates a new commit reverting the given one. `git reset --hard` is
   * deliberately never exposed — it would destroy history. */
  async revertCommit(hash: string): Promise<void> {
    await this.git.raw(['revert', hash, '--no-edit']);
    this.emit('git_status_changed');
  }

  /** Scripts that exist somewhere in git history but are missing from disk right now — feeds the
   * Creation Wizard's "Aus Repo" tab. */
  async listDeletedScripts(): Promise<DeletedScriptEntry[]> {
    if (!(await this.hasRepo())) return [];

    const raw = await this.git.raw(['log', '--all', '--pretty=format:', '--name-only', '--diff-filter=A']);
    const everCommittedPaths = new Set(
      raw
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && TRACKED_EXTENSIONS.some((ext) => l.endsWith(ext)) && !l.startsWith('cards/'))
    );

    const results: DeletedScriptEntry[] = [];
    for (const relPath of everCommittedPaths) {
      if (fs.existsSync(path.join(this.scriptsDir, relPath))) continue;
      try {
        const lastLog = await this.git.log({ file: relPath, maxCount: 1 });
        if (lastLog.latest) {
          results.push({ path: relPath, lastCommitHash: lastLog.latest.hash, lastCommitDate: lastLog.latest.date });
        }
      } catch {
        // Path had no resolvable history (e.g. renamed away) — skip rather than fail the whole list.
      }
    }
    return results.sort((a, b) => (a.lastCommitDate < b.lastCommitDate ? 1 : -1));
  }

  /**
   * Last committed content of a file. Normally that is HEAD (deleted on disk, not yet committed). When the
   * deletion itself was committed (an MCP assistant commits its deletions), HEAD no longer has the file:
   * take it from the commit before the one that removed it.
   */
  private async _lastContent(filePath: string): Promise<string> {
    try {
      return await this.showFileAtCommit('HEAD', filePath);
    } catch {
      const last = (await this.git.log({ file: filePath, maxCount: 1 })).latest;
      if (!last) throw new Error(`No history for ${filePath}`);
      return this.showFileAtCommit(`${last.hash}^`, filePath);
    }
  }

  /** Writes a deleted script's last committed content back to disk. Does not commit — the file
   * just reappears as an uncommitted-clean script, same as anything restored from history. */
  async restoreDeletedScript(filePath: string): Promise<void> {
    const content = await this._lastContent(filePath);
    const absPath = path.join(this.scriptsDir, filePath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
    await this._restoreCompanions(filePath);
  }

  /**
   * Brings back the notes and card sources a deleted script had when it was last there (only those missing on
   * disk). Not every companion that was ever added: a card deleted on purpose long ago stays deleted.
   */
  private async _restoreCompanions(scriptPath: string): Promise<void> {
    const isLibrary = scriptPath.startsWith('libraries/');
    const base = path.basename(scriptPath).replace(/\.(js|ts)$/, '');

    // The repository state in which the script still existed: HEAD when only the working copy lost it, otherwise
    // the commit before the one that deleted it.
    let rev = 'HEAD';
    try {
      await this.git.raw(['cat-file', '-e', `HEAD:${scriptPath}`]);
    } catch {
      const last = (await this.git.log({ file: scriptPath, maxCount: 1 })).latest;
      if (!last) return;
      rev = `${last.hash}^`;
    }

    let listing: string;
    try {
      listing = await this.git.raw(['ls-tree', '-r', '--name-only', rev, '--', 'notes', 'cards']);
    } catch {
      return;
    }
    const belongs = (file: string): boolean =>
      isLibrary
        ? file === `notes/libraries/${base}.md`
        : file === `notes/${base}.md` || (file.startsWith(`cards/${base}-`) && file.endsWith('.js'));

    for (const rel of listing
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && belongs(l))) {
      const abs = path.join(this.scriptsDir, rel);
      if (fs.existsSync(abs)) continue;
      try {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, await this.showFileAtCommit(rev, rel), 'utf8');
      } catch {
        // A companion that cannot be read from that commit is simply not restored.
      }
    }
  }

  async getStatus(): Promise<GitStatus> {
    const hasRepo = await this.hasRepo();
    if (!hasRepo) {
      return {
        hasRepo: false,
        hasRemote: false,
        ahead: 0,
        dirty: false,
        lastPushError: this.lastPushError,
        changedFiles: [],
      };
    }
    const settings = this.getVersioningSettings();
    const status = await this.git.status();
    const changedFiles = [...status.not_added, ...status.modified, ...status.renamed.map((r) => r.to)];
    // A changed note or card makes its script "changed" too, because that is what the editor's Commit button works on.
    for (const c of await this.changedCompanions()) {
      const dir = c.library ? 'libraries/' : '';
      const owner = ['.ts', '.js']
        .map((ext) => `${dir}${c.base}${ext}`)
        .find((f) => fs.existsSync(path.join(this.scriptsDir, f)));
      if (owner && !changedFiles.includes(owner)) changedFiles.push(owner);
    }
    return {
      hasRepo: true,
      hasRemote: !!settings.git_enabled && !!settings.git_repo_url,
      ahead: await this.countUnpushedCommits(),
      dirty: !status.isClean(),
      lastPushError: this.lastPushError,
      changedFiles,
    };
  }

  /** Commits not yet pushed. push() uses a one-off authenticated URL instead of a configured
   * remote, so git has no upstream and status.ahead is always 0 — we track the last pushed HEAD in
   * our own ref instead. A missing ref means nothing was pushed yet, so every commit counts. */
  private async countUnpushedCommits(): Promise<number> {
    try {
      // simple-git only rejects on non-empty stderr, so a missing ref (exit 1, silent under
      // --quiet) must be detected by the empty output, not by a thrown error.
      const pushedHash = await this.git.raw(['rev-parse', '--verify', '--quiet', PUSHED_REF]).catch(() => '');
      const range = pushedHash.trim() ? `${PUSHED_REF}..HEAD` : 'HEAD';
      const out = await this.git.raw(['rev-list', '--count', range]);
      return parseInt(out.trim(), 10) || 0;
    } catch {
      return 0;
    }
  }

  /**
   * Git configuration (passed as `-c` options) that authenticates against an HTTPS remote WITHOUT putting the
   * token into the URL.
   *
   * The token used to be embedded as `https://TOKEN@host/...`. Git forgets such URL credentials whenever the
   * server redirects (it only keeps what the redirect target's URL carries), and a push then dies with
   * "warning: redirecting to ..." followed by "could not read Username" — there is no terminal to ask on. An
   * Authorization header scoped to the host is sent on every request to that host, redirects included, and
   * redirects are followed for the push itself too. Same credentials as before: the token as the user name,
   * empty password — what `https://TOKEN@host` meant — which GitHub, GitLab and Gitea accept alike.
   *
   * Built fresh for every command, handed to a throw-away simple-git instance and never persisted.
   */
  static buildAuthConfig(repoUrl: string, token: string): string[] {
    const config = ['http.followRedirects=true'];
    // Only HTTPS remotes take a token (as before); SSH or local paths are left to git's own configuration.
    if (token && /^https:\/\//i.test(repoUrl)) {
      const origin = new URL(repoUrl).origin;
      const basic = Buffer.from(`${token}:`).toString('base64');
      config.push(`http.${origin}/.extraHeader=Authorization: Basic ${basic}`);
    }
    return config;
  }

  /**
   * simple-git options for a throw-away instance that talks to the remote. simple-git only passes config keys it
   * knows to be harmless; any other key has to be named here (a warning today, blocked from its next major on).
   */
  static remoteGitOptions(repoUrl: string, token: string): { config: string[]; allowConfig: string[] } {
    return { config: GitManager.buildAuthConfig(repoUrl, token), allowConfig: ['http.followRedirects'] };
  }

  /** git's own auth-failure messages routinely echo the remote URL verbatim — which used to embed the
   * token (see buildAuthConfig() above). Error messages get surfaced to the UI (status-bar
   * tooltip, settings alert) and written to the persisted log, so the raw token must never reach
   * either. Called with the token value that was actually used to build the URL for this attempt. */
  private static redactToken(message: string, token: string | undefined): string {
    if (!token) return message;
    const basic = Buffer.from(`${token}:`).toString('base64');
    return message.split(token).join('***').split(basic).join('***');
  }

  /** Separate from commit() by design — a flaky remote connection should never block committing. */
  async push(): Promise<GitResult> {
    const settings = this.getVersioningSettings();
    if (!settings.git_enabled || !settings.git_repo_url) {
      return { success: false, error: 'No git remote configured' };
    }
    if (!(await this.hasRepo())) {
      return { success: false, error: 'No local repository yet — commit something first' };
    }
    try {
      const status = await this.git.status();
      const branch = status.current || 'main';
      // A throw-away instance: the credentials must not stay on the long-lived one that also runs commit().
      const remote = simpleGit({
        baseDir: this.scriptsDir,
        ...GitManager.remoteGitOptions(settings.git_repo_url, settings.git_token || ''),
      });
      await remote.push([settings.git_repo_url, `HEAD:refs/heads/${branch}`]);
      await this.git.raw(['update-ref', PUSHED_REF, 'HEAD']);
      this.lastPushError = null;
      this.logManager.add('debug', 'System', `[Git] Pushed to ${settings.git_repo_url}.`);
      this.emit('git_status_changed');
      return { success: true };
    } catch (e) {
      this.lastPushError = GitManager.redactToken((e as Error).message, settings.git_token);
      this.logManager.add('warn', 'Git', `[Git] Push failed: ${this.lastPushError}`);
      this.emit('git_status_changed');
      return { success: false, error: this.lastPushError };
    }
  }

  /** Tests the remote connection. A missing or masked url/token falls back to the stored
   * versioning settings, so the settings UI can run the test without ever holding the raw
   * token (the field is served masked — see settings-route.ts). */
  async testConnection(override: { url?: string; token?: string } = {}): Promise<GitResult> {
    const settings = this.getVersioningSettings();
    const url = override.url && override.url !== SECRET_MASK ? override.url : settings.git_repo_url || '';
    const token = override.token && override.token !== SECRET_MASK ? override.token : settings.git_token || '';
    return GitManager.testGitConnection(url, token);
  }

  static async testGitConnection(repoUrl: string, token: string): Promise<GitResult> {
    if (!repoUrl) return { success: false, error: 'No repository URL configured' };
    try {
      await simpleGit(GitManager.remoteGitOptions(repoUrl, token)).listRemote([repoUrl]);
      return { success: true };
    } catch (e) {
      return { success: false, error: GitManager.redactToken((e as Error).message, token) };
    }
  }
}

export = GitManager;
