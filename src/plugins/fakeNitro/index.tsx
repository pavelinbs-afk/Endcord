/*
 * Endcord, a Discord client mod
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { addMessagePreEditListener, addMessagePreSendListener, removeMessagePreEditListener, removeMessagePreSendListener } from "@api/MessageEvents";
import { definePluginSettings } from "@api/Settings";
import { EndcordModal } from "@components/EndcordModal";
import { Paragraph } from "@components/Paragraph";
import type { Emoji, Message, RenderModalProps, Sticker } from "@endcord/discord-types";
import { StickerFormatType } from "@endcord/discord-types/enums";
import { ApngBlendOp, ApngDisposeOp, parseAPNG } from "@utils/apng";
import { Devs } from "@utils/constants";
import { getCurrentGuild } from "@utils/discord";
import { t } from "@utils/i18n";
import { Logger } from "@utils/Logger";
import { parseUrl } from "@utils/misc";
import definePlugin, { OptionType } from "@utils/types";
import { findByCodeLazy, findByPropsLazy, proxyLazyWebpack } from "@webpack";
import { ChannelStore, DraftType, EmojiStore, FluxDispatcher, GuildMemberStore, IconUtils, openModal, PermissionsBits, PermissionStore, StickersStore, UploadHandler, UserSettingsActionCreators, UserSettingsProtoStore, UserStore } from "@webpack/common";
import { applyPalette, GIFEncoder, quantize } from "gifenc";

const BINARY_READ_OPTIONS = findByPropsLazy("readerFactory");

function searchProtoClassField(localName: string, protoClass: any) {
    const field = protoClass?.fields?.find((field: any) => field.localName === localName);
    if (!field) return;

    const fieldGetter = Object.values(field).find(value => typeof value === "function") as any;
    return fieldGetter?.();
}

const PreloadedUserSettingsActionCreators = proxyLazyWebpack(() => UserSettingsActionCreators.PreloadedUserSettingsActionCreators);
const AppearanceSettingsActionCreators = proxyLazyWebpack(() => searchProtoClassField("appearance", PreloadedUserSettingsActionCreators.ProtoClass));
const ClientThemeSettingsActionsCreators = proxyLazyWebpack(() => searchProtoClassField("clientThemeSettings", AppearanceSettingsActionCreators));

const isUnusableRoleSubscriptionEmoji = findByCodeLazy(".getUserIsAdmin(");

const enum EmojiIntentions {
    REACTION,
    STATUS,
    COMMUNITY_CONTENT,
    CHAT,
    GUILD_STICKER_RELATED_EMOJI,
    GUILD_ROLE_BENEFIT_EMOJI,
    COMMUNITY_CONTENT_ONLY,
    SOUNDBOARD,
    VOICE_CHANNEL_TOPIC,
    GIFT,
    AUTO_SUGGESTION,
    POLLS
}

const IS_BYPASSEABLE_INTENTION = `[${EmojiIntentions.CHAT},${EmojiIntentions.GUILD_STICKER_RELATED_EMOJI}].includes(fakeNitroIntention)`;

const fakeNitroEmojiRegex = /\/emojis\/(\d+?)\.(png|webp|gif)/;
const fakeNitroStickerRegex = /\/stickers\/(\d+?)\./;
const fakeNitroGifStickerRegex = /\/attachments\/\d+?\/\d+?\/(\d+?)\.gif/;
const hyperLinkRegex = /\[.+?\]\((https?:\/\/.+?)\)/;
const hyperLinkOnlyRegex = new RegExp(`^${hyperLinkRegex.source}$`);

const logger = new Logger("FakeNitro");

const settings = definePluginSettings({
    enableEmojiBypass: {
        description: "Allows sending fake emojis (also bypasses missing permission to use custom emojis)",
        type: OptionType.BOOLEAN,
        default: true,
        restartNeeded: true
    },
    emojiSize: {
        description: "Size of the emojis when sending",
        type: OptionType.SLIDER,
        default: 48,
        markers: [32, 48, 56, 64, 96, 128, 160, 256, 512]
    },
    transformEmojis: {
        description: "Whether to transform fake emojis into real ones",
        type: OptionType.BOOLEAN,
        default: true,
        restartNeeded: true
    },
    enableStickerBypass: {
        description: "Allows sending fake stickers (also bypasses missing permission to use stickers)",
        type: OptionType.BOOLEAN,
        default: true,
        restartNeeded: true
    },
    stickerSize: {
        description: "Size of the stickers when sending",
        type: OptionType.SLIDER,
        default: 160,
        markers: [32, 64, 128, 160, 256, 512]
    },
    transformStickers: {
        description: "Whether to transform fake stickers into real ones",
        type: OptionType.BOOLEAN,
        default: true,
        restartNeeded: true
    },
    transformCompoundSentence: {
        description: "Whether to transform fake stickers and emojis in compound sentences (sentences with more content than just the fake emoji or sticker link)",
        type: OptionType.BOOLEAN,
        default: false
    },
    enableStreamQualityBypass: {
        description: "Allow streaming in nitro quality",
        type: OptionType.BOOLEAN,
        default: true,
        restartNeeded: true
    },
    useHyperLinks: {
        description: "Whether to use hyperlinks when sending fake emojis and stickers",
        type: OptionType.BOOLEAN,
        default: true
    },
    hyperLinkText: {
        description: "What text the hyperlink should use. {{NAME}} will be replaced with the emoji/sticker name.",
        type: OptionType.STRING,
        default: "{{NAME}}"
    },
    disableEmbedPermissionCheck: {
        description: "Whether to disable the embed permission check when sending fake emojis and stickers",
        type: OptionType.BOOLEAN,
        default: false
    }
});

function getGifSticker(url: string) {
    const match = url.match(fakeNitroGifStickerRegex);
    return match && StickersStore.getStickerById(match[1]);
}

function isStickerLink(url: string) {
    return fakeNitroStickerRegex.test(url) || !!getGifSticker(url);
}

function getStickerId(url: string) {
    return url.match(fakeNitroStickerRegex)?.[1] ?? getGifSticker(url)?.id;
}

function getFakeSticker(item: string) {
    const imgMatch = item.match(fakeNitroStickerRegex);
    if (imgMatch) {
        const stickerName = StickersStore.getStickerById(imgMatch[1])?.name ?? parseUrl(item)?.searchParams.get("name") ?? "FakeNitroSticker";
        return {
            format_type: 1,
            id: imgMatch[1],
            name: stickerName,
            fake: true
        };
    }

    const sticker = getGifSticker(item);
    if (sticker) {
        return {
            format_type: 2,
            id: sticker.id,
            name: sticker.name,
            fake: true
        };
    }

    return null;
}

/** Message content items that are rendered as fake stickers */
function getStickerContentItems(content: string) {
    const contentItems = content.split(/\s/);

    let items: string[] = [];
    if (settings.store.transformCompoundSentence || contentItems.length === 1) {
        items = contentItems;
    } else if (hyperLinkOnlyRegex.test(content)) {
        items = [content];
    }

    return items.filter(item => {
        // Links wrapped in <> have their embed suppressed, so they are kept as plain links
        if (item.includes("<http")) {
            return false;
        }

        return settings.store.transformCompoundSentence || item.startsWith("http") || hyperLinkRegex.test(item);
    });
}

function transformLink(node: any, stickerItems: string[]) {
    if (node.type !== "link" && node.type !== "attachmentLink") {
        return node;
    }

    const target: string = node.target ?? node.attachmentUrl ?? node.value?.url;
    if (!target) return node;

    if (settings.store.transformStickers) {
        // Only remove the link if it is rendered as a sticker, otherwise the message could end up blank
        const stickerId = getStickerId(target);
        if (stickerId && stickerItems.some(item => getStickerId(item) === stickerId)) {
            return [];
        }
    }

    const match = settings.store.transformEmojis && target.match(fakeNitroEmojiRegex);
    if (!match) {
        return node;
    }

    const [, id, extension] = match;
    const params = parseUrl(target)?.searchParams;
    const name = EmojiStore.getCustomEmojiById(id)?.name ?? params?.get("name") ?? "FakeNitroEmoji";
    const emoji = {
        name: `:${name}:`,
        animated: extension === "gif" || params?.get("animated") === "true",
        fake: true
    };

    // New Discord markdown AST
    if (node.value) {
        return {
            type: "emoji",
            value: {
                type: "custom",
                value: { ...emoji, id }
            }
        };
    }

    // Legacy markdown AST
    return { type: "customEmoji", emojiId: id, ...emoji };
}

function hasPermission(channelId: string, permission: bigint) {
    const channel = ChannelStore.getChannel(channelId);

    if (!channel || channel.isPrivate()) return true;

    return PermissionStore.can(permission, channel);
}

const hasExternalEmojiPerms = (channelId: string) => hasPermission(channelId, PermissionsBits.USE_EXTERNAL_EMOJIS);
const hasExternalStickerPerms = (channelId: string) => hasPermission(channelId, PermissionsBits.USE_EXTERNAL_STICKERS);
const hasEmbedPerms = (channelId: string) => hasPermission(channelId, PermissionsBits.EMBED_LINKS);
const hasAttachmentPerms = (channelId: string) => hasPermission(channelId, PermissionsBits.ATTACH_FILES);

function getWordBoundary(origStr: string, offset: number) {
    return (!origStr[offset] || /\s/.test(origStr[offset])) ? "" : " ";
}

function CannotEmbedNoticeModal({ modalProps, resolve }: { modalProps: RenderModalProps; resolve: (value: boolean) => void; }) {
    const s = settings.use(["disableEmbedPermissionCheck"]);
    const finish = (ok: boolean) => {
        resolve(ok);
        modalProps.onClose();
    };
    return (
        <EndcordModal
            {...modalProps}
            size="sm"
            title={t("Hold on!")}
            actions={[
                {
                    text: t("Cancel"),
                    variant: "secondary",
                    onClick: () => finish(false)
                },
                {
                    text: t("Send Anyway"),
                    variant: "primary",
                    onClick: () => finish(true)
                }
            ]}
        >
            <Paragraph>
                {t("You are trying to send/edit a message that contains a FakeNitro emoji or sticker, however you do not have permissions to embed links in the current channel. Are you sure you want to send this message? Your FakeNitro items will appear as a link only.")}
            </Paragraph>
            <label style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 12, cursor: "pointer" }}>
                <input
                    type="checkbox"
                    checked={s.disableEmbedPermissionCheck === true}
                    onChange={e => { s.disableEmbedPermissionCheck = e.currentTarget.checked; }}
                />
                <span>{t("Don't ask again")}</span>
            </label>
        </EndcordModal>
    );
}

function showCannotEmbedNotice() {
    return new Promise<boolean>(resolve => {
        let settled = false;
        const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            resolve(ok);
        };
        // Broken/missing modal must not hang MessageEvents forever
        const timer = setTimeout(() => finish(false), 10_000);
        openModal(props => (
            <CannotEmbedNoticeModal
                modalProps={{
                    ...props,
                    onClose: () => {
                        clearTimeout(timer);
                        finish(false);
                        props.onClose();
                    }
                }}
                resolve={ok => {
                    clearTimeout(timer);
                    finish(ok);
                }}
            />
        ));
    });
}

export default definePlugin({
    name: "FakeNitro",
    authors: [Devs.rootpoi, Devs.pavelinbs],
    description: "Allows you to send fake emojis/stickers, use nitro themes, and stream in nitro quality",
    tags: ["Emotes", "Appearance", "Customisation", "Chat"],
    dependencies: ["MessageEventsAPI"],

    settings,

    patches: [
        // Nitro perk checks in ProductCatalog. `.` gaps tolerate both `fn(Perk,u)` and `(0,mod.fn)(Perk,u)`
        {
            find: '"ProductCatalog.tsx"',
            replacement: [
                {
                    match: /(?<=\{)(?=return.{0,40}\(\i\.\i\.STICKERS_EVERYWHERE,\i\)\})/,
                    replace: "return true;",
                    predicate: () => settings.store.enableStickerBypass
                },
                {
                    match: /(?<=\{)(?=return.{0,40}\(\i\.\i\.INCREASED_VIDEO_UPLOAD_QUALITY,\i\)\})/,
                    replace: "return true;",
                    predicate: () => settings.store.enableStreamQualityBypass
                },
                {
                    // Stream quality: `function (quality, user){return"high"===quality?...}`
                    match: /(?<=\{)(?=return"high"===\i\?)/,
                    replace: "return true;",
                    predicate: () => settings.store.enableStreamQualityBypass
                },
                {
                    match: /(?<=\{)(?=return.{0,40}\(\i\.\i\.CLIENT_THEMES,\i\)\})/,
                    replace: "return true;"
                },
                {
                    match: /(?<=\{)(?=return.{0,40}\(\i\.\i\.APP_ICONS,\i\)\})/,
                    replace: "return true;"
                },
                // Collectibles: avatar decorations, profile effects, nameplates, frames
                {
                    match: /(?<=\{)(?=return.{0,40}\(\i\.\i\.PREMIUM_COLLECTIBLES,\i\)\})/,
                    replace: "return true;"
                },
                {
                    match: /(?<=\{)(?=return.{0,40}\(\i\.\i\.ANIMATED_AVATAR,\i\)\})/,
                    replace: "return true;"
                },
                {
                    match: /(?<=\{)(?=return.{0,40}\(\i\.\i\.PROFILE_PREMIUM_FEATURES,\i\)\})/,
                    replace: "return true;"
                }
            ]
        },
        // Older Discord: named canUse* helpers (still present on some channels)
        {
            find: "canUseCustomStickersEverywhere:",
            noWarn: true,
            replacement: [
                {
                    match: /canUseCustomStickersEverywhere:/,
                    replace: "$&()=>true,_$&",
                    predicate: () => settings.store.enableStickerBypass,
                    noWarn: true
                },
                {
                    match: /canUseHighVideoUploadQuality:/,
                    replace: "$&()=>true,_$&",
                    predicate: () => settings.store.enableStreamQualityBypass,
                    noWarn: true
                },
                {
                    match: /canStreamQuality:/,
                    replace: "$&()=>true,_$&",
                    predicate: () => settings.store.enableStreamQualityBypass,
                    noWarn: true
                },
                {
                    match: /canUseClientThemes:/,
                    replace: "$&()=>true,_$&",
                    noWarn: true
                },
                {
                    match: /canUsePremiumAppIcons:/,
                    replace: "$&()=>true,_$&",
                    noWarn: true
                }
            ]
        },
        // Patch the emoji picker in voice calls to not be bypassed by fake nitro
        {
            find: '.getByName("fork_and_knife")',
            predicate: () => settings.store.enableEmojiBypass,
            replacement: {
                match: ".CHAT",
                replace: ".STATUS"
            }
        },
        {
            find: ".GUILD_SUBSCRIPTION_UNAVAILABLE;",
            group: true,
            predicate: () => settings.store.enableEmojiBypass,
            replacement: [
                {
                    // Create a variable for the intention of using the emoji
                    match: /(?<=\.USE_EXTERNAL_EMOJIS.+?;)(?<=intention:(\i).+?)/,
                    replace: (_, intention) => `const fakeNitroIntention=${intention};`
                },
                {
                    // Disallow the emoji for external if the intention doesn't allow it
                    match: /&&!\i&&!\i(?=\)return \i\.\i\.DISALLOW_EXTERNAL;)/,
                    replace: m => `${m}&&!${IS_BYPASSEABLE_INTENTION}`
                },
                {
                    // Disallow the emoji for unavailable if the intention doesn't allow it
                    match: /!\i\.available(?=\)return \i\.\i\.GUILD_SUBSCRIPTION_UNAVAILABLE;)/,
                    replace: m => `${m}&&!${IS_BYPASSEABLE_INTENTION}`
                },
                {
                    // Disallow the emoji for premium locked if the intention doesn't allow it
                    match: /(?<=!\(\i\|\|)\i\.\i\.canUseEmojisEverywhere\(\i\)/,
                    replace: check => `(${check}||${IS_BYPASSEABLE_INTENTION})`
                },
                {
                    // Allow animated emojis to be used if the intention allows it
                    match: /(?<=\|\|)\i\.\i\.canUseAnimatedEmojis\(\i\)/,
                    replace: m => `(${m}||${IS_BYPASSEABLE_INTENTION})`
                }
            ]
        },
        // Allows the usage of subscription-locked emojis
        {
            find: ".getUserIsAdmin(",
            replacement: {
                match: /(function(?: \i)?\(\i,\i)\){(.{0,250}.getUserIsAdmin\(.+?return!1})/,
                replace: (_, rest1, rest2) => `${rest1},fakeNitroOriginal){if(!fakeNitroOriginal)return false;${rest2}`
            }
        },
        // Make stickers always available
        {
            find: '"SENDABLE"',
            predicate: () => settings.store.enableStickerBypass,
            replacement: {
                match: /\i\.available\?/,
                replace: "true?"
            }
        },
        // Remove boost requirements to stream with high quality
        {
            find: "#{intl::STREAM_FPS_OPTION}",
            predicate: () => settings.store.enableStreamQualityBypass,
            replacement: {
                match: /guildPremiumTier:(?:\i\.\i\.TIER_\d|\d),?/g,
                replace: ""
            }
        },
        {
            find: '"UserSettingsProtoStore"',
            replacement: [
                {
                    // Overwrite incoming connection settings proto with our local settings
                    match: /(?<=CONNECTION_OPEN:function\((\i)\){)/,
                    replace: (_, props) => `$self.handleProtoChange(${props}.userSettingsProto,${props}.user);`
                },
                {
                    // Overwrite non local proto changes with our local settings
                    match: /let{settings:/,
                    replace: "arguments[0].local||$self.handleProtoChange(arguments[0].settings.proto);$&"
                }
            ]
        },
        // Call our function to handle changing the gradient theme when selecting a new one
        {
            find: ",updateTheme(",
            replacement: {
                match: /(function(?: \i)?\(\i\){let{backgroundGradientPresetId:(\i).+?)(\i\.\i\.updateAsync.+?theme=(.+?),.+?},\i\))/,
                replace: (_, rest, backgroundGradientPresetId, originalCall, theme) => `${rest}$self.handleGradientThemeSelect(${backgroundGradientPresetId},${theme},()=>${originalCall});`
            }
        },
        // Allow users to use custom client themes
        {
            find: ".CLIENT_THEMES_EDITOR?",
            replacement: {
                match: /(?<=\i=)\(0,\i\.\i\)\(\i\.\i\.TIER_2\)(?=,|;)/g,
                replace: "true"
            }
        },
        {
            find: '["strong","em","u","text","inlineCode","s","spoiler"]',
            predicate: () => settings.store.transformEmojis || settings.store.transformStickers,
            replacement: [
                {
                    match: /\(\{ast:(\i)(?=,inline:\i,.{0,70}?messageContent:(\i))/,
                    replace: "({ast:$self.transformAst($1,$2)"
                },
                {
                    // Fallback when messageContent is not in the same object literal
                    match: /\(\{ast:(\i)(?=,inline:\i)/,
                    replace: "({ast:$self.transformAst($1,void 0)",
                    noWarn: true
                }
            ]
        },
        {
            find: "#{intl::UNABLE_TO_PARSE_CONTENT}",
            predicate: () => settings.store.transformEmojis || settings.store.transformStickers,
            replacement: [
                {
                    match: /\i\?\.ast\?\?\i(?<=let{content:(\i),parsed:.+?)/,
                    replace: "$self.transformAst($&,$1)"
                },
                {
                    // Forward the fake flag to the emoji popout when using native Markdown.
                    predicate: () => settings.store.transformEmojis,
                    match: /emojiId:String\((\i)\.id\),jumboable:/,
                    replace: "fake:$1.fake,$&"
                }
            ]
        },
        {
            find: "}renderStickersAccessories(",
            replacement: [
                {
                    // Call our function to decide whether the embed should be ignored or not
                    predicate: () => settings.store.transformEmojis || settings.store.transformStickers,
                    match: /(renderEmbeds\((\i)\){)(.+?embeds\.map\(\((\i),\i\)?=>{)/,
                    replace: (_, rest1, message, rest2, embed) => `${rest1}const fakeNitroMessage=${message};${rest2}if($self.shouldIgnoreEmbed(${embed},fakeNitroMessage))return null;`
                },
                {
                    // Patch the stickers array to add fake nitro stickers
                    predicate: () => settings.store.transformStickers,
                    match: /renderStickersAccessories\((\i)\){let (\i)=\(0,\i\.\i\)\(\i\).+?;/,
                    replace: (m, message, stickers) => `${m}${stickers}=$self.patchFakeNitroStickers(${stickers},${message});`
                },
                {
                    // Filter attachments to remove fake nitro stickers or emojis
                    predicate: () => settings.store.transformStickers,
                    match: /renderAttachments\(\i\){.+?{attachments:(\i).+?;/,
                    replace: (m, attachments) => `${m}${attachments}=$self.filterAttachments(${attachments});`
                }
            ]
        },
        // Separate patch for allowing using custom app icons
        {
            find: "getCurrentDesktopIcon(),",
            replacement: {
                match: /\i\.\i\.isPremium\(\i\.\i\.getCurrentUser\(\)\)/,
                replace: "true"
            }
        },
        // Make all Soundboard sounds available
        {
            find: 'type:"GUILD_SOUNDBOARD_SOUND_CREATE"',
            replacement: {
                match: /(?<=type:"(?:SOUNDBOARD_SOUNDS_RECEIVED|GUILD_SOUNDBOARD_SOUND_CREATE|GUILD_SOUNDBOARD_SOUND_UPDATE|GUILD_SOUNDBOARD_SOUNDS_UPDATE)".+?available:)\i\.available/g,
                replace: "true"
            }
        }
    ],

    get guildId() {
        return getCurrentGuild()?.id;
    },

    getRealPremiumType(): number {
        const user = UserStore?.getCurrentUser();
        if (!user) return 0;
        return (user as any)._realPremiumType ?? user.premiumType ?? 0;
    },

    get canUseEmotes() {
        return this.getRealPremiumType() > 0;
    },

    get canUseStickers() {
        return this.getRealPremiumType() > 1;
    },

    handleProtoChange(proto: any, user: any) {
        try {
            if (proto == null || typeof proto === "string") return;

            const premiumType = this.getRealPremiumType();

            if (premiumType !== 2) {
                proto.appearance ??= AppearanceSettingsActionCreators.create();

                const protoStoreAppearenceSettings = UserSettingsProtoStore.settings.appearance;
                if (!protoStoreAppearenceSettings) return;

                // Copy every local appearance field (usernameStyle, fontSize, theme, clientThemeSettings...) onto the incoming
                // proto, so the server's copy, which lacks the Nitro fields, doesn't overwrite them
                const fieldsToPreserve = [
                    "theme",
                    "clientThemeSettings",
                    "usernameStyle",
                    "fontSize",
                    "messageDisplayCompact",
                    "mobileRedesignDisabled",
                    "developerMode",
                ];
                for (const field of fieldsToPreserve) {
                    const val = (protoStoreAppearenceSettings as any)[field];
                    if (val != null) {
                        (proto.appearance)[field] = val;
                    }
                }
            }
        } catch (err) {
            new Logger("FakeNitro").error(err);
        }
    },

    handleGradientThemeSelect(backgroundGradientPresetId: number | undefined, theme: number, original: () => void) {
        const premiumType = this.getRealPremiumType();
        if (premiumType === 2 || backgroundGradientPresetId == null) return original();

        if (!PreloadedUserSettingsActionCreators || !AppearanceSettingsActionCreators || !ClientThemeSettingsActionsCreators || !BINARY_READ_OPTIONS) return;

        const currentAppearanceSettings = PreloadedUserSettingsActionCreators.getCurrentValue().appearance;

        const newAppearanceProto = currentAppearanceSettings != null
            ? AppearanceSettingsActionCreators.fromBinary(AppearanceSettingsActionCreators.toBinary(currentAppearanceSettings), BINARY_READ_OPTIONS)
            : AppearanceSettingsActionCreators.create();

        newAppearanceProto.theme = theme;

        const clientThemeSettingsDummy = ClientThemeSettingsActionsCreators.create({
            backgroundGradientPresetId: {
                value: backgroundGradientPresetId
            }
        });

        newAppearanceProto.clientThemeSettings ??= clientThemeSettingsDummy;
        newAppearanceProto.clientThemeSettings.backgroundGradientPresetId = clientThemeSettingsDummy.backgroundGradientPresetId;

        const proto = PreloadedUserSettingsActionCreators.ProtoClass.create();
        proto.appearance = newAppearanceProto;

        FluxDispatcher.dispatch({
            type: "USER_SETTINGS_PROTO_UPDATE",
            local: true,
            partial: true,
            settings: {
                type: 1,
                proto
            }
        });
    },

    patchFakeNitroStickers(stickers: Array<any>, message: Message) {
        const gifAttachmentUrls = message.attachments
            .filter(attachment => attachment.content_type === "image/gif")
            .map(attachment => attachment.url);

        for (const item of [...getStickerContentItems(message.content), ...gifAttachmentUrls]) {
            const sticker = getFakeSticker(item);
            if (sticker) {
                stickers.push(sticker);
            }
        }

        return stickers;
    },

    shouldIgnoreEmbed(embed: Message["embeds"][number], message: Message) {
        try {
            const contentItems = message.content.split(/\s/);
            if (contentItems.length > 1 && !settings.store.transformCompoundSentence && !hyperLinkOnlyRegex.test(message.content)) return false;

            switch (embed.type) {
                case "image": {
                    const url = embed.url ?? embed.image?.url;
                    if (!url) return false;
                    if (
                        !settings.store.transformCompoundSentence
                        && !contentItems.some(item => item === url || item.match(hyperLinkRegex)?.[1] === url)
                        && !hyperLinkOnlyRegex.test(message.content)
                    ) return false;

                    if (settings.store.transformEmojis) {
                        if (fakeNitroEmojiRegex.test(url)) return true;
                    }

                    if (settings.store.transformStickers && isStickerLink(url)) {
                        return true;
                    }

                    break;
                }
            }
        } catch (e) {
            logger.error("Error in shouldIgnoreEmbed:", e);
        }

        return false;
    },

    filterAttachments(attachments: Message["attachments"]) {
        return attachments.filter(attachment =>
            attachment.content_type !== "image/gif" || !getGifSticker(attachment.url)
        );
    },

    transformAst(ast: any[], content: string | undefined) {
        try {
            if (!settings.store.transformCompoundSentence && ast.length > 1) {
                return ast;
            }

            const stickerItems = getStickerContentItems(content ?? "");
            return ast.flatMap(node => {
                if (node.type !== "paragraph" || !Array.isArray(node.value)) {
                    return transformLink(node, stickerItems);
                }

                if (!settings.store.transformCompoundSentence && node.value.length > 1) {
                    return node;
                }

                const value = node.value.flatMap((child: any) => transformLink(child, stickerItems));
                return value.length ? { ...node, value } : [];
            });
        } catch (e) {
            logger.error("Error transforming AST:", e);
        }

        return ast;
    },

    getStickerLink({ format_type, id }: Sticker) {
        const ext = format_type === StickerFormatType.GIF ? "gif" : "png";
        return `https://media.discordapp.net/stickers/${id}.${ext}?size=${settings.store.stickerSize}`;
    },

    async sendAnimatedSticker(stickerLink: string, stickerId: string, channelId: string) {

        const { frames, width, height } = await fetch(stickerLink)
            .then(res => res.arrayBuffer())
            .then(parseAPNG);

        const gif = GIFEncoder();
        const resolution = settings.store.stickerSize;

        const canvas = document.createElement("canvas");
        canvas.width = resolution;
        canvas.height = resolution;

        const ctx = canvas.getContext("2d", {
            willReadFrequently: true
        })!;

        const scale = resolution / Math.max(width, height);
        ctx.scale(scale, scale);

        let previousFrameData: ImageData;

        for (const frame of frames) {
            const { left, top, width, height, img, delay, blendOp, disposeOp } = frame;

            previousFrameData = ctx.getImageData(left, top, width, height);

            if (blendOp === ApngBlendOp.SOURCE) {
                ctx.clearRect(left, top, width, height);
            }

            ctx.drawImage(img, left, top, width, height);

            const { data } = ctx.getImageData(0, 0, resolution, resolution);

            const palette = quantize(data, 256);
            const index = applyPalette(data, palette);

            gif.writeFrame(index, resolution, resolution, {
                transparent: true,
                palette,
                delay
            });

            if (disposeOp === ApngDisposeOp.BACKGROUND) {
                ctx.clearRect(left, top, width, height);
            } else if (disposeOp === ApngDisposeOp.PREVIOUS) {
                ctx.putImageData(previousFrameData, left, top);
            }
        }

        gif.finish();

        const file = new File([gif.bytesView() as Uint8Array<ArrayBuffer>], `${stickerId}.gif`, { type: "image/gif" });
        UploadHandler.promptToUpload([file], ChannelStore.getChannel(channelId), DraftType.ChannelMessage);
    },

    canUseEmote(e: Emoji, channelId: string) {
        if (e.type === 0) return true;
        if (e.available === false) return false;

        if (isUnusableRoleSubscriptionEmoji(e, this.guildId, true)) return false;

        let isUsableTwitchSubEmote = false;
        if (e.managed && e.guildId) {
            const myRoles = GuildMemberStore.getSelfMember(e.guildId)?.roles ?? [];
            isUsableTwitchSubEmote = e.roles.some(r => myRoles.includes(r));
        }

        if (this.canUseEmotes || isUsableTwitchSubEmote)
            return e.guildId === this.guildId || hasExternalEmojiPerms(channelId);
        return !e.animated && e.guildId === this.guildId;
    },

    start() {
        const s = settings.store;

        if (!s.enableEmojiBypass && !s.enableStickerBypass) {
            return;
        }

        this.preSend = addMessagePreSendListener((channelId, messageObj, options) => {
            const { guildId } = this;

            let hasBypass = false;

            stickerBypass: {
                if (!s.enableStickerBypass)
                    break stickerBypass;

                const sticker = StickersStore.getStickerById(options.stickerIds?.[0]!);
                if (!sticker)
                    break stickerBypass;

                // Discord Stickers are now free yayyy!! :D
                if ("pack_id" in sticker)
                    break stickerBypass;

                const canUseStickers = this.canUseStickers && hasExternalStickerPerms(channelId);
                if (sticker.available !== false && (canUseStickers || sticker.guild_id === guildId))
                    break stickerBypass;

                const link = this.getStickerLink(sticker);

                if (sticker.format_type === StickerFormatType.APNG) {
                    if (!hasAttachmentPerms(channelId)) {
                        openModal(props => (
                            <EndcordModal
                                {...props}
                                size="sm"
                                title={t("Hold on!")}
                                actions={[{ text: t("OK"), variant: "primary", onClick: () => props.onClose() }]}
                            >
                                <Paragraph>
                                    {t("You cannot send this message because it contains an animated FakeNitro sticker, and you do not have permissions to attach files in the current channel. Please remove the sticker to proceed.")}
                                </Paragraph>
                            </EndcordModal>
                        ));
                    } else {
                        this.sendAnimatedSticker(link, sticker.id, channelId);
                    }

                    return { cancel: true };
                }
                hasBypass = true;

                const url = new URL(link);
                url.searchParams.set("name", sticker.name);
                url.searchParams.set("lossless", "true");

                const linkText = s.hyperLinkText.replaceAll("{{NAME}}", sticker.name);

                messageObj.content += `${getWordBoundary(messageObj.content, messageObj.content.length - 1)}${s.useHyperLinks ? `[${linkText}](${url})` : url}`;
                options.stickerIds!.length = 0;

            }

            const hasCustomEmoji = (messageObj.validNonShortcutEmojis?.length ?? 0) > 0
                || /<(?:a)?:\w+:\d+>/.test(messageObj.content);
            if (s.enableEmojiBypass && hasCustomEmoji) {
                const replaceEmoji = (emojiId: string, emojiName: string, isAnimated: boolean, emojiStr: string, offset: number, origStr: string) => {
                    hasBypass = true;
                    const url = new URL(IconUtils.getEmojiURL({ id: emojiId, animated: isAnimated, size: s.emojiSize }));
                    url.searchParams.set("size", s.emojiSize.toString());
                    url.searchParams.set("name", emojiName);
                    url.searchParams.set("lossless", "true");
                    // Discord serves animated emoji as webp; keep the animated flag so transforms/renders work
                    if (isAnimated) url.searchParams.set("animated", "true");

                    const linkText = s.hyperLinkText.replaceAll("{{NAME}}", emojiName);
                    return `${getWordBoundary(origStr, offset - 1)}${s.useHyperLinks ? `[${linkText}](${url})` : url}${getWordBoundary(origStr, offset + emojiStr.length)}`;
                };

                for (const emoji of messageObj.validNonShortcutEmojis || []) {
                    if (this.canUseEmote(emoji, channelId)) continue;
                    const emojiString = `<${emoji.animated ? "a" : ""}:${emoji.originalName || emoji.name}:${emoji.id}>`;
                    messageObj.content = messageObj.content.replace(emojiString, (match, offset, origStr) => {
                        return replaceEmoji(emoji.id, emoji.name, !!emoji.animated, match, offset, origStr);
                    });
                }

                // Also regex match any remaining non-Nitro custom emojis in messageObj.content
                messageObj.content = messageObj.content.replace(/(?<!\\)<(a)?:(\w+):(\d+)>/ig, (emojiStr, isAnimated, emojiName, emojiId, offset, origStr) => {
                    const emoji = EmojiStore.getCustomEmojiById(emojiId);
                    if (emoji && this.canUseEmote(emoji, channelId)) return emojiStr;
                    return replaceEmoji(emojiId, emojiName || emoji?.name || "emoji", !!isAnimated, emojiStr, offset, origStr);
                });
            }

            // Only become async when we actually need the embed-permission modal.
            if (hasBypass && !s.disableEmbedPermissionCheck && !hasEmbedPerms(channelId)) {
                return showCannotEmbedNotice().then(ok => ok ? { cancel: false } : { cancel: true });
            }

            return { cancel: false };
        });

        this.preEdit = addMessagePreEditListener((channelId, __, messageObj) => {
            if (!s.enableEmojiBypass) return;

            let hasBypass = false;

            messageObj.content = messageObj.content.replace(/(?<!\\)<a?:(?:\w+):(\d+)>/ig, (emojiStr, emojiId, offset, origStr) => {
                const emoji = EmojiStore.getCustomEmojiById(emojiId);
                if (emoji == null) return emojiStr;
                if (this.canUseEmote(emoji, channelId)) return emojiStr;

                hasBypass = true;

                const url = new URL(IconUtils.getEmojiURL({ id: emoji.id, animated: emoji.animated, size: s.emojiSize }));
                url.searchParams.set("size", s.emojiSize.toString());
                url.searchParams.set("name", emoji.name);
                url.searchParams.set("lossless", "true");
                if (emoji.animated) url.searchParams.set("animated", "true");

                const linkText = s.hyperLinkText.replaceAll("{{NAME}}", emoji.name);

                return `${getWordBoundary(origStr, offset - 1)}${s.useHyperLinks ? `[${linkText}](${url})` : url}${getWordBoundary(origStr, offset + emojiStr.length)}`;
            });

            if (hasBypass && !s.disableEmbedPermissionCheck && !hasEmbedPerms(channelId)) {
                return showCannotEmbedNotice().then(ok => ok ? { cancel: false } : { cancel: true });
            }

            return { cancel: false };
        });
    },

    stop() {
        removeMessagePreSendListener(this.preSend);
        removeMessagePreEditListener(this.preEdit);
    }
});
