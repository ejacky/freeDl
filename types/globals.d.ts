// 经典脚本的全局声明：扩展里各文件通过 importScripts / <script> 共享全局，
// 用这里补齐类型，才能让 tsc 检查出真正的未定义变量。
export {};

declare global {
    /** Service Worker 里由 Chrome 注入 */
    function importScripts(...urls: string[]): void;

    /** shared/protocol.js */
    var FreeDlMsg: Record<string, string>;

    /** shared/keys.js */
    var FreeDlKeys: {
        VIDEOS: string;
        QUEUE: string;
        HISTORY: string;
        THUMBS: string;
        LAST_ERROR: string;
    };

    /** shared/base64.js */
    var FreeDlBase64: {
        bytesToBase64(bytes: Uint8Array): string;
        base64ToBytes(base64: string): Uint8Array;
    };

    /** shared/url.js */
    var FreeDlUrl: {
        RESOLUTION_RE: RegExp;
        resolveUrl(ref: string, base: string): string | null;
        normalizeOrigin(value: string): string;
        resolutionOf(url: string): number;
        resolutionLabel(url: string): string;
    };

    /** shared/media-key.js */
    var FreeDlMedia: {
        looksLikeIdSegment(seg: string): boolean;
        idToken(url: string): string;
        mediaKeyFor(url: string): string;
        normalizeVideoUrl(url: string): string;
        historyKeyFor(url: string): string;
    };

    /** shared/m3u8.js */
    var FreeDlM3u8: {
        isMasterPlaylist(content: string): boolean;
        parseKeyLine(line: string, baseUrl: string): { uri: string; ivHex: string | null } | null;
        padIvHex(hex: string): string;
        ivFromSequence(seq: number): string;
        parseM3U8(content: string, baseUrl: string): Array<{
            url: string;
            isInit: boolean;
            keyUri?: string | null;
            ivHex?: string | null;
            keyBase64?: string | null;
            isMaster?: boolean;
        }>;
        resolveMasterPlaylist(content: string, baseUrl: string): string | null;
        formatDuration(sec: number): string;
        parseDurationSeconds(lines: string[]): number;
        collectVariantUrls(lines: string[], base: string): string[];
        collectAudioUrls(lines: string[], base: string): string[];
        detectAudioOnly(lines: string[], base: string): boolean;
    };
}
