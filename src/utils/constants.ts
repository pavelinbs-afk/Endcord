/*
 * Endcord, a Discord client mod
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export const ENDCORD_GUILD_ID = "1543323763695820942";
export const SUPPORT_CHANNEL_ID = "1543359285503721573";
export const REPO_URL = "https://github.com/Endcord/Endcord";

const platform = navigator.platform.toLowerCase();
export const IS_WINDOWS = platform.startsWith("win");
export const IS_MAC = platform.startsWith("mac");
export const IS_LINUX = platform.startsWith("linux");

export interface Dev {
    name: string;
    id: bigint;
    badge?: boolean;
    /** GitHub login, used when the author has no Discord id */
    github?: string;
    /** Direct avatar URL (GitHub CDN), used when Discord lookup cannot run */
    avatar?: string;
}

export const Devs: Record<string, Dev> & {
    ewlle: Dev;
    rootpoi: Dev;
    kraethis: Dev;
    Ven: Dev;
    Vendicated: Dev;
    pavelinbs: Dev;
} = new Proxy({
    ewlle: { name: "ewlle", id: 1097880625513496586n },
    rootpoi: { name: "rootpoi", id: 1390609041897554050n },
    kraethis: { name: "kraethis", id: 904384828143706164n },
    Sharp: { name: "ewlle", id: 1097880625513496586n },
    vpg: { name: "vpg", id: 1374807824479162369n },
    // https://github.com/pavelinbs-afk/
    pavelinbs: {
        name: "pavelinbs-afk",
        id: 0n,
        github: "pavelinbs-afk",
        avatar: "https://avatars.githubusercontent.com/u/256831985?v=4"
    },
    Ven: { name: "rootpoi", id: 1390609041897554050n },
    Vendicated: { name: "rootpoi", id: 1390609041897554050n }
} as any, {
    get: (target, prop) => {
        if (typeof prop === "string" && prop in target) {
            return target[prop];
        }
        return {
            name: typeof prop === "string" ? prop : String(prop),
            id: 1390609041897554050n
        };
    }
});

export const DevsById = /* #__PURE__*/ (() =>
    Object.freeze(Object.fromEntries(
        Object.entries({
            rootpoi: { name: "rootpoi", id: 1390609041897554050n },
            ewlle: { name: "ewlle", id: 1097880625513496586n },
            kraethis: { name: "kraethis", id: 904384828143706164n },
            vpg: { name: "vpg", id: 1374807824479162369n }
        })
            .filter(d => d[1].id !== 0n)
            .map(([_, v]) => [v.id, v] as const)
    ))
)() as Record<string, Dev>;

export const EndcordDevs = Devs;

export function findDevForUser(user: { id?: string; username?: string; }): Dev | undefined {
    const username = user.username?.toLowerCase();
    for (const dev of Object.values(Devs)) {
        if (!dev || typeof dev !== "object") continue;
        if (user.id && dev.id !== 0n && String(dev.id) === String(user.id)) return dev;
        if (username && (dev.name.toLowerCase() === username || dev.github?.toLowerCase() === username)) return dev;
    }
    return undefined;
}

export function githubAvatarUrl(avatar: string, size: number) {
    return `${avatar}${avatar.includes("?") ? "&" : "?"}s=${size}`;
}



export const GUILD_IDS = [ENDCORD_GUILD_ID];
