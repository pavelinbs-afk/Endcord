/*
 * Endcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { EndcordModal } from "@components/EndcordModal";
import ErrorBoundary from "@components/ErrorBoundary";
import { Paragraph } from "@components/Paragraph";
import type { RenderModalProps } from "@endcord/discord-types";
import { copyToClipboard } from "@utils/clipboard";
import { Devs } from "@utils/constants";
import { t } from "@utils/i18n";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";
import { openModal, React, Toasts, useEffect, useState } from "@webpack/common";

const logger = new Logger("HotkeyTranslate");

const DEFAULT_KEYBIND = "F1";
const MODIFIERS = new Set(["CTRL", "CONTROL", "SHIFT", "ALT", "META", "CMD", "COMMAND"]);

let isRecordingKeybind = false;
let hotkeyHandler: ((e: KeyboardEvent) => void) | null = null;

const settings = definePluginSettings({
    targetLanguage: {
        type: OptionType.STRING,
        description: "Target language (ISO code).",
        default: "ru",
    },
    keybind: {
        type: OptionType.STRING,
        description: "Hotkey to translate the selection (e.g. F1 or CTRL+SHIFT+T).",
        default: DEFAULT_KEYBIND,
        hidden: true,
    },
    keybindUI: {
        type: OptionType.COMPONENT,
        description: "Choose any key or combination",
        component: ErrorBoundary.wrap(KeybindSettings, { noop: true }),
    },
});

function normalizeMainKey(key: string) {
    const k = key.toUpperCase();
    if (k === " ") return "SPACE";
    if (k === "ESCAPE") return "ESC";
    if (k === "ARROWUP") return "UP";
    if (k === "ARROWDOWN") return "DOWN";
    if (k === "ARROWLEFT") return "LEFT";
    if (k === "ARROWRIGHT") return "RIGHT";
    return k;
}

function eventToKeybind(event: KeyboardEvent) {
    if (MODIFIERS.has(event.key.toUpperCase())) return null;

    const keys: string[] = [];
    if (event.ctrlKey) keys.push("CTRL");
    if (event.shiftKey) keys.push("SHIFT");
    if (event.altKey) keys.push("ALT");
    if (event.metaKey) keys.push("META");
    keys.push(normalizeMainKey(event.key));
    return keys.join("+");
}

function getConfiguredKeybind() {
    const raw = String(settings.store.keybind || "").trim().toUpperCase();
    if (!raw) return DEFAULT_KEYBIND;
    const parts = raw.split("+").map(p => p.trim()).filter(Boolean);
    if (!parts.some(p => !MODIFIERS.has(p))) return DEFAULT_KEYBIND;
    return parts.join("+");
}

function matchesKeybind(event: KeyboardEvent, bind: string) {
    const parts = bind.split("+");
    const needCtrl = parts.includes("CTRL") || parts.includes("CONTROL");
    const needShift = parts.includes("SHIFT");
    const needAlt = parts.includes("ALT");
    const needMeta = parts.includes("META") || parts.includes("CMD") || parts.includes("COMMAND");
    const main = parts.find(p => !MODIFIERS.has(p));
    if (!main) return false;

    if (!!event.ctrlKey !== needCtrl) return false;
    if (!!event.shiftKey !== needShift) return false;
    if (!!event.altKey !== needAlt) return false;
    if (!!event.metaKey !== needMeta) return false;

    return normalizeMainKey(event.key) === main;
}

function formatKeybind(bind: string) {
    return getConfiguredKeybind() && bind ? bind : DEFAULT_KEYBIND;
}

function KeybindSettings() {
    const { keybind } = settings.use(["keybind"]);
    const [listening, setListening] = useState(false);

    useEffect(() => {
        isRecordingKeybind = listening;
        if (!listening) return;

        const onKeyDown = (event: KeyboardEvent) => {
            event.preventDefault();
            event.stopPropagation();
            const next = eventToKeybind(event);
            if (!next) return;
            settings.store.keybind = next;
            setListening(false);
        };
        const onBlur = () => setListening(false);

        document.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("blur", onBlur);
        return () => {
            isRecordingKeybind = false;
            document.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("blur", onBlur);
        };
    }, [listening]);

    return (
        <div>
            <Paragraph>
                {t("Hotkey (default F1). Click and press any key or combination.")}
            </Paragraph>
            <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setListening(true)}
                    disabled={listening}
                >
                    {listening ? t("Press a key…") : formatKeybind(keybind)}
                </Button>
                <Button
                    type="button"
                    variant="secondary"
                    onClick={() => { settings.store.keybind = DEFAULT_KEYBIND; }}
                    disabled={listening}
                >
                    {t("Reset")}
                </Button>
            </div>
        </div>
    );
}

function isMostlyCyrillic(text: string) {
    const letters = text.replace(/[^\p{L}]/gu, "");
    if (!letters) return false;
    const cyr = letters.replace(/[^\u0400-\u04FF]/g, "").length;
    return cyr / letters.length >= 0.6;
}

async function googleTranslate(text: string, targetLanguage: string) {
    const url = `https://translate-pa.googleapis.com/v1/translate?${new URLSearchParams({
        "params.client": "gtx",
        "dataTypes": "TRANSLATION",
        "key": "AIzaSyDLEeFI5OtFBwYBIoK_jj5m32rZK5CkCXA",
        "query.sourceLanguage": "auto",
        "query.targetLanguage": targetLanguage,
        "query.text": text,
    })}`;

    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const data = await res.json() as { translation?: string; };
    if (!data.translation) throw new Error("Empty translation");
    return data.translation;
}

function TranslationResultModal({ modalProps, source, translation }: {
    modalProps: RenderModalProps;
    source: string;
    translation: string;
}) {
    return (
        <ErrorBoundary>
            <EndcordModal
                {...modalProps}
                size="md"
                title={t("Translation")}
                actions={[
                    {
                        text: t("Copy translation"),
                        variant: "primary",
                        onClick: () => {
                            copyToClipboard(translation);
                            Toasts.show({ message: t("Copied."), type: Toasts.Type.SUCCESS, id: "ht-trans-copy" });
                        }
                    },
                    {
                        text: t("Close"),
                        variant: "secondary",
                        onClick: () => modalProps.onClose()
                    }
                ]}
            >
                <div style={{ display: "flex", flexDirection: "column", gap: 12, maxHeight: "60vh", overflow: "auto" }}>
                    <div>
                        <Paragraph style={{ color: "var(--text-muted)", marginBottom: 4 }}>{t("Original")}</Paragraph>
                        <Paragraph style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", userSelect: "text" }}>
                            {source}
                        </Paragraph>
                    </div>
                    <div>
                        <Paragraph style={{ color: "var(--text-muted)", marginBottom: 4 }}>{t("Translation")}</Paragraph>
                        <Paragraph style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", userSelect: "text", fontSize: 16 }}>
                            {translation}
                        </Paragraph>
                    </div>
                </div>
            </EndcordModal>
        </ErrorBoundary>
    );
}

function showTranslationModal(source: string, translation: string) {
    openModal(props => (
        <TranslationResultModal modalProps={props} source={source} translation={translation} />
    ));
}

async function translateSelection() {
    const selected = window.getSelection()?.toString()?.trim() ?? "";
    if (!selected) {
        Toasts.show({ message: t("Select text first."), type: Toasts.Type.MESSAGE, id: "ht-trans" });
        return;
    }

    const target = settings.store.targetLanguage || "ru";
    if (target === "ru" && isMostlyCyrillic(selected)) {
        Toasts.show({ message: t("Looks like it's already Russian."), type: Toasts.Type.MESSAGE, id: "ht-trans" });
        return;
    }

    try {
        const text = await googleTranslate(selected, target);
        showTranslationModal(selected, text);
    } catch (e) {
        logger.error(e);
        Toasts.show({ message: t("Translation failed."), type: Toasts.Type.FAILURE, id: "ht-trans" });
    }
}

function installHotkey() {
    uninstallHotkey();
    hotkeyHandler = (e: KeyboardEvent) => {
        if (isRecordingKeybind) return;
        if (e.repeat) return;
        if (!matchesKeybind(e, getConfiguredKeybind())) return;
        e.preventDefault();
        e.stopPropagation();
        void translateSelection();
    };
    document.addEventListener("keydown", hotkeyHandler, true);
}

function uninstallHotkey() {
    if (!hotkeyHandler) return;
    document.removeEventListener("keydown", hotkeyHandler, true);
    hotkeyHandler = null;
}

export default definePlugin({
    name: "Hotkey Translate",
    description: "Translate the selected text with a hotkey (default F1).",
    tags: ["Utility", "Chat"],
    authors: [Devs.pavelinbs],
    settings,

    start() {
        installHotkey();
    },

    stop() {
        uninstallHotkey();
        isRecordingKeybind = false;
    }
});
