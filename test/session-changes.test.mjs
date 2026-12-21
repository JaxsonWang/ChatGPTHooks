import test from 'node:test';
import assert from 'node:assert/strict';
import { readSessionHistory, summarizeSession } from '../src/renderer/session-changes.mjs';

test('会话汇总读取所有历史页和轮内分页，过滤失败补丁，增量更新覆盖进行中的轮次', async () => {
  const patch = (path, status = 'completed') => ({ type: 'fileChange', status, changes: [{ path }] });
  const current = { id: 'new', status: 'inProgress', itemsView: 'full', items: [patch('live')] };
  const earlier = { id: 'old', status: 'completed', itemsView: 'partial', items: [patch('partial')] };
  let pageReads = 0;
  const manager = {
    async listThreadTurns(id, { cursor, sortDirection }) {
      assert.equal(id, 'thread');
      assert.equal(sortDirection, 'desc');
      pageReads++;
      return { response: cursor == null
        ? { data: [current, earlier], nextCursor: 'older' }
        : { data: [earlier, { id: 'first', status: 'completed', itemsView: 'full', items: [patch('first')] }] } };
    },
    async listThreadItems(id, turnId, { cursor, sortDirection }) {
      assert.equal(turnId, 'old');
      assert.equal(sortDirection, 'asc');
      return cursor == null
        ? { items: [{ type: 'commandExecution', cwd: '/work' }, patch('failed', 'failed')], nextCursor: 'more' }
        : { items: [patch('second'), patch('declined', 'declined')] };
    },
  };
  const original = await readSessionHistory(manager, 'thread');
  assert.deepEqual(original.map(turn => turn.id), ['first', 'old', 'new']);
  assert.deepEqual(original[1].patches, [{ cwd: '/work', changes: [{ path: 'second' }] }]);
  current.status = 'completed';
  current.items = [patch('final')];
  const updated = await readSessionHistory(manager, 'thread', original);
  assert.equal(pageReads, 3);
  assert.deepEqual(updated.flatMap(turn => turn.patches.map(p => p.changes[0].path)), ['first', 'second', 'final']);
});

test('重复的历史游标不能把不完整的结果作为全会话汇总发布', async () => {
  const manager = { async listThreadTurns() { return { response: { data: [], nextCursor: 'again' } }; } };
  await assert.rejects(readSessionHistory(manager, 'thread'), /游标重复/);
});

test('会话按路径跨轮去重、按轮合并补丁，保留实际轮号和无法预览的文件', () => {
  const patch = (path, change) => ({ changes: { [path]: change } });
  const native = {
    convert: changes => changes,
    merge: batches => batches.map(batch => Object.values(batch.changes)[0].value).join(''),
    parse: text => text === 'large' ? [] : [{ additions: Number(text), deletions: 1 }],
  };
  const summary = summarizeSession([
    { patches: [patch('a', { value: '1' }), patch('/work/a', { value: '2' })] },
    { patches: [] },
    { patches: [patch('a', { value: '3' }), patch('/other/a', { value: '5' }), patch('b', { value: 'large' })] },
  ], '/work', native);
  assert.deepEqual(summary.rounds, [1, 3]);
  assert.deepEqual(summary.files.map(file => file.path), ['/work/a', '/other/a', '/work/b']);
  assert.deepEqual(summary.files[0].entries.map(entry => entry.additions), [12, 3]);
  assert.equal(summary.additions, 20);
  assert.equal(summary.deletions, 3);
  assert.equal(summary.files[2].entries[0].parts.length, 0);
});
