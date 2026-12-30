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
    authors: [Devs.rootpoi, Devs.kraethis, Devs.ewlle, Devs.pavelinbs],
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
                // Abort-only watchdog: never Promise.race/reject (that left orphans + froze Discord).
                // Timer is always cleared in finally; on stick we only cancelRequest + fail UI.
                {
                    match: /let (\i)=function\(\)\{return (\i)\._sendMessage\((\i),(\i),(\i)\)\}/,
                    replace: (m, s, actions, channelId, msg, opts) =>
                        `let ${s}=function(){` +
                        `let ecDone=false;` +
                        `const ecOpts=${opts}??{};` +
                        // Nonce is created inside _sendMessage if missing — pin it here so abort can cancelRequest.
                        `if(null==ecOpts.nonce)ecOpts.nonce=\`\${Date.now()}\${Math.floor(Math.random()*1e5)}\`;` +
                        `const ecSend=${actions}._sendMessage(${channelId},${msg},ecOpts);` +
                        `const ecTimer=setTimeout(()=>{if(ecDone)return;` +
                        `try{Endcord.Api.MessageEvents._abortStuckSend(${channelId},ecOpts.nonce)}catch{};` +
                        `},15000);` +
                        `return ecSend.finally(()=>{ecDone=true;clearTimeout(ecTimer)})` +
                        `}`
                },
                // whenReady can wait forever after gateway flaps — send after 3s anyway.
                {
                    match: /new Promise\(\((\i),(\i)\)=>\{(\i)\.A\.whenReady\((\i),\(\)=>\{(\i)\.info\(`Channel \$\{(\i)\} is ready for sending now\.`\),(\i)\(\)\.then\(\1,\2\)\}\)\}\)/,
                    replace: (m, resolve, reject, store, channelId, logger, _ch, send) =>
                        `new Promise((${resolve},${reject})=>{` +
                        `let ecDone=false;` +
                        `const ecGo=()=>{if(ecDone)return;ecDone=true;clearTimeout(ecT);${logger}.info(\`Channel \${${channelId}} is ready for sending now.\`);${send}().then(${resolve},${reject})};` +
                        `const ecT=setTimeout(()=>{console.warn("[Endcord] Channel",${channelId},"ready wait timed out — sending anyway");ecGo()},3000);` +
                        `${store}.A.whenReady(${channelId},()=>ecGo())` +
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
