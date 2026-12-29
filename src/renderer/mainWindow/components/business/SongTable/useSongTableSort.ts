/**
 * SongTable 的列排序状态：点列标题切换，传入 sortStorageKey 时持久化（key 变化时换成对应的状态，
 * 如同一个表格切换歌单）。
 *
 * # 列（index）按歌单里的顺序：升序就是原有顺序，只在「倒序」和「不排序」之间切换；
 * 按 # 倒序时序号从大到小，仍是歌在歌单里的位置。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { syncKV } from '@renderer/common/kvStore';

/** 可排序的列 key（index 按歌单里的顺序） */
export type SortableColumn = 'index' | 'title' | 'artist' | 'album' | 'duration';

/** 排序方向 */
export type SortDirection = 'asc' | 'desc';

/** 持久化排序状态用的 syncKV key */
export type SongTableSortStorageKey =
    'localMusic.sort' | 'downloads.sort' | `playlist.sort.${string}`;

const SORTABLE_COLUMNS: readonly SortableColumn[] = [
    'index',
    'title',
    'artist',
    'album',
    'duration',
];

/** 读取持久化的排序状态，列名不合法时视为未排序 */
function readSortState(key?: SongTableSortStorageKey): {
    column: SortableColumn | null;
    direction: SortDirection;
} {
    const saved = key ? syncKV.get(key) : null;
    const direction = saved?.direction === 'desc' ? 'desc' : 'asc';
    const column = SORTABLE_COLUMNS.find((c) => c === saved?.column) ?? null;
    // # 列只有倒序一种排序状态
    if (column === 'index' && direction !== 'desc') return { column: null, direction: 'asc' };
    return { column, direction };
}

/** 读取与切换表格排序，并返回同一顺序的显示数据。 */
export function useSongTableSort<T extends IMusic.IMusicItemBase>(
    sortStorageKey: SongTableSortStorageKey | undefined,
    enableSort: boolean,
    data: T[],
    language: string,
) {
    // 记下所属的 key：同一个表格切换歌单时换成对应歌单的状态
    const [sortState, setSortState] = useState<{
        key: SongTableSortStorageKey | undefined;
        column: SortableColumn | null;
        direction: SortDirection;
    }>(() => ({ key: sortStorageKey, ...readSortState(sortStorageKey) }));
    if (sortState.key !== sortStorageKey) {
        setSortState({ key: sortStorageKey, ...readSortState(sortStorageKey) });
    }
    useEffect(() => {
        if (sortStorageKey && sortState.key === sortStorageKey) {
            syncKV.set(sortStorageKey, {
                column: sortState.column,
                direction: sortState.direction,
            });
        }
    }, [sortStorageKey, sortState]);

    const handleHeaderClick = useCallback((colId: string) => {
        const col = colId as SortableColumn;
        setSortState((prev) => {
            // # 列：升序就是原有顺序，只在「倒序」和「不排序」之间切换
            if (col === 'index') {
                return prev.column === 'index' && prev.direction === 'desc'
                    ? { ...prev, column: null, direction: 'asc' }
                    : { ...prev, column: col, direction: 'desc' };
            }
            if (prev.column !== col) {
                return { ...prev, column: col, direction: 'asc' };
            }
            if (prev.direction === 'asc') {
                return { ...prev, column: col, direction: 'desc' };
            }
            // desc → 无排序
            return { ...prev, column: null, direction: 'asc' };
        });
    }, []);

    const sortColumn = sortState.column;
    const sortDirection = sortState.direction;
    // # 列显示歌在歌单里的序号：按 # 降序时从大到小
    const indexDescending = enableSort && sortColumn === 'index' && sortDirection === 'desc';
    const indexLabel = indexDescending
        ? (index: number) => data.length - index
        : (index: number) => index + 1;

    // ── 排序比较器（缓存 Intl.Collator） ──
    const collator = useMemo(
        () => new Intl.Collator(language, { sensitivity: 'base' }),
        [language],
    );

    // ── 排序后数据 ──
    const sortedData = useMemo(() => {
        if (!enableSort || !sortColumn) return data;
        // # 列：升序即歌单原有顺序，降序整体倒过来
        if (sortColumn === 'index') {
            return sortDirection === 'asc' ? data : [...data].reverse();
        }

        const dir = sortDirection === 'asc' ? 1 : -1;

        return [...data].sort((a, b) => {
            let result: number;
            switch (sortColumn) {
                case 'title':
                    result = collator.compare(a.title ?? '', b.title ?? '');
                    break;
                case 'artist': {
                    const aVal = a.artist ?? '';
                    const bVal = b.artist ?? '';
                    // 空值置底（不受排序方向影响）
                    if (!aVal && bVal) return 1;
                    if (aVal && !bVal) return -1;
                    result = collator.compare(aVal, bVal);
                    break;
                }
                case 'album': {
                    const aVal = a.album ?? '';
                    const bVal = b.album ?? '';
                    if (!aVal && bVal) return 1;
                    if (aVal && !bVal) return -1;
                    result = collator.compare(aVal, bVal);
                    break;
                }
                case 'duration': {
                    const aDur = a.duration ?? 0;
                    const bDur = b.duration ?? 0;
                    // 0/null 置底
                    if (!aDur && bDur) return 1;
                    if (aDur && !bDur) return -1;
                    result = aDur - bDur;
                    break;
                }
                default:
                    result = 0;
            }
            return result * dir;
        });
    }, [data, enableSort, sortColumn, sortDirection, collator]);

    return { sortColumn, sortDirection, handleHeaderClick, indexLabel, sortedData };
}
