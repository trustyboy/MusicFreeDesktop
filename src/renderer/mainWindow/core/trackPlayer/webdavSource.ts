import { LOCAL_PLUGIN_NAME } from '@common/constant';
import delay from '@common/delay';
import { buildDownloadFileName, mediaUrlExt } from '@infra/downloadManager/common/fileName';
import type { IAppConfig } from '@appTypes/infra/appConfig';
import type { IGetMediaSourceResult } from '@appTypes/infra/pluginManager';

/** 仅在播放器内保留原音源。WebDAV 可以先命中，播放失败时复用同一次插件解析。 */
export class WebDAVSource implements IGetMediaSourceResult {
    constructor(
        readonly url: string,
        readonly quality: IMusic.IQualityKey,
        readonly original: Promise<IGetMediaSourceResult | null>,
    ) {}
}

/** 保留旧曲库的精确命名；新版按内容识别格式，实际后缀可能与链接不同。 */
function candidateNames(item: IMusic.IMusicItem, template?: string, sourceUrl?: string): string[] {
    const legacy = `${item.title}-${item.artist}`.replace(/[/|\\?*"<>:]/g, '_');
    const current = buildDownloadFileName(item, template);
    const ext = mediaUrlExt(sourceUrl) ?? '.mp3';
    const saved = ext.toLowerCase() === '.m4s' ? '.mp4' : ext;
    const names = new Set([legacy + ext, legacy + saved, current + saved, current + ext]);
    // 切换下载模板后，曲库仍可能保留用新版默认模板下载的文件。
    const stems = new Set([legacy, current, buildDownloadFileName(item)]);
    for (const suffix of [saved, ext, ext.toLowerCase(), '.mp4', '.m4s', '.m4a', '.mp3', '.flac']) {
        for (const stem of stems) names.add(stem + suffix);
    }
    return [...names];
}

/** 先单独探测首选文件，未命中再分批查找。所有候选共用两秒，按候选顺序取结果。 */
async function findWebDAVFile(base: string, names: string[]): Promise<string | undefined> {
    const url = new URL(base);
    const directory = url.pathname.replace(/\/+$/, '');
    const signal = AbortSignal.timeout(2000);
    const probe = async (name: string) => {
        url.pathname = `${directory}/${encodeURIComponent(name)}`;
        const href = url.href;
        const response = await fetch(href, { method: 'HEAD', signal });
        return response.ok ? href : undefined;
    };
    const first = await probe(names[0]);
    if (first) return first;
    for (let i = 1; i < names.length; i += 3) {
        const results = await Promise.allSettled(names.slice(i, i + 3).map(probe));
        for (const result of results) {
            if (result.status === 'fulfilled' && result.value) return result.value;
        }
        if (signal.aborted || results.every((result) => result.status === 'rejected')) break;
    }
}

/** 快速解析时优先使用插件给的后缀；插件慢、抛错或没有音源时仍能独立查找曲库。 */
export async function preferWebDAVSource(
    item: IMusic.IMusicItem,
    quality: IMusic.IQualityKey,
    source: Promise<IGetMediaSourceResult | null> | IGetMediaSourceResult | null,
    config: IAppConfig,
): Promise<IGetMediaSourceResult | null> {
    const base = config['webdav.url'];
    if (!config['webdav.enabled'] || !base || item.platform === LOCAL_PLUGIN_NAME) return source;

    const original = Promise.resolve(source).catch((): null => null);
    const hint = await Promise.race([original, delay(150).then((): null => null)]);
    const sourceUrl =
        hint?.url ?? item.source?.[quality]?.url ?? item.qualities?.[quality]?.url ?? item.url;
    if (sourceUrl?.startsWith('file:')) return source;

    try {
        const names = candidateNames(item, config['download.fileNameTemplate'], sourceUrl);
        const url = await findWebDAVFile(base, names);
        if (url) return new WebDAVSource(url, hint?.quality ?? quality, original);
    } catch {
        // 地址不可用或请求超时，保留原有的插件与换源流程。
    }
    return source;
}
