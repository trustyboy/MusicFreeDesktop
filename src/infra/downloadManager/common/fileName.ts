import sanitizeFileName from '@common/sanitizeFileName';
import { FILE_NAME_TEMPLATES } from './constant';

/** 下载和 WebDAV 查找使用同一个文件名模板，扩展名单独确定。 */
export function buildDownloadFileName(musicItem: IMusic.IMusicItem, template?: string): string {
    const fields: Record<string, string> = {
        title: musicItem.title || 'Unknown',
        artist: musicItem.artist || 'Unknown',
        album: musicItem.album || 'Unknown',
    };
    const name = (template || FILE_NAME_TEMPLATES[0]).replace(
        /\{(title|artist|album)\}/g,
        (_, key) => fields[key],
    );
    return sanitizeFileName(name, 170);
}

/** 只取路径最后一段的后缀，避免签名参数和片段中的点号混入文件名。 */
export function mediaUrlExt(url?: string): string | undefined {
    return url?.split(/[?#]/, 1)[0].match(/\.[^./]+$/)?.[0];
}
