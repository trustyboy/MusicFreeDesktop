import assert from 'node:assert/strict';
import Module from 'node:module';
import { before, beforeEach, it } from 'node:test';
import type { IBackupData } from '@appTypes/infra/backup';
import { DOWNLOADED_PLAYLIST_ID } from '@infra/playlist/common/constant';

const prefsDBName = 'userPerferenceDB';
const musicDBName = 'musicSheetDB';
const ref = (id: string | number) => ({ platform: 'test', id });
const song = (id: string | number, path?: string) => ({
    ...ref(id),
    title: `歌曲 ${id}`,
    ...(path && { $: { downloadData: { path, quality: 'high' } } }),
});

function stubModule(request: string, exports: unknown) {
    const filename = require.resolve(request);
    const mod = new Module(filename);
    Object.assign(mod, { filename, loaded: true, exports });
    require.cache[filename] = mod;
}

/** 只模拟迁移使用的只读请求，复合键区分数字和字符串。 */
function installDB(
    sheets: unknown[] | null,
    music: ReturnType<typeof song>[],
    prefs?: Record<string, unknown>,
) {
    const stores = {
        ...(sheets !== null && { sheets: new Map(sheets.map((value, i) => [String(i), value])) }),
        musicStore: new Map(music.map((item) => [JSON.stringify([item.platform, item.id]), item])),
    };
    const dbs = new Map<string, Record<string, Map<string, unknown>>>([[musicDBName, stores]]);
    if (prefs) {
        dbs.set(prefsDBName, {
            perference: new Map(Object.entries(prefs).map(([key, value]) => [key, { value }])),
        });
    }
    Object.assign(globalThis, {
        indexedDB: {
            open(name: string) {
                opened.push(name);
                const req: Partial<IDBOpenDBRequest> = {};
                queueMicrotask(() => {
                    const db = dbs.get(name);
                    if (!db) {
                        Object.assign(req, {
                            transaction: {
                                abort() {
                                    req.onerror?.call(null, null);
                                },
                            },
                        });
                        req.onupgradeneeded?.call(null, { oldVersion: 0 } as IDBVersionChangeEvent);
                        return;
                    }
                    Object.assign(req, {
                        result: {
                            close() {},
                            objectStoreNames: {
                                contains: (store: string) =>
                                    Object.prototype.hasOwnProperty.call(db, store),
                            },
                            transaction(store: string, mode: string) {
                                assert.equal(mode, 'readonly');
                                const tx: Partial<IDBTransaction> = {};
                                const request = (result: unknown) => {
                                    const read: Partial<IDBRequest> = { result };
                                    queueMicrotask(() => {
                                        if (store === 'perference' && failPreferenceRead) {
                                            Object.assign(read, {
                                                error: new Error('模拟偏好读取失败'),
                                            });
                                            read.onerror?.call(null, null);
                                        } else {
                                            read.onsuccess?.call(null, null);
                                        }
                                    });
                                    return read;
                                };
                                queueMicrotask(() =>
                                    queueMicrotask(() => tx.oncomplete?.call(null, null)),
                                );
                                return Object.assign(tx, {
                                    objectStore: () => ({
                                        getAll: () => request([...db[store].values()]),
                                        get: (key: string | unknown[]) =>
                                            request(
                                                db[store].get(
                                                    typeof key === 'string'
                                                        ? key
                                                        : JSON.stringify(key),
                                                ),
                                            ),
                                    }),
                                });
                            },
                        },
                    });
                    req.onsuccess?.call(null, null);
                });
                return req;
            },
        },
    });
}

const flags = new Map<string, boolean>();
let opened: string[];
let modals: unknown[];
let downloads: string[];
let downloadMeta: Array<[string, string]>;
let queue: string[];
let backup: IBackupData | undefined;
let cleaned: boolean;
let failPreferenceRead: boolean;
let failBackup: boolean;
let failDownloads: boolean;
let refreshed: boolean;
let existing: ReturnType<typeof song>[];
let downloadedTitles: string[];
let migration: typeof import('./index');

before(async () => {
    stubModule('@renderer/common/kvStore', {
        asyncKV: { set: async () => {} },
        syncKV: {
            get: (key: string) => flags.get(key),
            set: (key: string, value: boolean) => flags.set(key, value),
        },
    });
    stubModule('@renderer/mainWindow/components/ui/Modal/modalManager', {
        showModal: (_name: string, props: unknown) => modals.push(props),
    });
    stubModule('@infra/fsUtil/renderer', {
        writeFile: async (_path: string, data: string) => {
            backup = JSON.parse(data);
        },
        rimraf: async () => {
            cleaned = true;
        },
    });
    stubModule('@infra/backup/renderer', {
        restoreFromFile: async (_path: string, mode: string) => {
            assert.equal(mode, 'append');
            return { success: !failBackup };
        },
    });
    stubModule('@infra/downloadManager/renderer', {
        isDownloaded: ({ id }: IMedia.IMediaBase) => existing.some((item) => item.id === id),
        refreshDownloaded: async () => {
            refreshed = true;
        },
    });
    stubModule('@infra/mediaMeta/renderer', {
        setMeta: async (
            _platform: string,
            id: string,
            meta: { downloadData: { path: string } },
        ) => {
            downloadMeta.push([id, meta.downloadData.path]);
        },
    });
    stubModule('@infra/playlist/renderer', {
        __esModule: true,
        default: {
            getRawMusicItems: async () => existing,
            addMusicToPlaylist: async (items: IMusic.IMusicItem[], id: string) => {
                assert.equal(id, DOWNLOADED_PLAYLIST_ID);
                if (failDownloads) throw new Error('模拟下载列表写入失败');
                downloads = items.map((item) => item.id);
                downloadedTitles = items.map((item) => item.title);
                return { truncated: 0 };
            },
        },
        playQueueBridge: {
            set: async (items: IMusic.IMusicItem[]) => {
                queue = items.map((item) => item.id);
            },
        },
    });
    migration = await import('./index');
});

beforeEach(() => {
    flags.clear();
    opened = [];
    modals = [];
    downloads = [];
    downloadedTitles = [];
    downloadMeta = [];
    queue = [];
    backup = undefined;
    refreshed = false;
    cleaned = failPreferenceRead = failBackup = failDownloads = false;
    existing = [];
});

it('仅有独立下载时提示并导入，去重且跳过无效记录', async () => {
    installDB([], [song(1, ' ')], { downloadedList: [ref(1), ref('missing')] });
    assert.equal(await migration.detectLegacyData(), null);
    installDB(
        null,
        [song(0, '/old/zero'), song('0', '/other'), song('no-path'), song('bad', ' ')],
        {
            downloadedList: [
                ref(0),
                ref(0),
                ref('0'),
                ref('missing'),
                ref('no-path'),
                ref('bad'),
                null,
                { platform: 'test', id: {} },
                ref(''),
            ],
            playList: [song(2), null, song(1)],
        },
    );
    await migration.checkLegacyMigration();
    assert.deepEqual(modals, [{ detectResult: { sheetCount: 0, songCount: 1 } }]);
    assert.deepEqual(await migration.executeMigration(), {
        success: true,
        sheetsImported: 0,
        songsImported: 1,
    });
    assert.deepEqual(downloads, ['0']);
    assert.equal(refreshed, true);
    assert.deepEqual(downloadMeta, [['0', '/old/zero']]);
    assert.deepEqual(queue, ['2', '1']);
    assert.equal(backup, undefined);
});

it('没有独立下载列表时仍读取歌单内的下载信息并保留原有歌单规则', async () => {
    installDB(
        [{ id: 'sheet', musicList: [ref(1), ref(2), ref(1)] }],
        [song(1, '/one'), song(2)],
        undefined,
    );
    assert.deepEqual(await migration.detectLegacyData(), { sheetCount: 1, songCount: 2 });
    const result = await migration.executeMigration();
    assert.equal(result.songsImported, 2);
    assert.deepEqual(
        backup?.musicSheets[0].musicList.map((item) => item.id),
        ['2', '1'],
    );
    assert.deepEqual(downloads, ['1']);
});

it('同时合并两处下载，并保留当前库中已有的歌曲信息和下载路径', async () => {
    installDB(
        [{ id: 'sheet', musicList: [ref(1), ref(2)] }],
        [song(1, '/one'), song(2, '/two'), song(3, '/three')],
        {
            downloadedList: [ref(3), ref(2)],
        },
    );
    existing = [{ ...song('3'), title: '当前标题' }];
    assert.deepEqual(await migration.detectLegacyData(), { sheetCount: 1, songCount: 3 });
    assert.equal((await migration.executeMigration()).songsImported, 3);
    assert.deepEqual(downloads, ['3', '2', '1']);
    assert.equal(downloadedTitles[0], '当前标题');
    assert.deepEqual(downloadMeta, [
        ['2', '/two'],
        ['1', '/one'],
    ]);
});

it('偏好读取故障可重试，歌单导入开始后失败不重试且清理临时文件', async () => {
    installDB([{ id: 'sheet', musicList: [ref(1)] }], [song(1, '/one')], {
        downloadedList: [ref(1)],
    });
    failPreferenceRead = true;
    assert.equal((await migration.executeMigration()).retryable, true);
    assert.equal(backup, undefined);
    failPreferenceRead = false;
    failBackup = true;
    assert.equal((await migration.executeMigration()).retryable, false);
    assert.equal(cleaned, true);
    assert.deepEqual(downloadMeta, []);
});

it('等待下载列表写入；失败后仍导入播放队列，标记完成后不再读库或弹窗', async () => {
    installDB([], [song(1, '/one')], { downloadedList: [ref(1)], playList: [song(2)] });
    failDownloads = true;
    const result = await migration.executeMigration();
    assert.equal(result.success, false);
    assert.equal(result.retryable, false);
    assert.deepEqual(queue, ['2']);
    migration.markMigrationCompleted();
    opened.length = 0;
    await migration.checkLegacyMigration();
    await migration.executeMigration();
    assert.deepEqual(opened, []);
    assert.deepEqual(modals, []);
    assert.deepEqual(downloadMeta, [['1', '/one']]);
});
