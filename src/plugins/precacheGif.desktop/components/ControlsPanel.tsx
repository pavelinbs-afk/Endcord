/*
 * Endcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Flex } from "@components/Flex";
import { Paragraph } from "@components/Paragraph";
import { t } from "@utils/i18n";
import { type PluginNative } from "@utils/types";
import { Button, React, Toasts } from "@webpack/common";

import { settings } from "../settings";

function Native() {
    return EndcordNative.pluginHelpers["Precache GIF"] as PluginNative<typeof import("../native")>;
}

function formatBytes(n: number) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function ControlsPanel() {
    const [statusText, setStatusText] = React.useState(t("Checking…"));
    const [busy, setBusy] = React.useState(false);

    const refresh = React.useCallback(async () => {
        try {
            const native = Native();
            if (!native) {
                setStatusText(t("Native bridge missing."));
                return;
            }
            const s = await native.getStatus();
            if (!s.running) {
                setStatusText(t("Media cache is off."));
                return;
            }
            setStatusText(
                t("Cache on · {count} files · {size} · {hits} hits / {misses} misses · {ocr}", {
                    count: s.entryCount,
                    size: formatBytes(s.totalBytes),
                    hits: s.hits,
                    misses: s.misses,
                    ocr: s.ocrStatus || "—"
                })
            );
        } catch {
            setStatusText(t("Could not read status."));
        }
    }, []);

    React.useEffect(() => {
        refresh();
        const id = setInterval(refresh, 4000);
        return () => clearInterval(id);
    }, [refresh]);

    async function enable() {
        setBusy(true);
        try {
            settings.store.enableMediaCache = true;
            await Native()?.enableMediaCache(settings.store.maxCacheMb);
            Toasts.show({ message: t("Media cache enabled."), type: Toasts.Type.SUCCESS, id: "pcg-cache" });
            await refresh();
        } finally {
            setBusy(false);
        }
    }

    async function disable() {
        setBusy(true);
        try {
            settings.store.enableMediaCache = false;
            await Native()?.disableMediaCache();
            Toasts.show({ message: t("Media cache disabled."), type: Toasts.Type.SUCCESS, id: "pcg-cache" });
            await refresh();
        } finally {
            setBusy(false);
        }
    }

    async function clearCache() {
        setBusy(true);
        try {
            await Native()?.clearCache();
            Toasts.show({ message: t("Cache cleared."), type: Toasts.Type.SUCCESS, id: "pcg-clear" });
            await refresh();
        } finally {
            setBusy(false);
        }
    }

    async function reindex() {
        setBusy(true);
        try {
            await Native()?.reindex();
            Toasts.show({ message: t("OCR reindex started."), type: Toasts.Type.SUCCESS, id: "pcg-reindex" });
            await refresh();
        } finally {
            setBusy(false);
        }
    }

    return (
        <div>
            <Paragraph>{statusText}</Paragraph>
            <Flex gap={8} flexWrap="wrap" style={{ marginTop: 8 }}>
                <Button disabled={busy} onClick={enable} size={Button.Sizes.SMALL} color={Button.Colors.GREEN}>
                    {t("Enable cache")}
                </Button>
                <Button disabled={busy} onClick={disable} size={Button.Sizes.SMALL} color={Button.Colors.PRIMARY}>
                    {t("Disable")}
                </Button>
                <Button disabled={busy} onClick={reindex} size={Button.Sizes.SMALL} look={Button.Looks.LINK}>
                    {t("Reindex OCR")}
                </Button>
                <Button disabled={busy} onClick={clearCache} size={Button.Sizes.SMALL} color={Button.Colors.RED}>
                    {t("Clear cache")}
                </Button>
            </Flex>
        </div>
    );
}
