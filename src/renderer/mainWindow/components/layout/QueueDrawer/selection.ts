export interface QueueSelection {
    keys: ReadonlySet<string>;
    anchor: string | null;
}

export const emptyQueueSelection: QueueSelection = { keys: new Set(), anchor: null };

/** 范围按队列当前顺序计算，不依赖虚拟列表已渲染的行。 */
export function selectQueueItem(
    selection: QueueSelection,
    queueKeys: readonly string[],
    index: number,
    toggle: boolean,
    range: boolean,
): QueueSelection {
    const key = queueKeys[index];
    const anchorIndex =
        range && selection.anchor !== null ? queueKeys.indexOf(selection.anchor) : -1;
    const keys = toggle ? new Set(selection.keys) : new Set<string>();

    if (anchorIndex !== -1) {
        const start = Math.min(anchorIndex, index);
        const end = Math.max(anchorIndex, index);
        for (let i = start; i <= end; i++) {
            keys.add(queueKeys[i]);
        }
        return { keys, anchor: selection.anchor };
    }

    if (!toggle || !keys.delete(key)) keys.add(key);
    return { keys, anchor: key };
}

/** 已移除的歌曲不能在重新加入队列时自动恢复选中。 */
export function pruneQueueSelection(
    selection: QueueSelection,
    queueKeys: readonly string[],
): QueueSelection {
    if (selection.keys.size === 0 && selection.anchor === null) return selection;

    const available = new Set(queueKeys);
    const keys = new Set([...selection.keys].filter((key) => available.has(key)));
    const anchor =
        selection.anchor !== null && available.has(selection.anchor) ? selection.anchor : null;
    return keys.size === selection.keys.size && anchor === selection.anchor
        ? selection
        : { keys, anchor };
}
