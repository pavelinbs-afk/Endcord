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

/** Discord FIFO send queue — abort via cancelRequest only; never force-drain mid-flight. */
const MessageQueue: {
    cancelRequest?(nonce: string): void;
    clear?(): void;
    draining?: boolean;
} = findByPropsLazy("cancelRequest", "cancelPendingSendRequests");

/** How long an async preSend plugin may block before we skip it. */
const LISTENER_TIMEOUT_MS = 5_000;

/** Mark optimistic message failed in the UI. */
export function _failSend(channelId: string, messageId?: string | null) {
    if (!channelId) return;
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

/**
 * Abort a stuck outbound send without Promise.race / force-drain thrash.
 * 1) cancelRequest(nonce) → Discord's AbortController should settle the queue item
 * 2) MESSAGE_SEND_FAILED → undim / fail the optimistic message
 * 3) if FIFO still stuck shortly after, clear() once as last resort
 */
export function _abortStuckSend(channelId: string, nonce?: string | null) {
    if (!channelId) return;

    MessageEventsLogger.warn("Aborting stuck send", channelId, nonce ?? "");

    try {
        if (nonce) MessageQueue.cancelRequest?.(nonce);
    } catch (e) {
        MessageEventsLogger.error("cancelRequest failed\n", e);
    }

    _failSend(channelId, nonce);

    window.setTimeout(() => {
        try {
            if (MessageQueue.draining) {
                MessageEventsLogger.warn("MessageQueue still draining after abort — clear()");
                MessageQueue.clear?.();
            }
        } catch (e) {
            MessageEventsLogger.error("MessageQueue.clear failed\n", e);
        }
    }, 800);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
    return value != null && typeof (value as PromiseLike<unknown>).then === "function";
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
        try {
            const ret = listener(channelId, messageObj, options, props);
            const result = isThenable(ret)
                ? await withTimeout(Promise.resolve(ret) as Promise<void | { cancel: boolean; }>, "MessageSendHandler: Listener")
                : ret;
            if (result?.cancel) return true;
        } catch (e) {
            MessageEventsLogger.error("MessageSendHandler: Listener threw\n", e);
        }
    }
    return false;
}

export async function _handlePreEdit(channelId: string, messageId: string, messageObj: MessageObject) {
    for (const listener of editListeners) {
        try {
            const ret = listener(channelId, messageId, messageObj);
            const result = isThenable(ret)
                ? await withTimeout(Promise.resolve(ret) as Promise<void | { cancel: boolean; }>, "MessageEditHandler: Listener")
                : ret;
            if (result?.cancel) return true;
        } catch (e) {
            MessageEventsLogger.error("MessageEditHandler: Listener threw\n", e);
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
