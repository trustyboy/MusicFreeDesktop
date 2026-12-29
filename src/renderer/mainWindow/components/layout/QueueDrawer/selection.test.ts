import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyQueueSelection, pruneQueueSelection, selectQueueItem } from './selection';

const queue = ['a', 'b', 'c', 'd', 'e'];

test('普通点击替换选区，Ctrl 或 Command 点击切换单项', () => {
    const single = selectQueueItem(emptyQueueSelection, queue, 1, false, false);
    const multiple = selectQueueItem(single, queue, 3, true, false);
    assert.deepEqual([...multiple.keys], ['b', 'd']);

    const toggled = selectQueueItem(multiple, queue, 1, true, false);
    assert.deepEqual([...toggled.keys], ['d']);
    assert.deepEqual([...selectQueueItem(toggled, queue, 2, false, false).keys], ['c']);
});

test('Shift 按队列当前顺序选范围，Ctrl+Shift 追加并保留锚点', () => {
    const single = selectQueueItem(emptyQueueSelection, queue, 0, false, false);
    const multiple = selectQueueItem(single, queue, 4, true, false);
    const reordered = ['b', 'a', 'c', 'e', 'd'];
    const added = selectQueueItem(multiple, reordered, 4, true, true);
    assert.deepEqual([...added.keys], ['a', 'e', 'd']);
    assert.equal(added.anchor, 'e');

    const replaced = selectQueueItem(added, reordered, 2, false, true);
    assert.deepEqual([...replaced.keys], ['c', 'e']);
    assert.equal(replaced.anchor, 'e');
});

test('移除歌曲后清理选区和锚点，重新加入不会恢复旧选区', () => {
    const single = selectQueueItem(emptyQueueSelection, queue, 1, false, false);
    const multiple = selectQueueItem(single, queue, 3, true, false);
    const pruned = pruneQueueSelection(multiple, ['a', 'b', 'c']);
    assert.deepEqual([...pruned.keys], ['b']);
    assert.equal(pruned.anchor, null);
    assert.equal(pruneQueueSelection(pruned, queue), pruned);
    assert.deepEqual([...selectQueueItem(pruned, queue, 4, false, true).keys], ['e']);
});
