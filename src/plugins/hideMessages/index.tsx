/*
 * Endcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { findGroupChildrenByChildId, NavContextMenuPatchCallback } from "@api/ContextMenu";
import { ChannelToolbarButton } from "@api/HeaderBar";
import { isPluginEnabled } from "@api/PluginManager";
import { definePluginSettings } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import { EyeIcon } from "@components/Icons";
import { Channel, Message } from "@endcord/discord-types";
import pinDms from "@plugins/pinDms";
import { isPinned } from "@plugins/pinDms/data";
import { Devs } from "@utils/constants";
import { classNameFactory } from "@utils/css";
import { t } from "@utils/i18n";
import definePlugin, { OptionType } from "@utils/types";
import { ChannelStore, Clickable, FluxDispatcher, Menu, MessageActions, MessageStore, SelectedChannelStore, Tooltip, useEffect, useState, useStateFromStores } from "@webpack/common";

interface UserContextProps {
    channel?: Channel;
}

interface PrivateChannelsListInstance {
    forceUpdate(callback?: () => void): void;
}

interface HiddenMessage {
    channelId: string;
    message: Message;
}

const cl = classNameFactory("vc-hide-messages-");
const hiddenDmIds = new Set<string>();
const hiddenMessages = new Map<string, HiddenMessage>();
const hiddenByChannel = new Map<string, Set<string>>();
const hiddenListeners = new Set<() => void>();
let privateChannelsListInstance: PrivateChannelsListInstance | null = null;
let showHiddenDms = false;

function notifyHiddenDmsUpdate() {
    privateChannelsListInstance?.forceUpdate();
}

function notifyHiddenMessagesUpdate() {
    hiddenListeners.forEach(listener => listener());
}

function trackHidden(channelId: string, message: Message) {
    hiddenMessages.set(message.id, { channelId, message });
    let ids = hiddenByChannel.get(channelId);
    if (!ids) {
        ids = new Set();
        hiddenByChannel.set(channelId, ids);
    }
    ids.add(message.id);
    notifyHiddenMessagesUpdate();
}

function untrackHidden(messageId: string) {
    const entry = hiddenMessages.get(messageId);
    hiddenMessages.delete(messageId);
    if (!entry) return;
    const ids = hiddenByChannel.get(entry.channelId);
    ids?.delete(messageId);
    if (ids && !ids.size) hiddenByChannel.delete(entry.channelId);
}

function hiddenCount(channelId?: string | null) {
    if (!channelId) return 0;
    return hiddenByChannel.get(channelId)?.size ?? 0;
}

function restoreMessageRecord(channelId: string, message: Message) {
    try {
        if (typeof MessageActions.receiveMessage === "function") {
            MessageActions.receiveMessage(channelId, message);
            return;
        }
    } catch { /* fall through to flux */ }

    FluxDispatcher.dispatch({
        type: "MESSAGE_CREATE",
        channelId,
        message,
        optimistic: false,
        isPushNotification: false
    });
}

const hideMessage = (messageId: string, channelId: string) => {
    const stored = MessageStore.getMessage(channelId, messageId);
    if (stored) trackHidden(channelId, stored);

    FluxDispatcher.dispatch({
        type: "MESSAGE_DELETE",
        id: messageId,
        channelId,
        mlDeleted: true,
    });
};

function restoreChannel(channelId: string) {
    const ids = hiddenByChannel.get(channelId);
    if (!ids?.size) return;

    const sorted = [...ids].sort();
    for (const id of sorted) {
        const entry = hiddenMessages.get(id);
        if (!entry) continue;
        restoreMessageRecord(channelId, entry.message);
        untrackHidden(id);
    }
    notifyHiddenMessagesUpdate();
}

function restoreAllHiddenMessages() {
    for (const channelId of [...hiddenByChannel.keys()]) {
        restoreChannel(channelId);
    }
}

function toggleDm(channelId: string) {
    if (hiddenDmIds.has(channelId)) {
        hiddenDmIds.delete(channelId);
        if (!hiddenDmIds.size) showHiddenDms = false;
    } else {
        hiddenDmIds.add(channelId);
    }

    notifyHiddenDmsUpdate();
}

const messageCtxPatch: NavContextMenuPatchCallback = (children, { message }: { message: Message; }) => {
    const group = findGroupChildrenByChildId("copy-text", children);
    if (!group) return;

    group.splice(group.findIndex(c => c?.props?.id === "copy-text") + 1, 0, (
        <Menu.MenuItem
            id="vc-hidemessages"
            label={t("Hide")}
            icon={EyeIcon}
            leadingAccessory={{ type: "icon", icon: EyeIcon }}
            action={() => hideMessage(message.id, message.channel_id)}
        />
    ));
};

function restoreMenuItem(channelId: string) {
    const count = hiddenCount(channelId);
    if (!count) return null;

    return (
        <Menu.MenuItem
            id="vc-hidemessages-restore"
            label={count === 1 ? t("Restore hidden message") : t("Restore {count} hidden messages", { count })}
            icon={EyeIcon}
            leadingAccessory={{ type: "icon", icon: EyeIcon }}
            action={() => restoreChannel(channelId)}
        />
    );
}

const channelCtxPatch: NavContextMenuPatchCallback = (children, { channel }: { channel?: Channel; }) => {
    if (!channel?.id) return;
    const item = restoreMenuItem(channel.id);
    if (!item) return;

    const group = findGroupChildrenByChildId("mark-channel-read", children) ?? children;
    group.push(item);
};

const userCtxPatch: NavContextMenuPatchCallback = (children, { channel }: UserContextProps) => {
    if (!channel?.isDM()) return;

    const restore = restoreMenuItem(channel.id);
    if (restore) {
        const group = findGroupChildrenByChildId("close-dm", children) ?? children;
        group.splice(Math.max(0, group.findIndex(c => c?.props?.id === "close-dm")), 0, restore);
    }

    if (isPluginEnabled(pinDms.name) && isPinned(channel.id)) return;

    const group = findGroupChildrenByChildId("close-dm", children);
    if (!group) return;

    const hidden = hiddenDmIds.has(channel.id);

    group.splice(group.findIndex(c => c?.props?.id === "close-dm"), 0, (
        <Menu.MenuItem
            id="vc-hidemessages-dm"
            label={hidden ? t("Unhide DM") : t("Hide DM")}
            icon={EyeIcon}
            leadingAccessory={{ type: "icon", icon: EyeIcon }}
            action={() => toggleDm(channel.id)}
        />
    ));
};

const settings = definePluginSettings({
    hidePopoverButton: {
        type: OptionType.BOOLEAN,
        description: "Hide the hide button in the message popover.",
        default: false
    }
});

function useHiddenTick() {
    const [, setTick] = useState(0);
    useEffect(() => {
        const bump = () => setTick(n => n + 1);
        hiddenListeners.add(bump);
        return () => void hiddenListeners.delete(bump);
    }, []);
}

function RestoreHiddenButton() {
    useHiddenTick();
    const channelId = useStateFromStores([SelectedChannelStore], () => SelectedChannelStore.getChannelId());
    const count = hiddenCount(channelId);
    if (!channelId || !count) return null;

    const label = count === 1 ? t("Restore hidden message") : t("Restore {count} hidden messages", { count });

    return (
        <ChannelToolbarButton
            icon={EyeIcon}
            tooltip={label}
            onClick={() => restoreChannel(channelId)}
        />
    );
}

export default definePlugin({
    name: "HideMessages",
    description: "Hide messages and DMs locally. Restore hidden messages without restarting.",
    dependencies: ["MessagePopoverAPI", "HeaderBarAPI"],
    tags: ["Chat", "Utility"],
    authors: [Devs.rootpoi, Devs.kraethis, Devs.ewlle, Devs.pavelinbs],
    patches: [
        {
            find: '"dm-quick-launcher"===',
            replacement: [
                {
                    match: /render\(\)\{/,
                    replace: "$&this.props.privateChannelIds=$self.filterPrivateChannelIds(this.props.privateChannelIds,this);"
                },
                {
                    match: /renderRow=\i=>\{/,
                    replace: "$&this.props.privateChannelIds=$self.filterPrivateChannelIds(this.props.privateChannelIds,this);"
                },
                {
                    match: /renderDM=\(\i,\i\)=>\{/,
                    replace: "$&this.props.privateChannelIds=$self.filterPrivateChannelIds(this.props.privateChannelIds,this);"
                },
                {
                    match: /#{intl::DIRECT_MESSAGES}\)\}\),/,
                    replace: "$&$self.renderHiddenMessagesToggle(),"
                }
            ]
        }
    ],
    contextMenus: {
        "message": messageCtxPatch,
        "channel-context": channelCtxPatch,
        "thread-context": channelCtxPatch,
        "gdm-context": channelCtxPatch,
        "user-context": userCtxPatch
    },
    settings,
    headerBarButton: {
        icon: EyeIcon,
        location: "channeltoolbar",
        render: RestoreHiddenButton
    },
    stop() {
        restoreAllHiddenMessages();
        hiddenDmIds.clear();
        showHiddenDms = false;
        notifyHiddenDmsUpdate();
        privateChannelsListInstance = null;
    },
    filterPrivateChannelIds(privateChannelIds: string[], instance?: PrivateChannelsListInstance) {
        privateChannelsListInstance = instance ?? privateChannelsListInstance;
        return showHiddenDms ? privateChannelIds : privateChannelIds.filter(id => !hiddenDmIds.has(id));
    },
    renderHiddenMessagesToggle: ErrorBoundary.wrap(() => {
        const hasHiddenDms = hiddenDmIds.size > 0;
        const label = !hasHiddenDms ? "No Hidden DMs" : showHiddenDms ? "Hide Hidden DMs" : "Show Hidden DMs";

        return (
            <Tooltip text={label}>
                {tooltipProps => (
                    <Clickable
                        {...tooltipProps}
                        className={cl("eye")}
                        role="button"
                        tabIndex={0}
                        aria-label={label}
                        aria-disabled={!hasHiddenDms}
                        onClick={event => {
                            event.preventDefault();
                            event.stopPropagation();
                            if (!hasHiddenDms) return;
                            showHiddenDms = !showHiddenDms;
                            notifyHiddenDmsUpdate();
                        }}
                    >
                        <EyeIcon width={14} height={14} />
                    </Clickable>
                )}
            </Tooltip>
        );
    }, { noop: true }),
    messagePopoverButton: {
        icon: EyeIcon,
        render(message: Message) {
            if (settings.store.hidePopoverButton) return null;
            return {
                label: t("Hide"),
                icon: EyeIcon,
                message,
                channel: ChannelStore.getChannel(message.channel_id),
                onClick: () => hideMessage(message.id, message.channel_id)
            };
        }
    }
});
