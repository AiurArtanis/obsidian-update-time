import {
  MarkdownView,
  Notice,
  Plugin,
  TFile,
  moment,
  parseYaml,
} from 'obsidian';
import format from 'date-fns/format';
import parse from 'date-fns/parse';
import {
  DEFAULT_SETTINGS,
  UpdateTimeOnEditSettings,
  UpdateTimeOnEditSettingsTab,
} from './Settings';
import { isTFile } from './utils';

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
  private processing = new Set<string>();
  /** mtime recorded after this plugin writes a note, used to ignore the modify event that write causes. */
  private pluginWriteMtime = new Map<string, number>();

  parseDate(input: unknown): Date | undefined {
    if (input instanceof Date) {
      return isNaN(input.getTime()) ? undefined : input;
    }
    if (typeof input === 'number') {
      const parsedNumber = new Date(input);
      return isNaN(parsedNumber.getTime()) ? undefined : parsedNumber;
    }
    if (typeof input !== 'string') return undefined;
    try {
      const parsedDate = parse(input, this.settings.dateFormat, new Date());
      if (isNaN(parsedDate.getTime())) return undefined;
      return parsedDate;
    } catch {
      return undefined;
    }
  }

  formatDate(input: Date): string | number {
    const output = format(input, this.settings.dateFormat);
    if (/^\d+$/.test(output) && this.settings.enableNumberProperties) {
      return parseInt(output);
    }
    return output;
  }

  async onload() {
    await this.loadSettings();
    this.setupEventHandlers();
    this.addSettingTab(new UpdateTimeOnEditSettingsTab(this.app, this));
    this.addCommands();
  }

  // ─── Events ───────────────────────────────────────────────

  private _debounceTimer: number | null = null;

  setupEventHandlers() {
    // File created — immediately set created + updated (on a short delay so metadata cache is ready)
    this.registerEvent(
      this.app.vault.on('create', (file) => {
        if (!(file instanceof TFile)) return;
        this.log('TRIGGER FROM CREATE');
        this.handleFileCreated(file);
      }),
    );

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
        if (this.consumePluginWrite(file)) {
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
      this.forEachMarkdownView((view) => {
        if (view.file) {
          this.finalizeFileTimestamp(view.file);
        }
      });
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
        if (file && file.extension === 'md') {
          if (!checking) this.forceUpdateTimestamp(file);
          return true;
        }
        return false;
      },
    });
  }

  // ─── Handlers ─────────────────────────────────────────────

  async handleFileCreated(file: TFile) {
    // The metadata cache may not be ready yet for a brand new file.
    // Delay so that processFrontMatter sees the file in a settled state.
    await sleep(500);

    if (await this.shouldFileBeIgnored(file)) return;
    if (this.processing.has(file.path)) return;
    this.processing.add(file.path);

    try {
      const mDate = new Date();

      const updated = this.formatDate(mDate);
      await this.writeFrontMatter(
        file,
        (fm) => {
          const createdKey = this.settings.headerCreated;
          const updatedKey = this.settings.headerUpdated;

          // Always overwrite: new file or duplicated/copied → both times = now
          if (this.settings.enableCreateTime) {
            fm[createdKey] = this.formatDate(mDate);
          }
          fm[updatedKey] = updated;
        },
        mDate.getTime(),
      );
      await this.waitForCachedUpdated(file, updated);
      this.refreshFileView(file);
    } catch (e: any) {
      if (e?.name === 'YAMLParseError') {
        new Notice(
          isZh()
            ? `更新失败 — 文件 frontmatter 格式错误: ${file.path}`
            : `Update failed — malformed frontmatter: ${file.path}`,
          4000,
        );
      }
    } finally {
      this.processing.delete(file.path);
    }
  }

  async handleFileRenamed(file: TFile) {
    if (await this.shouldFileBeIgnored(file)) return;
    if (this.processing.has(file.path)) return;
    this.processing.add(file.path);

    try {
      const now = new Date();
      const updated = this.formatDate(now);
      await this.writeFrontMatter(
        file,
        (fm) => {
          this.log('rename - update updatedKey');
          fm[this.settings.headerUpdated] = updated;
        },
        now.getTime(),
      );
      // metadataCache "changed" is not emitted for renames, so do not wait on it.
      this.refreshFileView(file);
    } catch {
      // silently skip on rename failures
    } finally {
      this.processing.delete(file.path);
    }
  }

  async handleFileModified(file: TFile) {
    if (this.processing.has(file.path)) return;
    this.processing.add(file.path);

    try {
      if (await this.shouldFileBeIgnored(file)) return;

      const fileMtime = file.stat.mtime;
      const now = Date.now();
      const thresholdMs = this.settings.modifiedThresholdMinutes * 60 * 1000;

      // A modify event updates file.stat.mtime to now, so the threshold has to
      // use the timestamp already stored in the note.
      const currentValue = await this.readUpdatedValue(file);
      const currentDate = this.parseDate(currentValue);
      if (currentDate && now - currentDate.getTime() < thresholdMs) {
        this.log('modify - skipping, updated is within threshold');
        return;
      }

      const newTime = this.formatDate(new Date(fileMtime));
      await this.writeFrontMatter(file, (fm) => {
        const createdKey = this.settings.headerCreated;
        const updatedKey = this.settings.headerUpdated;

        // Always fill created time when missing (like the original plugin does)
        if (!fm[createdKey] && this.settings.enableCreateTime) {
          fm[createdKey] = this.formatDate(new Date(file.stat.ctime));
        }

        fm[updatedKey] = newTime;
      });
      await this.waitForCachedUpdated(file, newTime);
      this.refreshFileView(file);
    } catch (e: any) {
      if (e?.name === 'YAMLParseError') {
        new Notice(
          isZh()
            ? `更新失败 — 文件 frontmatter 格式错误: ${file.path}`
            : `Update failed — malformed frontmatter: ${file.path}`,
          4000,
        );
      }
    } finally {
      this.processing.delete(file.path);
    }
  }

  async finalizeFileTimestamp(file: TFile) {
    if (file.extension !== 'md') return;
    if (this.processing.has(file.path)) return;
    this.processing.add(file.path);

    try {
      if (await this.shouldFileBeIgnored(file)) return;

      const fileMtime = file.stat.mtime;
      const currentValue = await this.readUpdatedValue(file);
      const currentDate = this.parseDate(currentValue);
      // A previous write may have stored a newer time than the file mtime.
      // Leaving the note must not replace that newer value with the old mtime.
      if (currentDate && currentDate.getTime() > fileMtime) {
        this.log('finalize - keeping newer updated value');
        return;
      }

      const updated = this.formatDate(new Date(fileMtime));
      if (
        currentValue !== undefined &&
        String(currentValue) === String(updated)
      ) {
        return;
      }

      await this.writeFrontMatter(file, (fm) => {
        fm[this.settings.headerUpdated] = updated;
        this.log('finalize - overwrote updatedKey');
      });
      await this.waitForCachedUpdated(file, updated);
      this.refreshFileView(file);
    } catch {
      // silently skip
    } finally {
      this.processing.delete(file.path);
    }
  }

  async forceUpdateTimestamp(file: TFile) {
    if (this.processing.has(file.path)) return;
    this.processing.add(file.path);
    try {
      const now = new Date();
      const updated = this.formatDate(now);
      await this.writeFrontMatter(
        file,
        (fm) => {
          fm[this.settings.headerUpdated] = updated;
        },
        now.getTime(),
      );
      await this.waitForCachedUpdated(file, updated);
      this.refreshFileView(file);
      new Notice(
        isZh()
          ? `已更新修改时间: ${file.basename}`
          : `Updated modification time: ${file.basename}`,
      );
    } catch (e: any) {
      if (e?.name === 'YAMLParseError') {
        new Notice(
          isZh()
            ? `更新失败 — frontmatter 格式错误`
            : `Update failed — malformed frontmatter`,
          4000,
        );
      }
    } finally {
      this.processing.delete(file.path);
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

  /**
   * Write frontmatter and advance mtime.
   *
   * Passing the previous mtime keeps the editor from seeing a change, and
   * Obsidian then leaves the metadata cache and Properties view on the old
   * value. Advancing mtime lets the real indexer emit "changed".
   */
  private async writeFrontMatter(
    file: TFile,
    mutate: (frontmatter: Record<string, unknown>) => void,
    mtime = Date.now(),
  ): Promise<void> {
    this.beginPluginWrite(file.path);
    try {
      await this.app.fileManager.processFrontMatter(file, mutate, {
        ctime: file.stat.ctime,
        mtime,
      });
      this.pluginWriteMtime.set(file.path, file.stat.mtime);
    } finally {
      this.endPluginWrite(file.path);
    }
  }

  private pluginWriteDepth = new Map<string, number>();

  private beginPluginWrite(path: string) {
    this.pluginWriteDepth.set(path, (this.pluginWriteDepth.get(path) ?? 0) + 1);
  }

  private endPluginWrite(path: string) {
    const depth = (this.pluginWriteDepth.get(path) ?? 1) - 1;
    if (depth <= 0) this.pluginWriteDepth.delete(path);
    else this.pluginWriteDepth.set(path, depth);
  }

  private consumePluginWrite(file: TFile): boolean {
    if ((this.pluginWriteDepth.get(file.path) ?? 0) > 0) return true;
    const written = this.pluginWriteMtime.get(file.path);
    if (written === undefined) return false;
    this.pluginWriteMtime.delete(file.path);
    return written === file.stat.mtime;
  }

  private parseFrontmatter(content: string): Record<string, unknown> | null {
    const normalized = content.replace(/^\uFEFF/, '');
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(normalized);
    if (!match) return null;
    try {
      const parsed = parseYaml(match[1]);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private async readUpdatedValue(file: TFile): Promise<unknown> {
    const content = await this.app.vault.read(file);
    const frontmatter = this.parseFrontmatter(content);
    if (frontmatter && this.settings.headerUpdated in frontmatter) {
      return frontmatter[this.settings.headerUpdated];
    }
    return this.app.metadataCache.getFileCache(file)?.frontmatter?.[
      this.settings.headerUpdated
    ];
  }

  /** Wait until Obsidian's own indexer publishes the timestamp we just wrote. */
  private waitForCachedUpdated(
    file: TFile,
    expected: string | number,
  ): Promise<void> {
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

    if (matches()) return Promise.resolve();

    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.app.metadataCache.offref(ref);
        window.clearTimeout(timer);
        resolve();
      };
      const ref = this.app.metadataCache.on('changed', (changedFile) => {
        if (changedFile.path === file.path && matches()) finish();
      });
      const timer = window.setTimeout(finish, 2000);
      if (matches()) finish();
    });
  }

  // ─── Helpers ──────────────────────────────────────────────

  async shouldFileBeIgnored(file: TFile): Promise<boolean> {
    if (!file.path) return true;
    if (file.extension !== 'md') return true;
    // Canvas files use "Canvas.md" — skip to avoid breaking them
    if (file.basename === 'Canvas') return true;

    const fileContent = await this.app.vault.read(file);
    if (fileContent.trim().length === 0) return true;

    if (this.isExcalidrawFile(file)) return true;

    const ignores = this.getIgnoreFolders();
    if (!ignores || ignores.length === 0) return false;
    return ignores.some((item) => file.path.startsWith(item));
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
    this.pluginWriteMtime.clear();
    this.pluginWriteDepth.clear();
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
