import { LOCAL_PLUGIN_NAME } from '@common/constant';
import { buildDownloadFileName, mediaUrlExt } from '@infra/downloadManager/common/fileName';
import type { IAppConfig } from '@appTypes/infra/appConfig';
import type { IGetMediaSourceResult } from '@appTypes/infra/pluginManager';

/** 用已解析的音源推断后缀，依次匹配旧曲库和当前下载模板，未命中则沿用原音源。 */
export async function preferWebDAVSource(
    item: IMusic.IMusicItem,
    quality: IMusic.IQualityKey,
    source: IGetMediaSourceResult | null,
    config: IAppConfig,
): Promise<IGetMediaSourceResult | null> {
    const base = config['webdav.url'];
    if (
        !config['webdav.enabled'] ||
        !base ||
        item.platform === LOCAL_PLUGIN_NAME ||
        source?.url?.startsWith('file:')
    ) {
        return source;
    }

    try {
        const legacyName = `${item.title}-${item.artist}`.replace(/[/|\\?*"<>:]/g, '_');
        const currentName = buildDownloadFileName(item, config['download.fileNameTemplate']);
        const ext = mediaUrlExt(source?.url) ?? '.mp3';
        const savedExt = ext.toLowerCase() === '.m4s' ? '.mp4' : ext;
        const candidates = new Set([
            legacyName + ext,
            legacyName + savedExt,
            currentName + savedExt,
        ]);
        const url = new URL(base);
        const directory = url.pathname.replace(/\/+$/, '');
        // 多个候选共用一次超时，服务器离线时及时回退。
        const signal = AbortSignal.timeout(2000);
        for (const fileName of candidates) {
            url.pathname = `${directory}/${encodeURIComponent(fileName)}`;
            const response = await fetch(url.href, { method: 'HEAD', signal });
            if (response.ok) return { url: url.href, quality: source?.quality ?? quality };
        }
    } catch {
        // 地址不可用或请求超时，保留原有的插件与换源流程。
    }
    return source;
}
