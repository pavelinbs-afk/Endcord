/*
 * Endcord, a Discord client mod
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { Channel, CloudUpload, CustomEmoji, Message } from "@endcord/discord-types";
import { Logger } from "@utils/Logger";
import { findByPropsLazy } from "@webpack";
import { FluxDispatcher, MessageStore } from "@webpack/common";
import type { Promisable } from "type-fest";

const MessageEventsLogger = new Logger("MessageEvents", "#e5c890");

/** Discord's FIFO send queue — hangs with draining=true if a REST POST never settles. */
const MessageQueue: {
    cancelRequest(nonce: string): void;
    draining?: boolean;
    _drainIfNecessary?(): void;
} = findByPropsLazy("cancelRequest", "cancelPendingSendRequests");

/** PreSend/preEdit listeners must not block Discord forever (modals, hung fetches, etc.). */
const LISTENER_TIMEOUT_MS = 8_000;

/** Clear a stuck optimistic/pending send when network never answers. */
export function _failSend(channelId: string, messageId?: string | null) {
    if (!channelId) return;

    // Abort the in-flight HTTP send and unstick MessageQueue. Promise.race timeouts alone
    // leave draining=true, so every later send sits forever in the FIFO.
    try {
        if (messageId) MessageQueue.cancelRequest(messageId);
        if (MessageQueue.draining) {
            MessageQueue.draining = false;
            MessageQueue._drainIfNecessary?.();
        }
    } catch (e) {
        MessageEventsLogger.error("Failed to unblock MessageQueue\n", e);
    }

    try {
        FluxDispatcher.dispatch({
            type: "MESSAGE_SEND_FAILED",
            channelId,
            messageId: messageId || undefined,
        });
    } catch (e) {
        MessageEventsLogger.error("Failed to dispatch MESSAGE_SEND_FAILED\n", e);
    }
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T | void> {
    return new Promise(resolve => {
        const timer = setTimeout(() => {
            MessageEventsLogger.error(`${label} timed out after ${LISTENER_TIMEOUT_MS}ms — continuing send`);
            resolve(undefined);
        }, LISTENER_TIMEOUT_MS);

        promise.then(
            value => {
                clearTimeout(timer);
                resolve(value);
            },
            error => {
                clearTimeout(timer);
                MessageEventsLogger.error(`${label} threw\n`, error);
                resolve(undefined);
            }
        );
    });
}

export interface MessageObject {
    content: string,
    validNonShortcutEmojis: CustomEmoji[];
    invalidEmojis: any[];
    tts: boolean;
}

export interface MessageContentOptions {
    content?: string;
    channelId?: string;
    command?: unknown | null;
    isGif?: boolean;
    stickers?: string[];
    uploads?: CloudUpload[];
    alsoForwardToChannelId?: string;

    // If you end up using these, update their type
    scheduledTimestamp?: unknown;
    mediaMention?: unknown;
}

export interface SendMessageOptions extends MessageContentOptions {
    messageReference?: Message["messageReference"];
    allowedMentions?: {
        parse: string[];
        repliedUser: boolean;
    };
    location: string;
    stickerIds?: string[];
    /** Extra files from preSend listeners; merged into the draft uploads before send */
    attachmentsToUpload?: CloudUpload[];
}

export interface SendMessageProps {
    hasStickers: boolean;
    hasAttachments: boolean;
    content: string;
    channel: Channel;
    type?: any;
    openWarningPopout: (props: any) => any;
}

export type MessageSendListener = (channelId: string, messageObj: MessageObject, options: SendMessageOptions, props: SendMessageProps) => Promisable<void | { cancel: boolean; }>;
export type MessageEditListener = (channelId: string, messageId: string, messageObj: MessageObject) => Promisable<void | { cancel: boolean; }>;

const sendListeners = new Set<MessageSendListener>();
const editListeners = new Set<MessageEditListener>();

export async function _handlePreSend(channelId: string, messageObj: MessageObject, options: SendMessageOptions, props: SendMessageProps) {
    for (const listener of sendListeners) {
        const result = await withTimeout(
            Promise.resolve().then(() => listener(channelId, messageObj, options, props)),
            "MessageSendHandler: Listener"
        );
        if (result?.cancel) {
            return true;
        }
    }
    return false;
}

export async function _handlePreEdit(channelId: string, messageId: string, messageObj: MessageObject) {
    for (const listener of editListeners) {
        const result = await withTimeout(
            Promise.resolve().then(() => listener(channelId, messageId, messageObj)),
            "MessageEditHandler: Listener"
        );
        if (result?.cancel) {
            return true;
        }
    }
    return false;
}

/**
 * Note: This event fires off before a message is sent, allowing you to edit the message.
 */
export function addMessagePreSendListener(listener: MessageSendListener) {
    sendListeners.add(listener);
    return listener;
}
/**
 * Note: This event fires off before a message's edit is applied, allowing you to further edit the message.
 */
export function addMessagePreEditListener(listener: MessageEditListener) {
    editListeners.add(listener);
    return listener;
}
export function removeMessagePreSendListener(listener: MessageSendListener) {
    return sendListeners.delete(listener);
}
export function removeMessagePreEditListener(listener: MessageEditListener) {
    return editListeners.delete(listener);
}


// Message clicks
export type MessageClickListener = (message: Message, channel: Channel, event: MouseEvent) => void;

const listeners = new Set<MessageClickListener>();

export function _handleClick(message: Message, channel: Channel, event: MouseEvent) {
    // message object may be outdated, so (try to) fetch latest one
    message = MessageStore.getMessage(channel.id, message.id) ?? message;
    for (const listener of listeners) {
        try {
            listener(message, channel, event);
        } catch (e) {
            MessageEventsLogger.error("MessageClickHandler: Listener encountered an unknown error\n", e);
        }
    }
}

export function addMessageClickListener(listener: MessageClickListener) {
    listeners.add(listener);
    return listener;
}

export function removeMessageClickListener(listener: MessageClickListener) {
    return listeners.delete(listener);
}
