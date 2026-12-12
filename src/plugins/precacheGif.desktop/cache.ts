/*
 * Endcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { CspPolicies, ImageAndMediaSrc } from "@main/csp";
import { DATA_DIR } from "@main/utils/constants";
import { createHash } from "crypto";
import { net, session } from "electron";
import { createReadStream, existsSync } from "fs";
import { mkdir, readFile, rm, stat, writeFile } from "fs/promises";
import { createServer, type Server } from "http";
import { join } from "path";
import { pathToFileURL } from "url";

import { isMediaUrl, mediaCacheKey } from "./hosts";
import {
    enqueueGifOcr,
    getOcrStatus,
    isOcrCandidate,
    loadOcrIndex,
    searchOcrIndex,
    type OcrHit
} from "./ocr";

export interface CacheEntry {
    key: string;
    id: string;
    contentType: string;
    sizeBytes: number;
    lastAccessUtc: string;
    format: string;
    /** Last full HTTPS URL (with query) — used when sending from the GIF picker */
    url?: string;
}

export interface CacheStats {
    running: boolean;
    port: number | null;
    entryCount: number;
    totalBytes: number;
    hits: number;
    misses: number;
    savedBytes: number;
    ocrStatus: string;
}

const CACHE_DIR = join(DATA_DIR, "precacheGif", "mediaCache");
const FILES_DIR = join(CACHE_DIR, "files");
const INDEX_PATH = join(CACHE_DIR, "index.json");

const MEDIA_URLS = [
    "*://media.discordapp.net/*",
    "*://cdn.discordapp.com/*",
    "*://cdn.discordapp.net/*",
    "*://*.tenor.com/*",
    "*://*.giphy.com/*",
    "*://images-ext-1.discordapp.net/*",
    "*://images-ext-2.discordapp.net/*",
];

let server: Server | null = null;
let serverPort: number | null = null;
let maxBytes = 2 * 1024 * 1024 * 1024;
let enabled = false;
let listenersAttached = false;
let cspHostKey: string | null = null;

const index = new Map<string, CacheEntry>();
let hits = 0;
let misses = 0;
let savedBytes = 0;
let totalBytes = 0;
let ocrStatus = "idle";
const pendingFetches = new Set<string>();

function hashKey(key: string) {
    return createHash("sha1").update(key).digest("hex");
}

function detectFormat(buf: Buffer, contentType: string) {
    if (buf.length >= 6 && buf.subarray(0, 6).toString("ascii").startsWith("GIF")) return "gif";
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50) return "png";
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8) return "jpg";
    if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
    if (contentType.includes("gif")) return "gif";
    if (contentType.includes("png")) return "png";
    if (contentType.includes("jpeg") || contentType.includes("jpg")) return "jpg";
    if (contentType.includes("webp")) return "webp";
    if (contentType.includes("mp4")) return "mp4";
    if (contentType.includes("webm")) return "webm";
    return "bin";
}

async function ensureDirs() {
    await mkdir(FILES_DIR, { recursive: true });
}

async function loadIndex() {
    index.clear();
    totalBytes = 0;
    try {
        const raw = await readFile(INDEX_PATH, "utf8");
        const list = JSON.parse(raw) as CacheEntry[];
        for (const entry of list) {
            const path = join(FILES_DIR, entry.id);
            if (!existsSync(path)) continue;
            index.set(entry.key, entry);
            totalBytes += entry.sizeBytes;
        }
    } catch { /* fresh cache */ }
}

async function saveIndex() {
    const list = [...index.values()];
    await writeFile(INDEX_PATH, JSON.stringify(list));
}

async function enforceLimit() {
    if (totalBytes <= maxBytes) return;
    const ordered = [...index.values()].sort((a, b) => a.lastAccessUtc.localeCompare(b.lastAccessUtc));
    for (const entry of ordered) {
        if (totalBytes <= maxBytes) break;
        index.delete(entry.key);
        totalBytes -= entry.sizeBytes;
        try { await rm(join(FILES_DIR, entry.id), { force: true }); } catch { /* ignore */ }
    }
    await saveIndex();
}

function keyToHttpsUrl(key: string) {
    return `https://${key}`;
}

async function put(key: string, body: Buffer, contentType: string, sourceUrl?: string) {
    if (!body.length) return;
    await ensureDirs();
    const id = hashKey(key);
    const format = detectFormat(body, contentType);
    const path = join(FILES_DIR, id);
    await writeFile(path, body);

    const prev = index.get(key);
    if (prev) totalBytes -= prev.sizeBytes;

    const entry: CacheEntry = {
        key,
        id,
        contentType: contentType || "application/octet-stream",
        sizeBytes: body.byteLength,
        lastAccessUtc: new Date().toISOString(),
        format,
        url: sourceUrl || prev?.url || keyToHttpsUrl(key)
    };
    index.set(key, entry);
    totalBytes += entry.sizeBytes;
    await enforceLimit();
    await saveIndex();

    // Index URL tokens always; full OCR only for GIF-picker / meme candidates (webp/mp4/gif…)
    ocrStatus = "indexing";
    enqueueGifOcr(path, key, id, format, text => {
        ocrStatus = text;
    }, { url: entry.url, sizeBytes: entry.sizeBytes }).catch(() => {
        ocrStatus = "ocr-error";
    });
}

function queueExistingForOcr(force = false) {
    // Prefer real picker media first so OCR fills useful text sooner
    const entries = [...index.values()].sort((a, b) => {
        const ac = isOcrCandidate(a.key, a.format, a.sizeBytes) ? 0 : 1;
        const bc = isOcrCandidate(b.key, b.format, b.sizeBytes) ? 0 : 1;
        if (ac !== bc) return ac - bc;
        return b.sizeBytes - a.sizeBytes;
    });

    for (const entry of entries) {
        const path = join(FILES_DIR, entry.id);
        if (!existsSync(path)) continue;

        enqueueGifOcr(path, entry.key, entry.id, entry.format, text => {
            ocrStatus = text;
        }, {
            url: entry.url || keyToHttpsUrl(entry.key),
            sizeBytes: entry.sizeBytes,
            force
        }).catch(() => {
            ocrStatus = "ocr-error";
        });
    }
}

function getEntry(key: string) {
    const entry = index.get(key);
    if (!entry) return null;
    const path = join(FILES_DIR, entry.id);
    if (!existsSync(path)) {
        index.delete(key);
        return null;
    }
    entry.lastAccessUtc = new Date().toISOString();
    return { entry, path };
}

async function warmCache(url: string) {
    if (!enabled || pendingFetches.has(url)) return;
    if (!isMediaUrl(url)) return;
    const key = mediaCacheKey(url);
    if (index.has(key)) return;

    pendingFetches.add(url);
    try {
        const res = await net.fetch(url, { bypassCustomProtocolHandlers: true });
        if (!res.ok) return;
        const buf = Buffer.from(await res.arrayBuffer());
        const type = res.headers.get("content-type") || "application/octet-stream";
        await put(key, buf, type, url);
    } catch {
        // ignore warm failures
    } finally {
        pendingFetches.delete(url);
    }
}

function startServer() {
    if (server && serverPort != null) return Promise.resolve();

    return new Promise<void>((resolve, reject) => {
        server = createServer(async (req, res) => {
            try {
                const id = decodeURIComponent((req.url || "/").slice(1).split("?")[0] || "");
                if (!/^[a-f0-9]{40}$/i.test(id)) {
                    res.writeHead(400).end();
                    return;
                }
                const entry = [...index.values()].find(e => e.id === id);
                if (!entry) {
                    res.writeHead(404).end();
                    return;
                }
                const path = join(FILES_DIR, entry.id);
                const st = await stat(path);
                res.writeHead(200, {
                    "Content-Type": entry.contentType,
                    "Content-Length": st.size,
                    "Cache-Control": "public, max-age=31536000, immutable",
                    "Access-Control-Allow-Origin": "*",
                });
                createReadStream(path).pipe(res);
                hits++;
                savedBytes += st.size;
            } catch {
                res.writeHead(500).end();
            }
        });

        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const addr = server?.address();
            serverPort = typeof addr === "object" && addr ? addr.port : null;
            if (serverPort != null) {
                if (cspHostKey) delete CspPolicies[cspHostKey];
                cspHostKey = `http://127.0.0.1:${serverPort}`;
                CspPolicies[cspHostKey] = ImageAndMediaSrc;
            }
            resolve();
        });
    });
}

function stopServer() {
    server?.close();
    server = null;
    serverPort = null;
    if (cspHostKey) {
        delete CspPolicies[cspHostKey];
        cspHostKey = null;
    }
}

function attachWebRequest() {
    if (listenersAttached) return;
    listenersAttached = true;
    const ses = session.defaultSession;

    ses.webRequest.onBeforeRequest({ urls: MEDIA_URLS }, (details, callback) => {
        if (!enabled || !serverPort || details.method !== "GET") {
            callback({});
            return;
        }
        if (!isMediaUrl(details.url)) {
            callback({});
            return;
        }
        const key = mediaCacheKey(details.url);
        const hit = getEntry(key);
        if (!hit) {
            misses++;
            callback({});
            return;
        }
        callback({ redirectURL: `http://127.0.0.1:${serverPort}/${hit.entry.id}` });
    });

    ses.webRequest.onCompleted({ urls: MEDIA_URLS }, details => {
        if (!enabled) return;
        if (details.statusCode < 200 || details.statusCode >= 300) return;
        if (details.url.startsWith("http://127.0.0.1:")) return;
        if (!isMediaUrl(details.url)) return;
        const key = mediaCacheKey(details.url);
        if (index.has(key)) return;
        void warmCache(details.url);
    });
}

export async function startMediaCache(limitBytes = maxBytes) {
    maxBytes = Math.max(limitBytes, 64 * 1024 * 1024);
    await ensureDirs();
    await loadIndex();
    await loadOcrIndex();
    await startServer();
    attachWebRequest();
    enabled = true;
    // Backfill OCR / URL index for everything already on disk
    queueExistingForOcr();
    ocrStatus = getOcrStatus();
    return getStats();
}

export async function stopMediaCache() {
    enabled = false;
    stopServer();
    // Electron cannot remove webRequest listeners cleanly; handlers no-op when disabled.
    return getStats();
}

export function getStats(): CacheStats {
    return {
        running: enabled && serverPort != null,
        port: serverPort,
        entryCount: index.size,
        totalBytes,
        hits,
        misses,
        savedBytes,
        ocrStatus: getOcrStatus() || ocrStatus
    };
}

export async function clearMediaCache() {
    index.clear();
    totalBytes = 0;
    hits = 0;
    misses = 0;
    savedBytes = 0;
    await rm(FILES_DIR, { recursive: true, force: true });
    await ensureDirs();
    await writeFile(INDEX_PATH, "[]");
    await loadOcrIndex(true);
    return getStats();
}

export function searchGifs(query: string): OcrHit[] {
    return searchOcrIndex(query).map(hit => {
        const entry = index.get(hit.key);
        const path = entry ? join(FILES_DIR, entry.id) : null;
        const url = entry?.url || keyToHttpsUrl(hit.key);
        // Prefer a previewable still when possible
        const src = url;
        return {
            ...hit,
            url,
            src,
            width: 200,
            height: 200,
            tempPath: path && existsSync(path) ? path : null,
            fileUrl: path && existsSync(path) ? pathToFileURL(path).href : null
        };
    });
}

export function reindexOcr() {
    // Force re-run WinRT/ffmpeg OCR even for previously empty results
    queueExistingForOcr(true);
    return getStats();
}
