import { MarkdownView, Notice, Plugin, TFile } from 'obsidian';
import format from 'date-fns/format';
import parse from 'date-fns/parse';
import {
  DEFAULT_SETTINGS,
  UpdateTimeOnEditSettings,
  UpdateTimeOnEditSettingsTab,
} from './Settings';

type UpdateReason = 'create' | 'rename' | 'modify' | 'finalize' | 'command';

// processFrontMatter may reserialize even an unchanged object, losing YAML
// comments. Its public contract propagates callback errors before saving.
const SKIP_WRITE = new Error('No frontmatter update needed');

function isZh(): boolean {
  try {
    const lang = window.localStorage.getItem('language') || 'en';
    return lang.startsWith('zh');
  } catch {
    return false;
  }
}

export default class UpdateTimePlugin extends Plugin {
  // Assigned by loadSettings() before handlers are registered.
  settings!: UpdateTimeOnEditSettings;
  private lastActiveFile: TFile | null = null;
  private stopped = false;
  private pending = new WeakMap<TFile, Promise<void>>();
  private pluginWriteMtime = new WeakMap<TFile, number>();
  private cancelRefresh = new Map<TFile, () => void>();

  parseDate(input: unknown): Date | undefined {
    if (input instanceof Date) {
      return isNaN(input.getTime()) ? undefined : input;
    }
    if (typeof input !== 'string' && typeof input !== 'number')
      return undefined;
    try {
      // Numeric properties retain their configured date-fns units (t vs T)
      // and can also be compact calendar dates such as yyyyMMddHHmm.
      const parsed = parse(String(input), this.settings.dateFormat, new Date());
      if (!isNaN(parsed.getTime())) return parsed;
    } catch {
      return undefined;
    }
    if (typeof input === 'number') {
      const legacy = new Date(input);
      if (!isNaN(legacy.getTime())) return legacy;
    }
    return undefined;
  }

  formatDate(input: Date): string | number {
    const output = format(input, this.settings.dateFormat);
    if (/^\d+$/.test(output) && this.settings.enableNumberProperties) {
      return parseInt(output);
    }
    return output;
  }

  async onload() {
    this.stopped = false;
    await this.loadSettings();
    if (this.stopped) return;
    this.setupEventHandlers();
    this.addSettingTab(new UpdateTimeOnEditSettingsTab(this.app, this));
    this.addCommands();
  }

  // ─── Events ───────────────────────────────────────────────

  private _debounceTimer: number | null = null;

  setupEventHandlers() {
    // Vault replays "create" for existing notes during startup. Never reset
    // those notes as if they were newly duplicated files.
    this.app.workspace.onLayoutReady(() => {
      if (this.stopped) return;
      this.registerEvent(
        this.app.vault.on('create', (file) => {
          if (file instanceof TFile) this.handleFileCreated(file);
        }),
      );
    });

    // File renamed/moved — update the updated time
    this.registerEvent(
      this.app.vault.on('rename', (file) => {
        if (!(file instanceof TFile)) return;
        this.log('TRIGGER FROM RENAME');
        this.handleFileRenamed(file);
      }),
    );

    // File modified — conditional update
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (!(file instanceof TFile)) return;
        const expected = this.pluginWriteMtime.get(file);
        this.pluginWriteMtime.delete(file);
        if (expected === file.stat.mtime) {
          this.log('TRIGGER FROM MODIFY skipped, plugin write');
          return;
        }
        this.log('TRIGGER FROM MODIFY');
        this.handleFileModified(file);
      }),
    );

    // File switched away from — finalize timestamp
    this.registerEvent(
      this.app.workspace.on('file-open', (file) => {
        if (
          this.lastActiveFile &&
          this.lastActiveFile !== (file ?? undefined)
        ) {
          this.log('TRIGGER FROM FILE CLOSE/LEAVE');
          this.finalizeFileTimestamp(this.lastActiveFile);
        }
        if (file instanceof TFile) {
          this.lastActiveFile = file;
        } else {
          this.lastActiveFile = null;
        }
        // Also finalize all other open files when a new file opens
        this.debouncedFinalizeAllOpen();
      }),
    );

    // Active leaf changed → finalize all currently open notes
    this.registerEvent(
      this.app.workspace.on('active-leaf-change', () => {
        this.log('TRIGGER FROM ACTIVE LEAF CHANGE');
        this.debouncedFinalizeAllOpen();
      }),
    );
  }

  /** Debounced pass over every open Markdown file to write its mtime into frontmatter. */
  private debouncedFinalizeAllOpen() {
    if (this._debounceTimer !== null) {
      window.clearTimeout(this._debounceTimer);
    }
    this._debounceTimer = window.setTimeout(() => {
      this._debounceTimer = null;
      const files = new Set<TFile>();
      this.forEachMarkdownView((view) => {
        if (view.file) files.add(view.file);
      });
      files.forEach((file) => this.finalizeFileTimestamp(file));
    }, 500);
  }

  // ─── Commands ─────────────────────────────────────────────

  addCommands() {
    this.addCommand({
      id: 'update-current-file-time',
      name: isZh()
        ? '更新当前笔记的修改时间'
        : 'Update current file modification time',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (file && !this.isExcluded(file)) {
          if (!checking) this.forceUpdateTimestamp(file);
          return true;
        }
        return false;
      },
    });
  }

  // ─── Handlers ─────────────────────────────────────────────

  async handleFileCreated(file: TFile) {
    // Allow the new file to settle before processing its frontmatter.
    await sleep(500);
    return this.queueUpdate(file, 'create');
  }

  handleFileRenamed(file: TFile) {
    return this.queueUpdate(file, 'rename');
  }

  handleFileModified(file: TFile) {
    return this.queueUpdate(file, 'modify');
  }

  finalizeFileTimestamp(file: TFile) {
    return this.queueUpdate(file, 'finalize');
  }

  forceUpdateTimestamp(file: TFile) {
    return this.queueUpdate(file, 'command');
  }

  // Serialize writes by file identity. A rename changes the path, and a
  // manual command or a final edit can arrive before the previous write ends.
  private async queueUpdate(file: TFile, reason: UpdateReason): Promise<void> {
    if (this.stopped || file.extension !== 'md') return;
    const previous = this.pending.get(file) ?? Promise.resolve();
    const next = previous
      .then(() => this.updateTimestamp(file, reason))
      .catch((error) => {
        if (this.stopped) return;
        if (error?.name === 'YAMLParseError') {
          if (reason === 'finalize' || reason === 'rename') return;
          new Notice(
            isZh()
              ? `更新失败 — 文件 frontmatter 格式错误: ${file.path}`
              : `Update failed — malformed frontmatter: ${file.path}`,
            4000,
          );
        } else {
          this.log('Timestamp update failed', error);
          if (reason === 'command') {
            new Notice(
              isZh()
                ? '修改时间更新失败'
                : 'Could not update modification time',
            );
          }
        }
      });
    this.pending.set(file, next);
    try {
      await next;
    } finally {
      if (this.pending.get(file) === next) this.pending.delete(file);
    }
  }

  private async updateTimestamp(file: TFile, reason: UpdateReason) {
    if (this.stopped || this.isExcluded(file)) return;
    if (
      reason !== 'command' &&
      !(await this.app.vault.cachedRead(file)).trim()
    ) {
      return;
    }
    if (
      this.stopped ||
      this.app.vault.getAbstractFileByPath(file.path) !== file
    ) {
      return;
    }

    const { ctime, mtime } = file.stat;
    const now = Date.now();
    const automatic = reason === 'modify' || reason === 'finalize';
    // A different mtime is required for reindexing. Use the next millisecond
    // for an existing edit, so reopening an old note cannot promote it to today.
    const writeTime = automatic || now === mtime ? mtime + 1 : now;
    const updated = this.formatDate(new Date(writeTime));
    const {
      headerCreated,
      headerUpdated,
      modifiedThresholdMinutes,
    } = this.settings;
    let alreadyCurrent = false;
    try {
      await this.app.fileManager.processFrontMatter(
        file,
        (fm) => {
          if (
            this.stopped ||
            this.isExcluded(file) ||
            this.app.vault.getAbstractFileByPath(file.path) !== file
          ) {
            throw SKIP_WRITE;
          }
          // Compare against the actual, locked frontmatter. A separate read or
          // the metadata cache can already be stale by the time this runs.
          if (automatic) {
            // Another edit won the race for the file. Its own modify event is
            // queued, so do not give it the previous event's write options.
            if (file.stat.mtime !== mtime) throw SKIP_WRITE;
            const value = fm[headerUpdated];
            const stored = this.parseDate(value);
            if (stored && stored.getTime() >= mtime) throw SKIP_WRITE;
            if (
              reason === 'modify' &&
              stored &&
              now - stored.getTime() < modifiedThresholdMinutes * 60000
            ) {
              throw SKIP_WRITE;
            }
            if (String(value) === String(this.formatDate(new Date(mtime)))) {
              throw SKIP_WRITE;
            }
          }

          let created: string | number | undefined;
          if (
            this.settings.enableCreateTime &&
            !this.inFolders(file, this.settings.ignoreCreatedFolder)
          ) {
            if (reason === 'create') {
              // A new copy gets its own creation time.
              created = updated;
            } else if (
              reason === 'modify' &&
              (fm[headerCreated] == null || fm[headerCreated] === '')
            ) {
              created = this.formatDate(new Date(ctime));
            }
          }
          if (
            fm[headerUpdated] === updated &&
            (created === undefined || fm[headerCreated] === created)
          ) {
            alreadyCurrent = true;
            throw SKIP_WRITE;
          }
          if (created !== undefined) fm[headerCreated] = created;
          fm[headerUpdated] = updated;
          // Some adapters deliver the modify event before the promise resolves.
          this.pluginWriteMtime.set(file, writeTime);
        },
        { ctime, mtime: writeTime },
      );
    } catch (error) {
      if (error !== SKIP_WRITE) {
        this.pluginWriteMtime.delete(file);
        throw error;
      }
      if (!alreadyCurrent || reason !== 'command') return;
    }
    if (this.stopped) return;

    // Waiting for indexing must not block subsequent edits or commands.
    this.refreshWhenIndexed(file, updated);
    if (reason === 'command') {
      new Notice(
        isZh()
          ? `已更新修改时间: ${file.basename}`
          : `Updated modification time: ${file.basename}`,
      );
    }
  }

  // ─── View Refresh ─────────────────────────────────────────

  /**
   * Redraw the preview of open Markdown views after frontmatter is saved.
   *
   * Do not emit metadataCache "changed". The public callback is
   * `(file: TFile, data: string, cache: CachedMetadata)`, fired only once
   * Obsidian has indexed the file. Core listeners destructure
   * `cache.frontmatter` and treat that object as the new index, so a call
   * with only the TFile throws, and a stand-in cache would clobber the real
   * one. processFrontMatter has already written the note; Obsidian emits
   * "changed" itself when it reindexes that write.
   */
  private refreshFileView(file: TFile) {
    this.forEachMarkdownView((view) => {
      if (view.file !== file) return;
      if (view.getMode() === 'preview') {
        view.previewMode.rerender(true);
        return;
      }
      view.editor.refresh();
    });
  }

  /** Public leaf walk. Workspace.iterateLeaves is not in the API types. */
  private forEachMarkdownView(visit: (view: MarkdownView) => void) {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view;
      if (view instanceof MarkdownView) visit(view);
    });
  }

  /** Refresh only open views, with at most one pending callback per file. */
  private refreshWhenIndexed(file: TFile, expected: string | number) {
    this.cancelRefresh.get(file)?.();
    const open = this.app.workspace
      .getLeavesOfType('markdown')
      .some(({ view }) => view instanceof MarkdownView && view.file === file);
    if (!open) return;

    const matches = () => {
      const value = this.app.metadataCache.getFileCache(file)?.frontmatter?.[
        this.settings.headerUpdated
      ];
      if (value === expected || String(value) === String(expected)) return true;
      const actualDate = this.parseDate(value);
      const expectedDate = this.parseDate(expected);
      return (
        !!actualDate &&
        !!expectedDate &&
        actualDate.getTime() === expectedDate.getTime()
      );
    };

    if (matches()) return this.refreshFileView(file);

    const cancel = () => {
      this.app.metadataCache.offref(ref);
      window.clearTimeout(timer);
      this.cancelRefresh.delete(file);
    };
    const finish = () => {
      cancel();
      if (!this.stopped) this.refreshFileView(file);
    };
    const ref = this.app.metadataCache.on('changed', (changedFile) => {
      if (changedFile === file && matches()) finish();
    });
    const timer = window.setTimeout(finish, 2000);
    this.cancelRefresh.set(file, cancel);
  }

  // ─── Helpers ──────────────────────────────────────────────

  private isExcluded(file: TFile): boolean {
    return (
      !file.path ||
      file.extension !== 'md' ||
      file.basename === 'Canvas' ||
      this.inFolders(file, this.getIgnoreFolders()) ||
      this.isExcalidrawFile(file)
    );
  }

  private inFolders(file: TFile, folders: string[] = []): boolean {
    return folders.some((folder) => {
      const path = folder.replace(/\/+$/, '');
      return (
        folder === '/' || (path !== '' && file.path.startsWith(path + '/'))
      );
    });
  }

  getIgnoreFolders(): string[] {
    if (typeof this.settings.ignoreGlobalFolder === 'string') {
      return [this.settings.ignoreGlobalFolder];
    }
    return this.settings.ignoreGlobalFolder ?? [];
  }

  isExcalidrawFile(file: TFile): boolean {
    const ea: any =
      typeof (window as any).ExcalidrawAutomate === 'undefined'
        ? undefined
        : (window as any).ExcalidrawAutomate;
    return ea ? ea.isExcalidrawFile(file) : false;
  }

  // ─── Lifecycle ────────────────────────────────────────────

  onunload() {
    this.stopped = true;
    if (this._debounceTimer !== null) window.clearTimeout(this._debounceTimer);
    this.cancelRefresh.forEach((cancel) => cancel());
    this.log('unloading Update Time plugin');
  }

  log(...data: any[]) {
    if (!(window as any).__DEV_MODE__) return;
    console.log('[UT]:', ...data);
  }

  async loadSettings() {
    const raw = (await this.loadData()) ?? {};
    // Strip legacy hash map for smooth migration
    delete raw.fileHashMap;
    delete raw.enableExperimentalHash;
    delete raw.minMinutesBetweenSaves;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, raw);
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}
