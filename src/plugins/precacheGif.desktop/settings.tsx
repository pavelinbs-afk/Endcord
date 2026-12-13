/*
 * Endcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { OptionType } from "@utils/types";

import { ControlsPanel } from "./components/ControlsPanel";

export const settings = definePluginSettings({
    enableMediaCache: {
        type: OptionType.BOOLEAN,
        description: "Passively cache GIF-picker media on disk for OCR search (does not intercept Discord traffic).",
        default: true,
    },
    maxCacheMb: {
        type: OptionType.NUMBER,
        description: "Max media cache size in MB.",
        default: 2048,
    },
    replaceGifSearch: {
        type: OptionType.BOOLEAN,
        description: "Replace the GIF picker search with OCR search over precached GIFs.",
        default: true,
    },
    controls: {
        type: OptionType.COMPONENT,
        description: "Media cache status.",
        component: () => <ControlsPanel />
    },
});
