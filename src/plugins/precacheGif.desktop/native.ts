/*
 * Endcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { type IpcMainInvokeEvent } from "electron";

import {
    clearMediaCache,
    getStats,
    reindexOcr,
    searchGifs as searchGifsInCache,
    startMediaCache,
    stopMediaCache
} from "./cache";

export async function getStatus(_: IpcMainInvokeEvent) {
    return getStats();
}

export async function enableMediaCache(_: IpcMainInvokeEvent, maxCacheMb = 2048) {
    const bytes = Math.max(64, Number(maxCacheMb) || 2048) * 1024 * 1024;
    return { ok: true as const, stats: await startMediaCache(bytes) };
}

export async function disableMediaCache(_: IpcMainInvokeEvent) {
    return { ok: true as const, stats: await stopMediaCache() };
}

export async function clearCache(_: IpcMainInvokeEvent) {
    return { ok: true as const, stats: await clearMediaCache() };
}

export async function searchGifs(_: IpcMainInvokeEvent, query: string) {
    if (typeof query !== "string" || query.trim().length < 2) {
        return { status: 400, data: { error: "Query too short.", results: [] as const } };
    }
    try {
        const results = searchGifsInCache(query.trim());
        return { status: 200, data: { count: results.length, results } };
    } catch (e) {
        return { status: -1, data: { error: String(e), results: [] as const } };
    }
}

export async function reindex(_: IpcMainInvokeEvent) {
    return { ok: true as const, stats: reindexOcr() };
}
