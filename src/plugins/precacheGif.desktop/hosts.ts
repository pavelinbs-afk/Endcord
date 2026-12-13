/*
 * Endcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const SKIP_PATH = [
    "/avatars/",
    "/icons/",
    "/emojis/",
    "/banners/",
    "/role-icons/",
    "/stickers/",
    "/app-assets/",
    "/embed/avatars/",
    "collectibles-shop",
];

export function isGifPickerHost(host: string) {
    const h = host.toLowerCase();
    return h.includes("tenor.com")
        || h.includes("giphy.com")
        || h.includes("klipy.com")
        || h === "media.discordapp.net"
        || h === "cdn.discordapp.com"
        || h === "cdn.discordapp.net"
        || h.startsWith("images-ext-") && h.endsWith(".discordapp.net");
}

function shouldSkipPath(path: string) {
    const p = path.toLowerCase();
    return SKIP_PATH.some(s => p.includes(s));
}

/** Passive cache only: GIF-picker / attachment media, never the rest of Discord CDN. */
export function isMediaUrl(url: string) {
    try {
        const u = new URL(url);
        if (u.protocol !== "https:") return false;
        if (!isGifPickerHost(u.hostname)) return false;
        if (shouldSkipPath(u.pathname)) return false;

        const host = u.hostname.toLowerCase();
        const path = u.pathname.toLowerCase();

        if (host.includes("tenor.com") || host.includes("giphy.com") || path.includes("klipy"))
            return true;

        if (path.includes("/attachments/") || path.includes("/external/"))
            return true;

        return false;
    } catch {
        return false;
    }
}

/** Signed CDN query strings change — key by host + path only. */
export function mediaCacheKey(url: string) {
    const u = new URL(url);
    return `${u.hostname.toLowerCase()}${u.pathname}`.toLowerCase();
}
