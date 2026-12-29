import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LOCAL_PLUGIN_NAME } from '@common/constant';
import { preferWebDAVSource } from './webdavSource';

const item = { id: '1', platform: 'test', title: '曲#1/2', artist: 'A%' };
const source = { url: 'https://plugin.invalid/a.m4s?sign=b.mp3', quality: 'standard' } as const;
const config = { 'webdav.enabled': true, 'webdav.url': 'https://dav.invalid/music/' };

describe('WebDAV 播放优先级', () => {
    it('兼容旧文件名和当前模板，只按路径解析后缀并对文件名编码', async (t) => {
        const requests: string[] = [];
        t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
            requests.push(`${options.method} ${url}`);
            return { ok: requests.length === 3 };
        });
        const result = await preferWebDAVSource(item, 'high', source, config);
        const paths = ['曲#1_2-A%.m4s', '曲#1_2-A%.mp4', 'A% - 曲#1_2.mp4'].map(
            (name) => config['webdav.url'] + encodeURIComponent(name),
        );
        assert.deepEqual(
            requests,
            paths.map((url) => `HEAD ${url}`),
        );
        assert.deepEqual(result, { url: paths[2], quality: 'standard' });
    });

    it('服务不可用时沿用原音源，关闭或播放本地歌曲时跳过请求', async (t) => {
        const probe = t.mock.method(globalThis, 'fetch', async () => {
            throw new Error('offline');
        });
        assert.equal(await preferWebDAVSource(item, 'standard', source, config), source);
        const disabled = { ...config, 'webdav.enabled': false };
        assert.equal(await preferWebDAVSource(item, 'standard', source, disabled), source);
        const local = { ...item, platform: LOCAL_PLUGIN_NAME };
        assert.equal(await preferWebDAVSource(local, 'standard', source, config), source);
        assert.equal(probe.mock.callCount(), 1);
    });
});
