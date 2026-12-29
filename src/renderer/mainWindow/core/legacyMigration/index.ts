/**
 * legacyMigration — 旧版 IndexedDB 数据迁移
 *
 * 职责：
 * - 检测旧版 Dexie 创建的 IndexedDB 数据库是否存在
 * - 读取歌单、歌曲、下载记录、星标歌单、播放队列、最近播放
 * - 通过临时文件 + backup.restoreFromFile 导入歌单数据
 * - 通过已有 IPC 导入星标歌单、播放队列
 * - 通过 asyncKV 写入最近播放
 *
 * 旧版数据库：
 *   musicSheetDB (IDB version 2): stores = sheets, musicStore, localMusicStore
 *   userPerferenceDB (IDB version 1): stores = perference (key-value)
 */

import { asyncKV } from '@renderer/common/kvStore';
import { showModal } from '@renderer/mainWindow/components/ui/Modal/modalManager';
import type { IBackupData, IBackupPlaylist } from '@appTypes/infra/backup';
import {
    DEFAULT_FAVORITE_PLAYLIST_ID,
    DOWNLOADED_PLAYLIST_ID,
} from '@infra/playlist/common/constant';
import type { IMediaMeta } from '@appTypes/infra/mediaMeta';
import { compositeKey } from '@common/mediaKey';
import { fixOrderOnce, isMigrationCompleted, markMigrationCompleted } from './state';

export { markMigrationCompleted };

// ─── 常量 ───

const LEGACY_MUSIC_SHEET_DB = 'musicSheetDB';
const LEGACY_USER_PREF_DB = 'userPerferenceDB';

const STORE_SHEETS = 'sheets';
const STORE_MUSIC = 'musicStore';
const STORE_PREF = 'perference';

// ─── 类型 ───

export interface LegacyDetectResult {
    sheetCount: number;
    songCount: number;
}

export interface MigrationResult {
    success: boolean;
    /** 还没导入任何数据就失败了（如旧数据库暂时打不开）：不标记迁移完成，下次启动再提示 */
    retryable?: boolean;
    sheetsImported: number;
    songsImported: number;
    error?: string;
}

/** 检测可导入的歌单及歌曲；仅有有效的下载记录时也提示。 */
export async function detectLegacyData(): Promise<LegacyDetectResult | null> {
    const data = await readLegacyData();
    if (!data || (!data.backupSheets.length && !data.downloads.length)) return null;
    return { sheetCount: data.backupSheets.length, songCount: data.songCount };
}

// ─── 读取旧版数据 ───

/** 打开指定 IndexedDB 数据库，区分「不存在」和「暂时打不开」 */
function openLegacyDBWithStatus(
    name: string,
): Promise<{ db: IDBDatabase } | { absent: true } | { error: unknown }> {
    return new Promise((resolve) => {
        let aborted = false;
        const req = indexedDB.open(name);

        req.onupgradeneeded = (event) => {
            if ((event as IDBVersionChangeEvent).oldVersion === 0) {
                aborted = true;
                req.transaction?.abort();
            }
        };

        req.onsuccess = () => {
            if (aborted) {
                try {
                    req.result.close();
                    indexedDB.deleteDatabase(name);
                } catch {
                    // 忽略
                }
                resolve({ absent: true });
                return;
            }
            resolve({ db: req.result });
        };

        // 数据库不存在时主动 abort 了升级事务，打开请求以 onerror 结束：按「不存在」处理
        req.onerror = () => resolve(aborted ? { absent: true } : { error: req.error });
        req.onblocked = () => resolve({ error: new Error('blocked') });
    });
}

/** 读取 object store 中的所有记录 */
function readAllFromStore<T>(db: IDBDatabase, storeName: string): Promise<T[]> {
    return new Promise((resolve, reject) => {
        if (!db.objectStoreNames.contains(storeName)) {
            resolve([]);
            return;
        }
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result ?? []);
        req.onerror = () => reject(req.error);
    });
}

/** 从 object store 中批量获取指定键的记录（不存在的键为 undefined；读取出错时整体失败） */
function bulkGetFromStore<T>(
    db: IDBDatabase,
    storeName: string,
    keys: IDBValidKey[],
): Promise<(T | undefined)[]> {
    return new Promise((resolve, reject) => {
        if (!db.objectStoreNames.contains(storeName)) {
            resolve([]);
            return;
        }
        if (keys.length === 0) {
            resolve([]);
            return;
        }

        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const results: (T | undefined)[] = [];
        // 等事务完成再返回：中途中止时，没读到的记录不能当成「不存在」，否则会导入残缺的歌单
        tx.oncomplete = () => resolve(results);
        tx.onabort = () => reject(tx.error ?? new Error('Legacy read transaction aborted'));
        // 单个请求出错会冒泡到这里，此时 tx.error 还没设置：取出错请求自己的 error
        tx.onerror = (event) =>
            reject((event.target as IDBRequest | null)?.error ?? new Error('Legacy read failed'));
        for (let i = 0; i < keys.length; i++) {
            const req = store.get(keys[i]);
            req.onsuccess = () => {
                results[i] = req.result;
            };
        }
    });
}

/** 从 userPerferenceDB 读取指定 key 的值 */
function readPrefValue<T>(db: IDBDatabase, key: string): Promise<T | null> {
    return new Promise((resolve, reject) => {
        if (!db.objectStoreNames.contains(STORE_PREF)) {
            resolve(null);
            return;
        }
        const tx = db.transaction(STORE_PREF, 'readonly');
        const req = tx.objectStore(STORE_PREF).get(key);
        req.onsuccess = () => resolve(req.result?.value ?? null);
        req.onerror = () => reject(req.error);
    });
}

/**
 * 清洗旧版 IMusicItem：移除内部字段、统一 id 为 string。
 * 返回 null 表示该记录无效应跳过。
 */
function sanitizeMusicItem(raw: any): IMusic.IMusicItem | null {
    if (!raw || !raw.platform || raw.id == null || !raw.title) {
        return null;
    }

    // 浅拷贝并移除 Dexie 内部字段
    const { $$ref: _, $$localPath: __, ...item } = raw;

    // 统一 id 为 string
    item.id = String(item.id);

    return item as IMusic.IMusicItem;
}

/** 只接受旧版支持的音质和非空路径，不访问路径指向的文件。 */
function getLegacyDownloadData(
    item: IMusic.IMusicItem,
): IMusic.IMusicItemInternalData['downloadData'] {
    const { path, quality } = (item as any).$?.downloadData ?? {};
    if (typeof path !== 'string' || !path.trim()) return;
    if (quality !== 'low' && quality !== 'standard' && quality !== 'high' && quality !== 'super') {
        return;
    }
    return { path, quality };
}

type LegacyMusicKey = [platform: string, id: string | number];

/** 保留 Dexie 复合键的原始类型；无效引用不能传给 IndexedDB。 */
function readMusicKeys(list: unknown): LegacyMusicKey[] {
    if (!Array.isArray(list)) return [];
    const keys: LegacyMusicKey[] = [];
    for (const ref of list) {
        const { platform, id } = ref ?? {};
        if (typeof platform !== 'string' || !platform.trim()) continue;
        if (
            (typeof id === 'string' && id.trim()) ||
            (typeof id === 'number' && Number.isFinite(id))
        ) {
            keys.push([platform, id]);
        }
    }
    return keys;
}

/** 在写入前读完旧数据，避免把偏好库的临时读取失败误判为没有下载记录。 */
async function readLegacyData(includePreferences = false) {
    const music = await openLegacyDBWithStatus(LEGACY_MUSIC_SHEET_DB);
    if ('absent' in music) return null;
    if ('error' in music) throw music.error;

    let prefDB: IDBDatabase | undefined;
    try {
        const pref = await openLegacyDBWithStatus(LEGACY_USER_PREF_DB);
        if ('error' in pref) throw pref.error;
        if ('db' in pref) prefDB = pref.db;
        const [sheets, downloadedList] = await Promise.all([
            readAllFromStore<any>(music.db, STORE_SHEETS),
            prefDB ? readPrefValue<unknown>(prefDB, 'downloadedList') : null,
        ]);
        const downloadKeys = readMusicKeys(downloadedList);
        const sheetKeys = sheets.map((sheet) => readMusicKeys(sheet.musicList));
        const uniqueKeys = new Map<string, LegacyMusicKey>();
        for (const keys of [downloadKeys, ...sheetKeys]) {
            for (const key of keys) uniqueKeys.set(JSON.stringify(key), key);
        }
        const musicKeys = [...uniqueKeys.values()];
        const rawItems = await bulkGetFromStore<any>(music.db, STORE_MUSIC, musicKeys);
        const musicPool = new Map<string, IMusic.IMusicItem>();
        for (let i = 0; i < rawItems.length; i++) {
            const item = sanitizeMusicItem(rawItems[i]);
            if (item) musicPool.set(JSON.stringify(musicKeys[i]), item);
        }

        const sheetSongs = new Set<string>();
        const backupSheets: IBackupPlaylist[] = sheets.map((sheet, i) => {
            const songs = new Map<string, IMusic.IMusicItem>();
            for (const key of sheetKeys[i]) {
                const item = musicPool.get(JSON.stringify(key));
                if (!item) continue;
                const id = compositeKey(item.platform, item.id);
                if (!songs.has(id)) songs.set(id, item);
                sheetSongs.add(id);
            }
            return {
                id: sheet.id ?? '',
                title: sheet.title ?? '',
                // 旧版歌单按旧 → 新，新版按新 → 旧；先去重，再反转。
                musicList: [...songs.values()].reverse(),
            };
        });

        // 优先按独立下载列表取记录，再补上仅在歌单歌曲中保存的旧下载信息。
        const downloads = new Map<
            string,
            { item: IMusic.IMusicItem; downloadData: NonNullable<IMediaMeta['downloadData']> }
        >();
        for (const item of musicPool.values()) {
            if (typeof item.title !== 'string' || !item.title.trim()) continue;
            const downloadData = getLegacyDownloadData(item);
            const key = compositeKey(item.platform, item.id);
            if (downloadData && !downloads.has(key)) downloads.set(key, { item, downloadData });
        }
        const standaloneCount = [...downloads.keys()].filter((key) => !sheetSongs.has(key)).length;

        const [starredPlaylists, playList, recentlyPlayList] =
            includePreferences && prefDB && (backupSheets.length || downloads.size)
                ? await Promise.all([
                      readPrefValue<IMusic.IPlaylistItem[]>(prefDB, 'starredMusicSheets'),
                      readPrefValue<IMusic.IMusicItem[]>(prefDB, 'playList'),
                      readPrefValue<IMusic.IMusicItem[]>(prefDB, 'recentlyPlayList'),
                  ])
                : [];

        return {
            backupSheets,
            downloads: [...downloads.values()],
            sheetSongs,
            songCount: sheetSongs.size + standaloneCount,
            starredPlaylists,
            playList,
            recentlyPlayList,
        };
    } finally {
        prefDB?.close();
        music.db.close();
    }
}

// ─── 执行迁移 ───

/** 导入旧版歌单、下载记录及播放偏好，沿用现有存储入口。 */
export async function executeMigration(): Promise<MigrationResult> {
    // 一旦目标库可能已写入，就不自动重试，避免重复歌单或覆盖用户后续的播放状态。
    let writeStarted = false;
    try {
        if (isMigrationCompleted()) return { success: true, sheetsImported: 0, songsImported: 0 };
        const data = await readLegacyData(true);
        if (!data) return { success: true, sheetsImported: 0, songsImported: 0 };
        const {
            backupSheets,
            downloads,
            sheetSongs,
            starredPlaylists,
            playList,
            recentlyPlayList,
        } = data;
        let totalSongs = backupSheets.reduce((sum, sheet) => sum + sheet.musicList.length, 0);

        // 延迟导入避免循环依赖。
        const { default: backup } = await import('@infra/backup/renderer');
        const { default: mediaMeta } = await import('@infra/mediaMeta/renderer');
        const { default: downloadManager } = await import('@infra/downloadManager/renderer');
        const { default: playlistManager, playQueueBridge } =
            await import('@infra/playlist/renderer');
        const { default: fsUtil } = await import('@infra/fsUtil/renderer');

        // ── 通过临时文件导入歌单 ──

        if (backupSheets.length > 0) {
            const backupData: IBackupData = {
                version: 1,
                createdAt: Date.now(),
                musicSheets: backupSheets,
            };

            const tempPath = `${globalContext.appPath.temp}/legacy_migration_${Date.now()}.json`;

            try {
                await fsUtil.writeFile(tempPath, JSON.stringify(backupData), {
                    encoding: 'utf-8',
                });
                // 临时文件已写好，从这里开始可能已写入部分歌单：失败也不再重试
                writeStarted = true;
                const restored = await backup.restoreFromFile(tempPath, 'append');
                if (!restored.success) {
                    throw new Error(restored.error ?? 'Failed to restore legacy playlists');
                }
            } finally {
                // 无论成功失败均删除临时文件
                try {
                    await fsUtil.rimraf(tempPath);
                } catch {
                    // 忽略清理失败
                }
            }
        }

        // ── 恢复下载信息 ──
        // 加入下载歌单会更新共享歌曲表，优先使用当前库里的歌曲信息。
        const existingItems = downloads.length
            ? await playlistManager.getRawMusicItems(
                  downloads.map(({ item }) => ({ platform: item.platform, id: item.id })),
              )
            : [];
        const existingByKey = new Map(
            existingItems.map((item) => [compositeKey(item.platform, item.id), item]),
        );
        const restoredDownloads: IMusic.IMusicItem[] = [];
        let downloadError: Error | undefined;
        for (const { item, downloadData } of downloads) {
            try {
                if (!downloadManager.isDownloaded(item)) {
                    writeStarted = true;
                    await mediaMeta.setMeta(item.platform, item.id, { downloadData });
                }
                restoredDownloads.push(
                    existingByKey.get(compositeKey(item.platform, item.id)) ?? item,
                );
            } catch (e) {
                // 单条元数据失败时跳过，不阻断其他下载或播放队列。
                console.error('[LegacyMigration] Failed to restore download data:', e);
                downloadError ??= e instanceof Error ? e : new Error(String(e));
            }
        }

        if (restoredDownloads.length > 0) {
            downloadError = undefined;
            try {
                writeStarted = true;
                const { truncated } = await playlistManager.addMusicToPlaylist(
                    restoredDownloads,
                    DOWNLOADED_PLAYLIST_ID,
                );
                await downloadManager.refreshDownloaded();
                const accepted = restoredDownloads.slice(0, restoredDownloads.length - truncated);
                totalSongs += accepted.filter(
                    (item) => !sheetSongs.has(compositeKey(item.platform, item.id)),
                ).length;
                if (truncated > 0) downloadError = new Error('Downloaded playlist is full');
            } catch (e) {
                downloadError = e instanceof Error ? e : new Error(String(e));
            }
        }

        // ── 迁移星标歌单、播放队列、最近播放 ──
        if (Array.isArray(starredPlaylists)) {
            for (const sheet of starredPlaylists) {
                if (!sheet?.platform || sheet.id == null) continue;
                try {
                    writeStarted = true;
                    await playlistManager.starPlaylist({ ...sheet, id: String(sheet.id) });
                } catch {
                    // 单条失败不中断。
                }
            }
        }

        if (Array.isArray(playList)) {
            const cleanedPlayList = playList.map(sanitizeMusicItem).filter(Boolean);
            if (cleanedPlayList.length > 0) {
                writeStarted = true;
                await playQueueBridge.set(cleanedPlayList);
            }
        }
        if (Array.isArray(recentlyPlayList)) {
            const cleanedRecent = recentlyPlayList.map(sanitizeMusicItem).filter(Boolean);
            if (cleanedRecent.length > 0) {
                writeStarted = true;
                await asyncKV.set('recentlyPlayed', cleanedRecent);
            }
        }

        if (downloadError) throw downloadError;
        return {
            success: true,
            sheetsImported: backupSheets.length,
            songsImported: totalSongs,
        };
    } catch (e) {
        return {
            success: false,
            retryable: !writeStarted,
            sheetsImported: 0,
            songsImported: 0,
            error: e instanceof Error ? e.message : String(e),
        };
    }
}

// ─── 修正 1.0.0 迁移的歌单顺序 ───

/**
 * 1.0.0 迁移时歌单按旧版顺序（旧 → 新）追加，和新版的新 → 旧相反。
 * 以仍保留的旧版 musicSheetDB 为依据，把能对应上的歌单交给主进程修正：
 * 只动迁移时导入的那批行，且仅当它们的相对顺序和旧版完全一致（用户没手动排过）。
 *
 * @returns 是否全部处理完（旧数据或某个歌单读写失败时返回 false，下次启动再试；修正可重复执行）
 */
export async function fixMigratedPlaylistOrder(): Promise<boolean> {
    const { default: playlistManager } = await import('@infra/playlist/renderer');
    const { fixLegacyOrder, matchLegacySheets } =
        await import('@infra/playlist/renderer/legacyOrderFix');

    const opened = await openLegacyDBWithStatus(LEGACY_MUSIC_SHEET_DB);
    // 没有旧数据：没有需要修正的歌单
    if ('absent' in opened) return true;
    if ('error' in opened) {
        console.error('[LegacyMigration] Failed to open legacy DB:', opened.error);
        return false;
    }

    let legacySheets: any[];
    try {
        legacySheets = await readAllFromStore<any>(opened.db, STORE_SHEETS);
    } catch (e) {
        console.error('[LegacyMigration] Failed to read legacy sheets:', e);
        return false;
    } finally {
        opened.db.close();
    }

    const matches = matchLegacySheets(
        legacySheets,
        playlistManager.getAllPlaylists(),
        DEFAULT_FAVORITE_PLAYLIST_ID,
    );
    const entries = [...matches].map(([playlistId, sheet]) => ({
        playlistId,
        legacyKeys: (sheet.musicList ?? [])
            .filter((ref: any) => ref?.platform != null && ref?.id != null)
            .map((ref: any) => ({ platform: String(ref.platform), id: String(ref.id) })),
    }));
    if (!entries.length) return true;
    try {
        await fixLegacyOrder(entries);
        return true;
    } catch (e) {
        console.error('[LegacyMigration] Failed to fix playlist order:', e);
        return false;
    }
}

// ─── 入口 ───

/**
 * 启动后检测旧版数据并弹窗引导迁移。
 * 由 postBootstrap 调用，不阻塞 UI。
 */
export async function checkLegacyMigration(): Promise<void> {
    // 已完成过迁移（无论选择导入或跳过），不再检测；1.0.0 迁移的歌单顺序修正一次
    if (isMigrationCompleted()) {
        await fixOrderOnce(fixMigratedPlaylistOrder);
        return;
    }

    try {
        const result = await detectLegacyData();
        if (!result) {
            // 无旧数据，静默标记完成
            markMigrationCompleted();
            return;
        }

        // 弹窗让用户确认
        showModal('LegacyMigrationModal', { detectResult: result });
    } catch (e) {
        console.error('[LegacyMigration] Detection failed:', e);
    }
}
