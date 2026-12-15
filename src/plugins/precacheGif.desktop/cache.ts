/*
 * Endcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { DATA_DIR } from "@main/utils/constants";
import { createHash } from "crypto";
import { net, session } from "electron";
import { existsSync } from "fs";
import { mkdir, readFile, rm, writeFile } from "fs/promises";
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

const OBSERVE_URLS = [
    "*://*.tenor.com/*",
    "*://*.giphy.com/*",
    "*://*.klipy.com/*",
    "*://images-ext-1.discordapp.net/*",
    "*://images-ext-2.discordapp.net/*",
    "*://media.discordapp.net/attachments/*",
    "*://cdn.discordapp.com/attachments/*",
    "*://media.discordapp.net/external/*",
    "*://cdn.discordapp.com/external/*",
];

const MAX_WARM = 2;
const FETCH_TIMEOUT_MS = 15_000;

// Always drop any CDN→localhost redirect listener from older builds (survives plugin toggle, not process restart).
try {
    session.defaultSession.webRequest.onBeforeRequest(null as any);
} catch { /* ignore */ }

let maxBytes = 2 * 1024 * 1024 * 1024;
let enabled = false;
let listenersAttached = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let activeWarms = 0;
const warmQueue: string[] = [];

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

async function saveIndexNow() {
    const list = [...index.values()];
    await writeFile(INDEX_PATH, JSON.stringify(list));
}

function saveIndex() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        void saveIndexNow();
    }, 1500);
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

async function warmOne(url: string) {
    if (!enabled || pendingFetches.has(url)) return;
    if (!isMediaUrl(url)) return;
    let key: string;
    try {
        key = mediaCacheKey(url);
    } catch {
        return;
    }
    if (index.has(key)) return;

    pendingFetches.add(url);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
    try {
        const res = await net.fetch(url, {
            bypassCustomProtocolHandlers: true,
            signal: ac.signal,
        });
        if (!res.ok) return;
        const buf = Buffer.from(await res.arrayBuffer());
        const type = res.headers.get("content-type") || "application/octet-stream";
        await put(key, buf, type, url);
    } catch {
        // ignore warm failures — never block Discord
    } finally {
        clearTimeout(timer);
        pendingFetches.delete(url);
    }
}

function pumpWarm() {
    while (enabled && activeWarms < MAX_WARM && warmQueue.length) {
        const url = warmQueue.shift()!;
        activeWarms++;
        void warmOne(url).finally(() => {
            activeWarms--;
            pumpWarm();
        });
    }
}

function enqueueWarm(url: string) {
    if (!enabled) return;
    if (pendingFetches.has(url) || warmQueue.includes(url)) return;
    if (warmQueue.length > 40) return;
    warmQueue.push(url);
    pumpWarm();
}

function onCompletedHandler(details: { method: string; statusCode: number; url: string; }) {
    if (!enabled) return;
    if (details.method !== "GET") return;
    if (details.statusCode < 200 || details.statusCode >= 300) return;
    if (details.url.startsWith("http://127.0.0.1:") || details.url.startsWith("https://discord.com")) return;
    if (!isMediaUrl(details.url)) return;
    try {
        const key = mediaCacheKey(details.url);
        if (index.has(key)) {
            hits++;
            return;
        }
    } catch {
        return;
    }
    misses++;
    enqueueWarm(details.url);
}

function attachWebRequest() {
    if (listenersAttached) return;
    listenersAttached = true;
    const ses = session.defaultSession;

    // Observe only — never redirect. Redirecting CDN → localhost broke CSP and starved Discord's connection pool.
    // Clear any leftover onBeforeRequest from older builds that redirected to localhost.
    try {
        ses.webRequest.onBeforeRequest(null as any);
    } catch { /* ignore */ }

    ses.webRequest.onCompleted({ urls: OBSERVE_URLS }, onCompletedHandler);
}

function detachWebRequest() {
    if (!listenersAttached) return;
    listenersAttached = false;
    const ses = session.defaultSession;
    try {
        ses.webRequest.onCompleted(null as any);
    } catch { /* ignore */ }
    try {
        ses.webRequest.onBeforeRequest(null as any);
    } catch { /* ignore */ }
}

export async function startMediaCache(limitBytes = maxBytes) {
    maxBytes = Math.max(limitBytes, 64 * 1024 * 1024);
    await ensureDirs();
    await loadIndex();
    await loadOcrIndex();
    attachWebRequest();
    enabled = true;
    queueExistingForOcr();
    ocrStatus = getOcrStatus();
    return getStats();
}

export async function stopMediaCache() {
    enabled = false;
    warmQueue.length = 0;
    pendingFetches.clear();
    detachWebRequest();
    if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
        await saveIndexNow();
    }
    return getStats();
}

export function getStats(): CacheStats {
    return {
        running: enabled,
        port: null,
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
