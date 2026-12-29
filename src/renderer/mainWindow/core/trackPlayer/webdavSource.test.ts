import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LOCAL_PLUGIN_NAME } from '@common/constant';
import { buildDownloadFileName } from '@infra/downloadManager/common/fileName';
import { FILE_NAME_TEMPLATES } from '@infra/downloadManager/common/constant';
import { preferWebDAVSource, WebDAVSource } from './webdavSource';

const item = { id: '1', platform: 'test', title: '曲#1/2', artist: 'A%' };
const source = { url: 'https://plugin.invalid/a.m4s?sign=b.mp3', quality: 'standard' } as const;
const config = { 'webdav.enabled': true, 'webdav.url': 'https://dav.invalid/music/' };

describe('WebDAV 播放优先级', () => {
    it('兼容旧文件名和当前模板，只按路径解析后缀并对文件名编码', async (t) => {
        const requests: string[] = [];
        const paths = ['曲#1_2-A%.m4s', '曲#1_2-A%.mp4', 'A% - 曲#1_2.mp4'].map(
            (name) => config['webdav.url'] + encodeURIComponent(name),
        );
        t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
            assert.equal(options.method, 'HEAD');
            requests.push(url);
            return { ok: url === paths[2] };
        });
        const result = await preferWebDAVSource(item, 'high', source, config);
        assert.deepEqual(requests.slice(0, 3), paths);
        assert.ok(result instanceof WebDAVSource);
        assert.equal(result.url, paths[2]);
        assert.equal(result.quality, 'standard');
        assert.equal(await result.original, source);
    });

    it('实际文件后缀可与链接不同，旧版无空格模板按相同规则生成文件名', async (t) => {
        const saved = ['曲#1_2-A%.m4s', 'A% - 曲#1_2.m4a', 'A% - 曲#1_2.m4s'];
        let target: string;
        t.mock.method(globalThis, 'fetch', async (url: string) => ({ ok: url === target }));
        for (const name of saved) {
            target = config['webdav.url'] + encodeURIComponent(name);
            const mp4 = { ...source, url: 'https://plugin.invalid/audio.mp4' };
            const result = await preferWebDAVSource(item, 'standard', mp4, config);
            assert.equal(result?.url, target);
        }
        const legacy = { ...config, 'download.fileNameTemplate': '{title}-{artist}' };
        target = config['webdav.url'] + encodeURIComponent('A% - 曲#1_2.mp4');
        const previous = await preferWebDAVSource(item, 'standard', source, legacy);
        assert.equal(previous?.url, target);
        assert.ok(FILE_NAME_TEMPLATES.includes('{title}-{artist}'));
        assert.equal(buildDownloadFileName(item, '{title}-{artist}'), '曲#1_2-A%');
    });

    it('插件超慢、失败或没有结果时也能独立查到曲库，原请求仍可供回退', async (t) => {
        const url = config['webdav.url'] + encodeURIComponent('曲#1_2-A%.mp4');
        t.mock.method(globalThis, 'fetch', async (href: string) => ({ ok: href === url }));
        let finish: (value: typeof source) => void;
        const pending = new Promise<typeof source>((resolve) => (finish = resolve));
        const found = await preferWebDAVSource(item, 'high', pending, config);
        assert.ok(found instanceof WebDAVSource);
        assert.equal(found.url, url);
        finish(source);
        assert.equal(await found.original, source);
        for (const own of [Promise.reject(new Error('offline')), null]) {
            const result = await preferWebDAVSource(item, 'high', own, config);
            assert.ok(result instanceof WebDAVSource);
            assert.equal(await result.original, null);
        }
    });

    it('未命中不重复探测；保留原插件结果和解析错误', async (t) => {
        const paths = new Set<string>();
        const probe = t.mock.method(globalThis, 'fetch', async (url: string) => {
            paths.add(url);
            return { ok: false };
        });
        const legacy = { ...config, 'download.fileNameTemplate': '{title}-{artist}' };
        assert.equal(await preferWebDAVSource(item, 'high', source, legacy), source);
        assert.equal(probe.mock.callCount(), paths.size);
        await assert.rejects(
            preferWebDAVSource(item, 'high', Promise.reject(new Error('failed')), config),
            /failed/,
        );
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
