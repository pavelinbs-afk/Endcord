/*
 * Endcord, a Discord client mod
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Devs } from "@utils/constants";
import definePlugin from "@utils/types";

export default definePlugin({
    name: "MessageEventsAPI",
    description: "Api required by anything using message events.",
    authors: [Devs.rootpoi, Devs.kraethis, Devs.ewlle],
    patches: [
        {
            find: "#{intl::EDIT_TEXTAREA_HELP}",
            replacement: {
                match: /(?<=,channel:\i,message:\i\}\)\.then\().+?(?=\i\.content!==this\.props\.message\.content&&\i\((.+?)\)\})/,
                replace: (match, args) => "" +
                    `async ${match}` +
                    `if(await Endcord.Api.MessageEvents._handlePreEdit(${args}))` +
                    "return Promise.resolve({shouldClear:false,shouldRefocus:true});",
                noWarn: true,
            }
        },
        // Discord removed `.handleSendMessage,onResize:` from the chat composer.
        // Hook `_sendMessage` instead — stable across Discord updates.
        {
            find: "Finished converting channel to a private channel",
            replacement: {
                match: /(async _sendMessage\((\i),(\i),(\i)\)\{)/,
                replace: `$1if(await Endcord.Api.MessageEvents._handlePreSend($2,$3,$4,{channel:null,content:$3?.content,hasStickers:!!($4?.stickerIds?.length),hasAttachments:!!(($4?.attachmentsToUpload??$4?.attachments)?.length),openWarningPopout:()=>{}}))return Promise.resolve();`
            }
        },
        {
            find: "Waiting for channel",
            replacement: [
                // Race the actual HTTP send — offline/VPN flaps hang REST forever even when channel is "ready".
                {
                    match: /let (\i)=function\(\)\{return (\i)\._sendMessage\((\i),(\i),(\i)\)\}/,
                    replace: (m, s, actions, channelId, msg, opts) =>
                        `let ${s}=function(){` +
                        `const ecSend=${actions}._sendMessage(${channelId},${msg},${opts});` +
                        `const ecTimeout=new Promise((_,rej)=>setTimeout(()=>{` +
                        `try{Endcord.Api.MessageEvents._failSend(${channelId},${opts}?.nonce)}catch{};` +
                        `console.warn("[Endcord] send timed out (network)",${channelId});` +
                        `rej(new Error("[Endcord] send timed out"));` +
                        `},12000));` +
                        `return Promise.race([ecSend,ecTimeout])` +
                        `}`
                },
                // whenReady has no timeout; after gateway flaps the composer can wait forever.
                {
                    match: /new Promise\(\((\i),(\i)\)=>\{(\i)\.A\.whenReady\((\i),\(\)=>\{(\i)\.info\(`Channel \$\{(\i)\} is ready for sending now\.`\),(\i)\(\)\.then\(\1,\2\)\}\)\}\)/,
                    replace: (m, resolve, reject, store, channelId, logger, _ch, send) =>
                        `new Promise((${resolve},${reject})=>{` +
                        `let ecDone=false;` +
                        `const ecGo=()=>{if(ecDone)return;ecDone=true;${logger}.info(\`Channel \${${channelId}} is ready for sending now.\`);${send}().then(${resolve},${reject})};` +
                        `const ecT=setTimeout(()=>{console.warn("[Endcord] Channel",${channelId},"ready wait timed out — sending anyway");ecGo()},3000);` +
                        `${store}.A.whenReady(${channelId},()=>{clearTimeout(ecT);ecGo()})` +
                        `})`
                }
            ]
        },
        {
            find: '("interactionUsernameProfile',
            replacement: {
                match: /let\{id:\i}=(\i),{id:\i}=(\i);return \i\.useCallback\((\i)=>\{/,
                replace: (m, message, channel, event) =>
                    `const vcMsg=${message},vcChan=${channel};${m}Endcord.Api.MessageEvents._handleClick(vcMsg,vcChan,${event});`
            }
        }
    ]
});
