// ============================================================================
// QueueDrawer — 播放队列抽屉
// ============================================================================
//
// 布局组件，从右侧滑入，展示当前播放队列。
// 使用 react-virtuoso 虚拟化列表以支持上万首歌曲。
// 打开时自动滚动到正在播放的歌曲。
//
// 状态驱动: jotai atom (queueDrawerState.ts)
// 基础组件: ui/Drawer (提供面板框架、动画、遮罩、键盘关闭)

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai/react';
import { Virtuoso } from 'react-virtuoso';
import { X, Play, ListMusic, Ellipsis } from 'lucide-react';
import { cn } from '@common/cn';
import { compositeKey, isSameMedia } from '@common/mediaKey';
import { sourceLabel } from '@common/sourceLabel';
import type { IMusicItemSlim } from '@appTypes/infra/playlist';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { useCurrentMusic, useMusicQueue } from '@renderer/mainWindow/core/trackPlayer/hooks';
import Drawer from '../../ui/Drawer';
import { queueDrawerOpenAtom, closeQueueDrawer } from './queueDrawerState';
import { fullscreenPlayerOpenAtom } from '../FullscreenPlayer/fullscreenPlayerState';
import './index.scss';
import { showContextMenu } from '../../ui/ContextMenu/contextMenuManager';
import type { ContextMenuPosition } from '../../ui/ContextMenu';
import { emptyQueueSelection, pruneQueueSelection, selectQueueItem } from './selection';
import { PLAY_QUEUE_PLAYLIST_ID } from '@infra/playlist/common/constant';

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const ITEM_HEIGHT = 48;

// ────────────────────────────────────────────────────────────────────────────
// QueueItemRow (memoized)
// ────────────────────────────────────────────────────────────────────────────

interface QueueItemRowProps {
    item: IMusicItemSlim;
    index: number;
    isActive: boolean;
    isSelected: boolean;
    onSelect: (index: number, toggle: boolean, range: boolean) => void;
    onPlay: (index: number) => void;
    onRemove: (item: IMusicItemSlim) => void;
    onContextMenu: (item: IMusicItemSlim, e: React.MouseEvent) => void;
}

const QueueItemRow = React.memo(function QueueItemRow({
    item,
    index,
    isActive,
    isSelected,
    onSelect,
    onPlay,
    onRemove,
    onContextMenu,
}: QueueItemRowProps) {
    const { t } = useTranslation();
    const handleClick = useCallback(
        (e: React.MouseEvent) => onSelect(index, e.ctrlKey || e.metaKey, e.shiftKey),
        [onSelect, index],
    );

    const handleDoubleClick = useCallback(
        (e: React.MouseEvent) => {
            if (!e.ctrlKey && !e.metaKey && !e.shiftKey) onPlay(index);
        },
        [onPlay, index],
    );

    const handleContextMenu = useCallback(
        (e: React.MouseEvent) => {
            e.preventDefault();
            onContextMenu(item, e);
        },
        [onContextMenu, item],
    );

    const handleRemoveClick = useCallback(
        (e: React.MouseEvent) => {
            e.stopPropagation();
            onRemove(item);
        },
        [onRemove, item],
    );

    const handleKeyDown = useCallback(
        (e: React.KeyboardEvent) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onPlay(index);
            }
            if (e.key === 'Delete' || e.key === 'Backspace') {
                onRemove(item);
            }
        },
        [onPlay, onRemove, index, item],
    );

    return (
        <div
            className={cn(
                'l-queue-drawer__item',
                isActive && 'is-active',
                isSelected && 'is-selected',
            )}
            style={{ height: ITEM_HEIGHT }}
            onClick={handleClick}
            onDoubleClick={handleDoubleClick}
            onContextMenu={handleContextMenu}
            onKeyDown={handleKeyDown}
            tabIndex={0}
            role="option"
            aria-selected={isSelected}
            aria-current={isActive || undefined}
        >
            {/* Active indicator bar */}
            {isActive && <div className="l-queue-drawer__active-bar" />}

            {/* Index / Equalizer */}
            <div className="l-queue-drawer__item-index">
                {isActive ? (
                    <div className="l-queue-drawer__equalizer">
                        <span className="l-queue-drawer__eq-bar l-queue-drawer__eq-bar--1" />
                        <span className="l-queue-drawer__eq-bar l-queue-drawer__eq-bar--2" />
                        <span className="l-queue-drawer__eq-bar l-queue-drawer__eq-bar--3" />
                    </div>
                ) : (
                    <>
                        <span className="l-queue-drawer__item-num">{index + 1}</span>
                        <Play size={12} className="l-queue-drawer__item-play" />
                    </>
                )}
            </div>

            {/* Track info */}
            <div className="l-queue-drawer__item-info">
                <div className="l-queue-drawer__item-title">{item.title}</div>
                <div className="l-queue-drawer__item-meta">
                    <span className="l-queue-drawer__item-artist">{item.artist}</span>
                    <span className="l-queue-drawer__item-source">
                        {sourceLabel(item.platform, t)}
                    </span>
                </div>
            </div>

            {/* Remove button */}
            <button
                className="l-queue-drawer__item-remove"
                onClick={handleRemoveClick}
                onDoubleClick={(e) => e.stopPropagation()}
                title={t('playback.remove_from_queue')}
                aria-label={t('playback.remove_item', { title: item.title })}
                type="button"
            >
                <X size={12} />
            </button>
        </div>
    );
});

// ────────────────────────────────────────────────────────────────────────────
// Virtuoso 自定义 List 容器（避免裸 div 选择器耐合 Virtuoso 内部 DOM）
// ────────────────────────────────────────────────────────────────────────────

const VirtuosoList = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
    (props, ref) => (
        <div ref={ref} {...props} className={cn(props.className, 'l-queue-drawer__list-inner')} />
    ),
);
VirtuosoList.displayName = 'VirtuosoList';

const virtuosoComponents = { List: VirtuosoList };

// ────────────────────────────────────────────────────────────────────────────
// QueueDrawer
// ────────────────────────────────────────────────────────────────────────────

/**
 * QueueDrawer
 * @layer layout
 *
 * 右侧滑出的播放队列抽屉。
 * - 使用 Virtuoso 虚拟滚动渲染队列列表
 * - 高亮当前播放项并自动滚动到视口
 * - 支持多选、批量操作、单曲移除和清空队列
 */
export default function QueueDrawer() {
    const { t } = useTranslation();
    const open = useAtomValue(queueDrawerOpenAtom);
    // 在播放详情页上打开时盖在详情页上面，底部让出详情页的底栏
    const overFullscreen = useAtomValue(fullscreenPlayerOpenAtom);
    const queue = useMusicQueue();
    const currentMusic = useCurrentMusic();
    const [selection, setSelection] = useState(emptyQueueSelection);
    const queueKeys = useMemo(
        () => queue.map((item) => compositeKey(item.platform, item.id)),
        [queue],
    );
    const selectedItems = useMemo(
        () =>
            selection.keys.size
                ? queue.filter((_, index) => selection.keys.has(queueKeys[index]))
                : [],
        [queue, queueKeys, selection.keys],
    );

    useEffect(() => {
        setSelection((previous) =>
            open ? pruneQueueSelection(previous, queueKeys) : emptyQueueSelection,
        );
    }, [open, queueKeys]);

    // 计算当前播放的索引
    const activeIndex = useMemo(() => {
        if (!currentMusic) return -1;
        return queue.findIndex((item) => isSameMedia(item, currentMusic));
    }, [queue, currentMusic]);

    // Drawer 使用 AnimatePresence，关闭时 Virtuoso 会卸载；
    // 重新打开时 Virtuoso 重新挂载，initialTopMostItemIndex 自然生效。
    const initialTopMostItemIndex = useMemo(
        () => (activeIndex >= 0 ? { index: activeIndex, align: 'center' as const } : 0),
        [activeIndex],
    );

    // ── Handlers ──
    const handleSelect = useCallback(
        (index: number, toggle: boolean, range: boolean) => {
            setSelection((previous) => selectQueueItem(previous, queueKeys, index, toggle, range));
        },
        [queueKeys],
    );

    const handlePlay = useCallback((index: number) => {
        trackPlayer.playIndex(index);
    }, []);

    const handleRemove = useCallback((item: IMusicItemSlim) => {
        trackPlayer.removeMusic(item);
    }, []);

    const showQueueMenu = useCallback(
        (musicItems: IMusicItemSlim | IMusicItemSlim[], position: ContextMenuPosition) => {
            showContextMenu('MusicItemMenu', position, {
                musicItems,
                sheetId: PLAY_QUEUE_PLAYLIST_ID,
            });
        },
        [],
    );

    const handleContextMenu = useCallback(
        (item: IMusicItemSlim, e: React.MouseEvent) => {
            const key = compositeKey(item.platform, item.id);
            const isSelected = selection.keys.has(key);
            // 右键点到选区外时只操作该行，避免误删先前选中的歌曲。
            if (!isSelected) setSelection({ keys: new Set([key]), anchor: key });
            showQueueMenu(isSelected && selectedItems.length > 1 ? selectedItems : item, {
                x: e.clientX,
                y: e.clientY,
            });
        },
        [selection.keys, selectedItems, showQueueMenu],
    );

    const handleSelectionMenu = useCallback(
        (e: React.MouseEvent<HTMLButtonElement>) => {
            const { left, bottom } = e.currentTarget.getBoundingClientRect();
            showQueueMenu(selectedItems, { x: left, y: bottom });
        },
        [selectedItems, showQueueMenu],
    );

    const handleClear = useCallback(() => {
        trackPlayer.reset();
    }, []);

    // ── Virtuoso: itemContent ──
    const itemContent = useCallback(
        (index: number, item: IMusicItemSlim) => (
            <QueueItemRow
                item={item}
                index={index}
                isActive={index === activeIndex}
                isSelected={selection.keys.has(queueKeys[index])}
                onSelect={handleSelect}
                onPlay={handlePlay}
                onRemove={handleRemove}
                onContextMenu={handleContextMenu}
            />
        ),
        [
            activeIndex,
            queueKeys,
            selection.keys,
            handleSelect,
            handlePlay,
            handleRemove,
            handleContextMenu,
        ],
    );

    // ── Header（覆盖 Drawer 默认 header） ──
    const header = useMemo(
        () => (
            <div className="l-queue-drawer__header">
                <div className="l-queue-drawer__header-left">
                    <h3 className="l-queue-drawer__title">{t('playback.queue_title')}</h3>
                    {selectedItems.length > 1 ? (
                        <button
                            className="l-queue-drawer__selection-btn"
                            type="button"
                            aria-haspopup="menu"
                            onClick={handleSelectionMenu}
                        >
                            {t('playlist.selected_count', { count: selectedItems.length })}
                            <Ellipsis size={14} aria-hidden="true" />
                        </button>
                    ) : (
                        queue.length > 0 && (
                            <span className="l-queue-drawer__count">
                                {t('playback.queue_count', { count: queue.length })}
                            </span>
                        )
                    )}
                </div>
                <div className="l-queue-drawer__header-right">
                    {queue.length > 0 && (
                        <button
                            className="l-queue-drawer__clear-btn"
                            onClick={handleClear}
                            type="button"
                        >
                            {t('playback.clear_queue')}
                        </button>
                    )}
                    <button
                        className="l-queue-drawer__close-btn"
                        onClick={closeQueueDrawer}
                        type="button"
                        aria-label={t('playback.close_queue')}
                    >
                        <X size={14} />
                    </button>
                </div>
            </div>
        ),
        [t, queue.length, selectedItems.length, handleClear, handleSelectionMenu],
    );

    return (
        <Drawer
            open={open}
            onClose={closeQueueDrawer}
            closable={false}
            showOverlay={false}
            closeOnClickOutside
            // 详情页上的 Esc 由详情页统一一层层关（右键菜单、弹窗开着时只关它们），抽屉自己不再听
            closeOnEscape={!overFullscreen}
            className={cn('l-queue-drawer', overFullscreen && 'is-over-fullscreen')}
        >
            {/* Custom header — Drawer closable=false, 我们自己画 header */}
            {header}

            {/* Divider */}
            <div className="l-queue-drawer__divider" />

            {/* Body */}
            {queue.length === 0 ? (
                <div className="l-queue-drawer__empty">
                    <ListMusic size={48} strokeWidth={1.5} className="l-queue-drawer__empty-icon" />
                    <div className="l-queue-drawer__empty-title">
                        {t('playback.queue_empty_title')}
                    </div>
                    <div className="l-queue-drawer__empty-desc">
                        {t('playback.queue_empty_desc')}
                    </div>
                </div>
            ) : (
                <Virtuoso
                    data={queue}
                    initialTopMostItemIndex={initialTopMostItemIndex}
                    fixedItemHeight={ITEM_HEIGHT}
                    itemContent={itemContent}
                    components={virtuosoComponents}
                    className="l-queue-drawer__list"
                    role="listbox"
                    aria-multiselectable="true"
                    aria-label={t('playback.queue_list_label')}
                />
            )}
        </Drawer>
    );
}
