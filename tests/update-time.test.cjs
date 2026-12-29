// Exercise the production entry point with a small, in-memory Obsidian host.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

const bundle = readFileSync(require.resolve('../main.js'), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function host(settings = {}) {
  const events = new Map();
  const timers = new Set();
  const writes = [];
  const files = new Map();
  const api = {
    on(name, callback) {
      events.set(name, callback);
      return name;
    },
    offref: (name) => events.delete(name),
    getAbstractFileByPath: (path) => files.get(path),
    getActiveFile: () => active,
    getFileCache: (file) => ({ frontmatter: file.cache }),
    read: async (file) => file.content(),
    cachedRead: async (file) => file.content(),
    ready() {},
    onLayoutReady: (ready) => (api.ready = ready),
    iterateAllLeaves: (visit) => api.leaves.forEach(visit),
    getLeavesOfType: () => api.leaves,
    leaves: [],
    async processFrontMatter(file, mutate, opts) {
      api.beforeWrite?.(file);
      const previous = JSON.stringify(file.fm);
      mutate(file.fm);
      // The real host serializes YAML even when the callback returns without
      // changing values. That can drop comments and normalize whitespace.
      api.onSerialize?.(file);
      if (JSON.stringify(file.fm) === previous) return;
      Object.assign(file.stat, opts);
      writes.push(file.path);
      emit('modify', file);
      if (!api.delayCache) index(file);
    },
  };
  const emit = (name, ...args) => events.get(name)?.(...args);
  const index = (file) => {
    file.cache = { ...file.fm };
    emit('changed', file, file.content(), api.getFileCache(file));
  };
  let active;
  class TFile {
    constructor(path, fm = {}, mtime = Date.now()) {
      this.path = path;
      this.extension = path.split('.').pop();
      this.basename = path.split('/').pop().split('.')[0];
      this.stat = { ctime: 1000, mtime };
      this.fm = fm;
      this.cache = { ...fm };
      files.set(path, this);
    }
    content() {
      return '---\n' + JSON.stringify(this.fm) + '\n---\nBody';
    }
  }
  class Plugin {
    app = { vault: api, metadataCache: api, workspace: api, fileManager: api };
    loadData() {
      return settings;
    }
    registerEvent() {}
    addSettingTab() {}
    addCommand(command) {
      api.command = command;
    }
  }
  class MarkdownView {}
  const obsidian = {
    Plugin,
    TFile,
    MarkdownView,
    PluginSettingTab: class {},
    Notice: class {},
    parseYaml: JSON.parse,
  };
  const window = {
    setTimeout(fn) {
      timers.add(fn);
      return fn;
    },
    clearTimeout: (fn) => timers.delete(fn),
  };
  const module = { exports: {} };
  runInNewContext(bundle, {
    module,
    window,
    Date,
    sleep: () => new Promise((resolve) => timers.add(resolve)),
    require(id) {
      assert.equal(id, 'obsidian');
      return obsidian;
    },
  });
  const plugin = new module.exports.default();
  await plugin.onload();
  return {
    api,
    emit,
    writes,
    TFile,
    plugin,
    index,
    timers,
    async flush() {
      for (const fn of [...timers]) {
        if (timers.delete(fn)) fn();
      }
      await tick();
    },
    open(file, refresh = () => {}) {
      active = file;
      api.leaves = [
        {
          view: Object.assign(new MarkdownView(), {
            file,
            getMode: () => 'source',
            editor: { refresh },
          }),
        },
      ];
      emit('file-open', file);
    },
  };
}

test('startup replay leaves existing files alone, real copies reset timestamps', async () => {
  const h = await host();
  const file = new h.TFile('Copy.md', {
    created: 'old',
    updated: 'old',
    keep: 42,
  });
  h.emit('create', file);
  await h.flush();
  assert.equal(file.fm.created, 'old');
  h.api.ready();
  h.emit('create', file);
  await h.flush();
  assert.notEqual(file.fm.created, 'old');
  assert.equal(file.fm.created, file.fm.updated);
  assert.equal(file.fm.keep, 42);
  assert.equal(h.writes.length, 1);
});

test('older synced mtime and stale cache cannot overwrite a newer property', async () => {
  const h = await host({ dateFormat: 'T', enableNumberProperties: true });
  const file = new h.TFile('Sync.md', { updated: 100 }, 2000);
  h.api.beforeWrite = (f) => (f.fm.updated = 9000);
  h.emit('modify', file);
  await tick();
  assert.equal(file.fm.updated, 9000);
  assert.deepEqual(h.writes, []);
  h.open(file);
  await h.flush();
  assert.equal(file.fm.updated, 9000);
  assert.deepEqual(h.writes, []);
});

test('skipped updates never reserialize YAML or discard comments', async () => {
  const h = await host({ dateFormat: 'T', enableNumberProperties: true });
  const now = Date.now();
  const newer = new h.TFile('Newer.md', { updated: now + 60000 }, now);
  const recent = new h.TFile('Recent.md', { updated: now - 5000 }, now);
  const equal = new h.TFile('Equal.md', { updated: now }, now);
  const serialized = [];
  h.api.onSerialize = (f) => serialized.push(f.path);
  h.emit('modify', recent);
  h.emit('modify', newer);
  h.open(newer);
  await h.flush();
  h.open(equal);
  await h.flush();
  assert.deepEqual(serialized, []);
  assert.deepEqual(h.writes, []);
});

test('all-open finalization is idempotent, including after plugin reload', async () => {
  const settings = { dateFormat: 'T', enableNumberProperties: true };
  const h = await host(settings);
  const file = new h.TFile('Old.md', { updated: 100 }, 2000);
  h.open(file);
  await h.flush();
  const written = file.fm.updated;
  assert.ok(written >= 2000 && written <= 2001);
  assert.equal(file.stat.ctime, 1000);
  h.emit('file-open', null);
  await h.flush();
  assert.equal(file.fm.updated, written);
  assert.equal(h.writes.length, 1);
  const next = await host(settings);
  next.open(new next.TFile(file.path, file.fm, file.stat.mtime));
  await next.flush();
  assert.deepEqual(next.writes, []);
});

for (const [fmt, divisor] of [
  ['t', 1000],
  ['T', 1],
]) {
  test(
    'numeric ' + fmt + ' respects the threshold and preserves epoch zero',
    async () => {
      const h = await host({ dateFormat: fmt, enableNumberProperties: true });
      const updated = Math.floor((Date.now() - 10000) / divisor);
      const file = new h.TFile('Unix.md', { updated, created: 0 });
      h.emit('modify', file);
      await tick();
      assert.equal(file.fm.updated, updated);
      assert.deepEqual(h.writes, []);
      file.fm.updated = 0;
      file.stat.mtime = Date.now();
      h.emit('modify', file);
      await tick();
      assert.equal(file.fm.created, 0);
      assert.equal(typeof file.fm.updated, 'number');
      assert.equal(h.writes.length, 1);
    },
  );
}

test('folder boundaries, created-only exclusion and manual command', async () => {
  const h = await host({
    ignoreGlobalFolder: 'Skip',
    ignoreCreatedFolder: ['NoCreated/'],
  });
  h.api.ready();
  const ignored = new h.TFile('Skip/A.md');
  const sibling = new h.TFile('Skip 2/B.md');
  const partial = new h.TFile('NoCreated/C.md');
  h.emit('modify', ignored);
  h.emit('modify', sibling);
  h.emit('create', partial);
  await h.flush();
  assert.ok(sibling.fm.updated);
  assert.ok(partial.fm.updated);
  assert.equal(partial.fm.created, undefined);
  h.open(ignored);
  assert.equal(h.api.command.checkCallback(true), false);
  assert.deepEqual(ignored.fm, {});
});

test('delayed indexing never locks out a manual command or refreshes a stale view', async () => {
  const h = await host({ dateFormat: 'T', enableNumberProperties: true });
  const file = new h.TFile('Deferred.md', { updated: 100 }, 2000);
  h.api.delayCache = true;
  let refreshes = 0;
  h.open(file, () => refreshes++);
  h.emit('modify', file);
  await tick();
  assert.equal(refreshes, 0);
  assert.equal(h.api.command.id, 'update-current-file-time');
  assert.equal(h.api.command.checkCallback(false), true);
  await tick();
  assert.equal(h.writes.length, 2);
  h.index(file);
  await tick();
  assert.equal(refreshes, 1);
  assert.ok(file.fm.updated > 2001);
  await h.flush();
  assert.equal(h.writes.length, 2);
});

test('disable cancels pending creation, view refresh and debounce', async () => {
  const h = await host();
  h.api.ready();
  const pending = new h.TFile('Pending.md');
  const active = new h.TFile('Active.md');
  h.api.delayCache = true;
  let refreshes = 0;
  h.open(active, () => refreshes++);
  h.emit('create', pending);
  h.emit('modify', active);
  await tick();
  h.plugin.onunload();
  h.index(active);
  await h.flush();
  assert.equal(refreshes, 0);
  assert.deepEqual(h.writes, ['Active.md']);
  assert.equal(h.timers.size, 0);
});

test('a later edit supersedes an in-flight timestamp instead of rewinding mtime', async () => {
  const h = await host({ dateFormat: 'T', enableNumberProperties: true });
  const file = new h.TFile('Rapid.md', { updated: 100 }, 2000);
  h.api.beforeWrite = (f) => {
    delete h.api.beforeWrite;
    f.stat.mtime = 4000;
    h.emit('modify', f);
  };
  h.emit('modify', file);
  await tick();
  assert.ok(file.stat.mtime >= 4000);
  assert.equal(file.fm.updated, file.stat.mtime);
  assert.equal(h.writes.length, 1);
});

test('two visible panes for one note cause at most one finalization', async () => {
  const h = await host();
  const file = new h.TFile('Panes.md');
  let reads = 0;
  h.api.beforeWrite = () => reads++;
  h.open(file);
  h.api.leaves.push(h.api.leaves[0]);
  h.emit('active-leaf-change');
  await h.flush();
  assert.equal(reads, 1);
  assert.equal(h.writes.length, 1);
});

test('delayed creation cannot modify a replacement at the same path', async () => {
  const h = await host();
  h.api.ready();
  const oldFile = new h.TFile('Name.md', { created: 'old' });
  h.emit('create', oldFile);
  const replacement = new h.TFile('Name.md', { created: 'replacement' });
  await h.flush();
  assert.deepEqual(h.writes, []);
  assert.equal(replacement.fm.created, 'replacement');
});
