/*
 * Endcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { migrateRemovedPlugin } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import { Devs, IS_WINDOWS } from "@utils/constants";
import { t } from "@utils/i18n";
import { Logger } from "@utils/Logger";
import definePlugin, { type PluginNative } from "@utils/types";
import { FluxDispatcher, useEffect, useState } from "@webpack/common";
import type { ComponentType, RefObject } from "react";

import { settings } from "./settings";

migrateRemovedPlugin("Precache GIF", "DiscordUtilities", { keepSettings: true });

const logger = new Logger("PrecacheGIF");

function Native() {
    return EndcordNative.pluginHelpers["Precache GIF"] as PluginNative<typeof import("./native")>;
}

const IMAGE_FORMAT = 1;

interface LocalGifItem {
    id: string;
    title?: string;
    url: string;
    src: string;
    gif_src?: string;
    width: number;
    height: number;
    format: number;
    preview?: string;
    order?: number;
}

interface GifPickerInstance {
    state?: { resultType?: string | null; };
    props: {
        query?: string;
        resultItems?: LocalGifItem[];
        favorites?: LocalGifItem[];
        favCopy?: LocalGifItem[];
    };
    forceUpdate?: () => void;
}

const searchState = {
    lastQuery: "",
    lastResults: [] as LocalGifItem[],
    searchSeq: 0,
    favoritesOnly: false,
    instance: null as GifPickerInstance | null,
};

function mapHit(hit: {
    key: string;
    url?: string;
    src?: string;
    width?: number;
    height?: number;
    text?: string;
}, index: number): LocalGifItem | null {
    const url = hit.url || hit.src;
    if (!url) return null;
    return {
        id: `precache:${hit.key}`,
        title: hit.text?.slice(0, 80) || undefined,
        url,
        src: url,
        gif_src: url,
        width: hit.width || 200,
        height: hit.height || 200,
        format: IMAGE_FORMAT,
        preview: url,
        order: index,
    };
}

function isFavoritesView(instance: GifPickerInstance | null | undefined) {
    return instance?.state?.resultType === "Favorites";
}

/** Favorites search must not use Flux / Discord query — that URL-filters favorites and can hide the bar. */
function isFavoritesSearchUi(favoritesMode?: boolean, placeholder?: string, ariaLabel?: string) {
    if (favoritesMode) return true;
    if (isFavoritesView(searchState.instance)) return true;
    const p = `${placeholder ?? ""} ${ariaLabel ?? ""}`.toLowerCase();
    return p.includes("favorite")
        || p.includes("favourite")
        || p.includes("\u0438\u0437\u0431\u0440\u0430\u043d") // избран
        || p.includes("\u043b\u044e\u0431\u0438\u043c"); // любим
}

function hasActiveFavSearch() {
    return searchState.favoritesOnly && searchState.lastQuery.trim().length >= 2;
}

function ensureFavCopy(instance: GifPickerInstance) {
    if (!instance.props.favCopy && instance.props.favorites?.length) {
        instance.props.favCopy = [...instance.props.favorites];
    }
}

function applyFavoritesResults(instance: GifPickerInstance, items: LocalGifItem[]) {
    ensureFavCopy(instance);
    instance.props.favorites = items;
    instance.forceUpdate?.();
}

function restoreFavorites() {
    const inst = searchState.instance;
    if (!inst?.props.favCopy) return;
    inst.props.favorites = inst.props.favCopy;
    inst.forceUpdate?.();
}

function queryFromChangeArg(next: unknown): string {
    if (typeof next === "string") return next;
    if (next && typeof next === "object") {
        const any = next as { target?: { value?: string; }; currentTarget?: { value?: string; }; value?: string; };
        if (typeof any.value === "string") return any.value;
        if (typeof any.target?.value === "string") return any.target.value;
        if (typeof any.currentTarget?.value === "string") return any.currentTarget.value;
    }
    return "";
}

async function runOcrSearch(q: string, favoritesOnly: boolean) {
    const native = Native();
    if (!native) return;

    const seq = ++searchState.searchSeq;
    searchState.lastQuery = q;
    searchState.favoritesOnly = favoritesOnly;

    try {
        const res = await native.searchGifs(q);
        if (seq !== searchState.searchSeq) return;

        const hits = res.status === 200 ? (res.data?.results ?? []) : [];
        const items = hits
            .map((hit, i) => mapHit(hit, i))
            .filter((x): x is LocalGifItem => x != null);

        searchState.lastResults = items;

        const inst = searchState.instance;
        if (favoritesOnly || isFavoritesView(inst)) {
            if (inst) applyFavoritesResults(inst, items);
            return;
        }

        FluxDispatcher.dispatch({ type: "GIF_PICKER_QUERY_SUCCESS", query: q, items });
        if (inst) {
            inst.props.resultItems = items;
            inst.forceUpdate?.();
        }
    } catch (err) {
        logger.error(err);
        if (seq === searchState.searchSeq && !favoritesOnly && !isFavoritesView(searchState.instance)) {
            FluxDispatcher.dispatch({ type: "GIF_PICKER_QUERY_FAILURE", query: q });
        }
    }
}

/** GIFS_SEARCH / GIF_PICKER_QUERY path — main picker only. */
function handleLocalSearch(query: string) {
    if (!settings.store.replaceGifSearch) return false;
    if (typeof query !== "string") return false;
    if (isFavoritesView(searchState.instance)) return false;

    const q = query.trim();
    if (q.length < 2) {
        searchState.lastQuery = "";
        searchState.lastResults = [];
        return false;
    }

    void runOcrSearch(q, false);
    return true;
}

function injectResults(instance: GifPickerInstance) {
    if (!settings.store.replaceGifSearch) return;
    searchState.instance = instance;
    ensureFavCopy(instance);

    // Don't fight Discord while the user is on Favorites with an empty query
    if (isFavoritesView(instance) && !searchState.lastQuery) return;

    const q = (instance.props.query ?? searchState.lastQuery).trim();
    if (q.length < 2) return;
    if (searchState.lastQuery !== q) return;

    if (isFavoritesView(instance)) {
        applyFavoritesResults(instance, searchState.lastResults);
    } else if (searchState.lastResults.length) {
        instance.props.resultItems = searchState.lastResults;
    }
}

interface SearchWrapperProps {
    Component: ComponentType<any>;
    favoritesMode?: boolean;
    placeholder?: string;
    "aria-label"?: string;
    onChange?: (q: any) => void;
    onClear?: () => void;
    query?: string;
    value?: string;
    ref?: RefObject<any>;
    [key: string]: any;
}

const SearchWrapper = ErrorBoundary.wrap(function PrecacheGifSearchWrapper({
    Component,
    favoritesMode,
    placeholder,
    "aria-label": ariaLabel,
    onChange,
    onClear,
    query,
    value,
    ref,
    ...restProps
}: SearchWrapperProps) {
    const { replaceGifSearch } = settings.use(["replaceGifSearch"]);
    const favoritesUi = isFavoritesSearchUi(favoritesMode, placeholder, ariaLabel);
    const [localQuery, setLocalQuery] = useState(() => String(query ?? value ?? ""));

    // Keep in sync with Discord's store query on the main search only
    useEffect(() => {
        if (favoritesUi) return;
        if (typeof query === "string") setLocalQuery(query);
        else if (typeof value === "string") setLocalQuery(value);
    }, [query, value, favoritesUi]);

    useEffect(() => ref?.current?.focus?.(), [ref]);

    if (!replaceGifSearch) {
        return <Component placeholder={placeholder} aria-label={ariaLabel} onChange={onChange} onClear={onClear} query={query} value={value} ref={ref} {...restProps} />;
    }

    const label = t("Search precached GIFs…");

    return (
        <div onMouseDown={e => e.stopPropagation()}>
            <Component
                {...restProps}
                ref={ref}
                // Controlled by us so Favorites keystrokes don't depend on Discord's filter state
                query={localQuery}
                value={localQuery}
                placeholder={label}
                aria-label={label}
                onClear={() => {
                    setLocalQuery("");
                    searchState.lastQuery = "";
                    searchState.lastResults = [];
                    searchState.favoritesOnly = false;
                    if (favoritesUi) {
                        // Do not call Discord onClear — it URL-filters / remounts Favorites UI
                        restoreFavorites();
                    } else {
                        onClear?.();
                    }
                }}
                onChange={(next: unknown) => {
                    const raw = queryFromChangeArg(next);
                    setLocalQuery(raw);

                    const q = raw.trim();

                    if (favoritesUi) {
                        // Never forward to Discord (f.Ri / handleChangeQuery) — keeps Favorites + search bar stable
                        if (q.length < 2) {
                            searchState.lastQuery = "";
                            searchState.lastResults = [];
                            searchState.favoritesOnly = false;
                            restoreFavorites();
                            return;
                        }
                        void runOcrSearch(q, true);
                        return;
                    }

                    searchState.favoritesOnly = false;
                    onChange?.(next);
                    if (q.length < 2) {
                        searchState.lastQuery = "";
                        searchState.lastResults = [];
                        return;
                    }
                    void runOcrSearch(q, false);
                }}
            />
        </div>
    );
}, { noop: true });

export default definePlugin({
    name: "Precache GIF",
    description: "Precache Discord/Tenor/Giphy media locally and search GIFs by on-image text in the GIF picker.",
    tags: ["Utility", "Media", "Chat"],
    authors: [Devs.pavelinbs],
    settings,

    patches: [
        {
            find: "renderHeaderContent()",
            replacement: [
                {
                    // Main / trending search bar
                    match: /(?<=return\(0,\i\.jsxs?\)\()(\i\.\i),{(?=query:\i.{0,120}?placeholder:)/,
                    replace: "$self.SearchWrapper,{Component:$1,",
                },
                {
                    // Favorites: Discord gates the bar with favorites.length>0 and wires onChange to f.Ri
                    // (URL filter). Always mount our controlled wrapper instead.
                    match: /\i\.length>0&&\(0,\i\.jsx\)\((\i(?:\.\i)?),(?=\{query:\i,onChange:\i\.Ri,onClear:\(\)=>\(0,\i\.Ri\)\(""\),placeholder:)/,
                    replace: "$self.SearchWrapper,{Component:$1,favoritesMode:!0,",
                },
                {
                    // With GIF categories experiment: empty Discord query shows category tiles.
                    // Keep the GIF grid while our Favorites OCR search is active.
                    match: /if\(""===(\i)\.query\.trim\(\)\)return\(0,(\i)\.jsx\)\((\i),\{/,
                    replace: "if(\"\"===$1.query.trim()&&!$self.hasActiveFavSearch())return(0,$2.jsx)($3,{",
                    noWarn: true,
                },
                {
                    match: /(renderContent\(\){)(.{1,50}resultItems)/,
                    replace: "$1$self.injectResults(this);$2",
                },
            ]
        },
        {
            find: "renderCategoryExtras",
            noWarn: true,
            replacement: {
                match: /(render\(\){)(.{1,50}getItemGrid)/,
                replace: "$1$self.injectResults(this);$2",
                noWarn: true,
            }
        },
        {
            find: "type:\"GIF_PICKER_QUERY\"",
            replacement: {
                match: /(function \i\(.{1,10}\){)(.{1,250}GIFS_SEARCH)/,
                replace: "$1if($self.handleLocalSearch(arguments[0]))return;$2"
            }
        },
        {
            find: '"GIF_PICKER_TRENDING_FETCH_SUCCESS",trendingCategories:',
            noWarn: true,
            replacement: {
                match: /let \i=Date\.now\(\);\i\([^)]+\),\i\.\i\.get\(\{url:\i\.\i\.GIFS_SEARCH,query:\{q:(\i),/,
                replace: "if($self.handleLocalSearch($1))return;$&",
                noWarn: true,
            }
        },
    ],

    SearchWrapper,
    handleLocalSearch,
    injectResults,
    hasActiveFavSearch,

    async start() {
        if (!settings.store.enableMediaCache) return;

        try {
            const native = Native();
            if (!native) {
                logger.error("Native bridge missing — is this a desktop build?");
                return;
            }
            const res = await native.enableMediaCache(settings.store.maxCacheMb);
            if (!res.ok) logger.warn("Media cache failed to start");
            else if (!IS_WINDOWS) logger.info("OCR GIF search works best on Windows.");
        } catch (e) {
            logger.error("Media cache start failed:", e);
        }
    },

    stop() {
        void Native()?.disableMediaCache();
        searchState.instance = null;
        searchState.lastResults = [];
        searchState.lastQuery = "";
    },
});
