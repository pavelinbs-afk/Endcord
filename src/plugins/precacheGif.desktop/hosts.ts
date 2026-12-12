/*
 * Endcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const MEDIA_HOSTS = new Set([
    "media.discordapp.net",
    "cdn.discordapp.com",
    "cdn.discordapp.net",
    "media.tenor.com",
    "c.tenor.com",
    "tenor.com",
    "i.giphy.com",
    "media.giphy.com",
    "media0.giphy.com",
    "media1.giphy.com",
    "media2.giphy.com",
    "media3.giphy.com",
    "media4.giphy.com",
    "images-ext-1.discordapp.net",
    "images-ext-2.discordapp.net",
]);

const MEDIA_EXT = [".gif", ".webp", ".png", ".jpg", ".jpeg", ".mp4", ".webm", ".gifv"];

export function isMediaHost(host: string) {
    const h = host.toLowerCase();
    if (MEDIA_HOSTS.has(h)) return true;
    return h.endsWith(".tenor.com")
        || h.endsWith(".discordapp.net")
        || h.endsWith(".discordapp.com")
        || h.endsWith(".giphy.com");
}

export function looksLikeMediaPath(path: string) {
    const clean = path.split("?", 1)[0].toLowerCase();
    return MEDIA_EXT.some(ext => clean.endsWith(ext));
}

export function isMediaUrl(url: string) {
    try {
        const u = new URL(url);
        if (u.protocol !== "https:") return false;
        if (!isMediaHost(u.hostname)) return false;
        // Discord CDN paths without extension are still media often; Tenor/Giphy usually have one
        if (u.hostname.endsWith("discordapp.net") || u.hostname.endsWith("discordapp.com")) return true;
        return looksLikeMediaPath(u.pathname);
    } catch {
        return false;
    }
}

/** Signed CDN query strings change — key by host + path only. */
export function mediaCacheKey(url: string) {
    const u = new URL(url);
    return `${u.hostname.toLowerCase()}${u.pathname}`.toLowerCase();
}
