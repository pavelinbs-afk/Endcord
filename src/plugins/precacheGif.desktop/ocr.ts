/*
 * Endcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { DATA_DIR } from "@main/utils/constants";
import { execFile } from "child_process";
import { accessSync, constants } from "fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "fs/promises";
import { join } from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export interface OcrHit {
    key: string;
    fileName: string;
    text: string;
    format: string;
    url?: string;
    src?: string;
    width?: number;
    height?: number;
    tempPath?: string | null;
    fileUrl?: string | null;
}

interface OcrEntry {
    key: string;
    fileName: string;
    text: string;
    /** Extra searchable tokens from the CDN URL path */
    urlText?: string;
    format: string;
    /** True once WinRT/ffmpeg OCR finished (even if empty). */
    ocrDone?: boolean;
}

const OCR_DIR = join(DATA_DIR, "precacheGif");
const OCR_PATH = join(OCR_DIR, "ocr-index.json");
const OCR_TEMP = join(OCR_DIR, "ocr-temp");
const OCR_WORKER_PS1 = join(OCR_TEMP, "winrt-ocr.ps1");

const STILL_FORMATS = new Set(["gif", "webp", "png", "jpg", "jpeg"]);
const VIDEO_FORMATS = new Set(["mp4", "webm"]);
const MAX_FRAMES = 3;
const MIN_OCR_BYTES = 8_000;
const MAX_OCR_BYTES = 30 * 1024 * 1024;

const ocrIndex = new Map<string, OcrEntry>();
const queue: string[] = [];
let busy = false;
let lastStatus = "idle";
let workerReady = false;
let ffmpegPath: string | null | undefined;

const pendingMeta = new Map<string, {
    path: string;
    fileName: string;
    format: string;
    urlText: string;
    url?: string;
    sizeBytes: number;
    force?: boolean;
}>();

export function getOcrStatus() {
    return lastStatus;
}

export function getOcrIndexSize() {
    return ocrIndex.size;
}

function indexedWithText() {
    let n = 0;
    for (const e of ocrIndex.values()) if (e.text?.trim()) n++;
    return n;
}

function refreshStatus(extra = "") {
    const base = `OCR: ${indexedWithText()}/${ocrIndex.size} with text`;
    lastStatus = extra ? `${base}, ${extra}` : base;
    return lastStatus;
}

/** Which cached files deserve frame OCR (not avatars / shop chrome). */
export function isOcrCandidate(key: string, format: string, sizeBytes: number) {
    const f = format.toLowerCase();
    if (!STILL_FORMATS.has(f) && !VIDEO_FORMATS.has(f)) return false;
    if (sizeBytes > 0 && (sizeBytes < MIN_OCR_BYTES || sizeBytes > MAX_OCR_BYTES)) return false;

    const k = key.toLowerCase();
    if (
        k.includes("/avatars/")
        || k.includes("/icons/")
        || k.includes("/emojis/")
        || k.includes("/banners/")
        || k.includes("/role-icons/")
        || k.includes("collectibles-shop")
        || k.includes("/stickers/")
        || k.endsWith(".riv")
        || k.includes("/app-assets/")
        || k.includes("/embed/avatars/")
    ) return false;

    // GIF picker / meme CDNs
    if (
        k.includes("tenor.com")
        || k.includes("giphy.com")
        || k.includes("klipy")
        || k.includes("/attachments/")
        || k.includes("images-ext-")
        || k.includes("media.discordapp.net/gifs")
    ) return true;

    // Larger stills that are likely captions / reaction images
    if (STILL_FORMATS.has(f) && sizeBytes >= 40_000) return true;

    return false;
}

export function isOcrableFormat(format: string) {
    const f = format.toLowerCase();
    return STILL_FORMATS.has(f) || VIDEO_FORMATS.has(f);
}

export async function loadOcrIndex(clear = false) {
    await mkdir(OCR_DIR, { recursive: true });
    await mkdir(OCR_TEMP, { recursive: true });
    await ensureWorkerScript();
    ocrIndex.clear();
    if (clear) {
        await writeFile(OCR_PATH, "[]");
        refreshStatus("cleared");
        return;
    }
    try {
        const raw = await readFile(OCR_PATH, "utf8");
        for (const entry of JSON.parse(raw) as OcrEntry[]) {
            ocrIndex.set(entry.key, entry);
        }
        refreshStatus();
    } catch {
        lastStatus = "OCR: empty";
    }
}

async function saveOcrIndex() {
    await writeFile(OCR_PATH, JSON.stringify([...ocrIndex.values()]));
}

function normalize(s: string) {
    return s
        .toLowerCase()
        // ё → е (\u0451 → \u0435) — keep ASCII-only source for CJS Latin-1 main bundle
        .replace(/\u0451/g, "\u0435")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "");
}

function tokenize(q: string) {
    return normalize(q)
        .split(/[^\p{L}\p{N}]+/u)
        .map(t => t.trim())
        .filter(t => t.length >= 2);
}

/** Pull searchable words from CDN keys like media.tenor.com/xxx/scout-fridge.mp4 */
export function urlSearchText(keyOrUrl: string) {
    try {
        const raw = keyOrUrl.includes("://")
            ? new URL(keyOrUrl).pathname
            : keyOrUrl.includes("/")
                ? keyOrUrl.slice(keyOrUrl.indexOf("/"))
                : keyOrUrl;
        const decoded = decodeURIComponent(raw);
        return normalize(decoded)
            .replace(/\.[a-z0-9]{2,5}$/i, "")
            .split(/[^\p{L}\p{N}]+/u)
            .filter(t => t.length >= 2 && !/^[a-f0-9]{16,}$/i.test(t) && !/^\d{6,}$/.test(t))
            .join(" ");
    } catch {
        return "";
    }
}

function haystack(entry: OcrEntry) {
    return normalize(`${entry.text || ""} ${entry.urlText || ""}`);
}

function termScore(hay: string, term: string) {
    if (!term) return 0;
    if (hay.includes(term)) return term.length * 3;

    if (term.length >= 4) {
        const parts = hay.split(/[^\p{L}\p{N}]+/u);
        for (const part of parts) {
            if (!part) continue;
            if (part.startsWith(term) || (term.startsWith(part) && part.length >= 4)) {
                return Math.min(part.length, term.length) * 2;
            }
            if (term.length >= 5 && part.length >= 5 && Math.abs(part.length - term.length) <= 2) {
                let diff = Math.abs(part.length - term.length);
                const n = Math.min(part.length, term.length);
                for (let i = 0; i < n; i++) if (part[i] !== term[i]) diff++;
                if (diff <= 2) return term.length;
            }
        }
    }
    return 0;
}

export function searchOcrIndex(query: string): OcrEntry[] {
    const terms = tokenize(query);
    if (!terms.length) return [];

    const full = normalize(query);
    const scored: { entry: OcrEntry; score: number; }[] = [];

    for (const entry of ocrIndex.values()) {
        const hasText = !!entry.text?.trim();
        const hay = haystack(entry);
        if (!hay.trim()) continue;

        let matched = 0;
        let score = 0;
        for (const term of terms) {
            // Prefer matches inside OCR text
            const textHay = normalize(entry.text || "");
            const urlHay = normalize(entry.urlText || "");
            let s = termScore(textHay, term);
            if (s > 0) {
                s += 6;
            } else {
                s = termScore(urlHay, term);
            }
            if (s > 0) {
                matched++;
                score += s;
            }
        }

        if (full.length >= 3 && hay.includes(full)) score += 20;
        if (matched === 0) continue;
        if (terms.length >= 2 && matched < Math.ceil(terms.length * 0.6)) continue;

        score += matched * 5;
        if (hasText) score += 12;
        scored.push({ entry, score });
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, 50).map(s => s.entry);
}

async function ensureWorkerScript() {
    if (workerReady) return;
    const script = `# DiscordUtilities-style WinRT OCR worker (Bgra8, multi-frame)
param(
  [Parameter(Mandatory = $true)][string]$Path,
  [int]$MaxFrames = 3
)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq "AsTask" -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like "IAsyncOperation*"
} | Select-Object -First 1)
if ($null -eq $asTaskGeneric) { throw "AsTask not found" }
function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  if (-not $netTask.Wait(90000)) { throw "OCR timeout" }
  if ($netTask.IsFaulted) { throw $netTask.Exception.GetBaseException() }
  $netTask.Result
}
[void][Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics,ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics,ContentType=WindowsRuntime]
[void][Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
[void][Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime]

function Get-Engine {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($null -ne $engine) { return $engine }
  foreach ($tag in @("ru-RU","ru","en-US","en")) {
    try {
      $lang = [Windows.Globalization.Language]::new($tag)
      if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($lang)) {
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
        if ($null -ne $engine) { return $engine }
      }
    } catch {}
  }
  return $null
}

function To-Bgra8([Windows.Graphics.Imaging.SoftwareBitmap]$soft) {
  if ($soft.BitmapPixelFormat -eq [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8 -and $soft.BitmapAlphaMode -eq [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied) {
    return $soft
  }
  return [Windows.Graphics.Imaging.SoftwareBitmap]::Convert($soft, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)
}

function Pick-Indices([uint32]$frameCount, [int]$maxFrames) {
  if ($frameCount -le 0) { return @() }
  if ($frameCount -le $maxFrames) { return 0..($frameCount - 1) }
  $list = New-Object System.Collections.Generic.List[uint32]
  for ($i = 0; $i -lt $maxFrames; $i++) {
    $idx = [uint32][Math]::Round($i * ($frameCount - 1) / [double]($maxFrames - 1))
    if ($list.Count -eq 0 -or $list[$list.Count - 1] -ne $idx) { [void]$list.Add($idx) }
  }
  return $list
}

$engine = Get-Engine
if ($null -eq $engine) { Write-Output ""; exit 0 }

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])

$parts = New-Object System.Collections.Generic.List[string]
$indices = Pick-Indices $decoder.FrameCount $MaxFrames
if ($indices.Count -eq 0) { $indices = @(0) }

foreach ($fi in $indices) {
  try {
    if ($decoder.FrameCount -gt 1) {
      $frame = Await ($decoder.GetFrameAsync([uint32]$fi)) ([Windows.Graphics.Imaging.BitmapFrame])
      $soft = Await ($frame.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    } else {
      $soft = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    }
    $bgra = To-Bgra8 $soft
    $result = Await ($engine.RecognizeAsync($bgra)) ([Windows.Media.Ocr.OcrResult])
    $text = ($result.Text | Out-String).Trim()
    if ($text.Length -gt 0) {
      $dup = $false
      foreach ($p in $parts) { if ($p -eq $text) { $dup = $true; break } }
      if (-not $dup) { [void]$parts.Add($text) }
    }
  } catch {}
}

($parts -join " | ")
`;
    await writeFile(OCR_WORKER_PS1, script, "utf8");
    workerReady = true;
}

function resolveFfmpeg(): string | null {
    if (ffmpegPath !== undefined) return ffmpegPath;
    const candidates = ["ffmpeg", "ffmpeg.exe"];
    for (const c of candidates) {
        try {
            // sync probe via PATH later; just remember name
            ffmpegPath = c;
            return c;
        } catch { /* continue */ }
    }
    ffmpegPath = "ffmpeg";
    return ffmpegPath;
}

async function extractVideoPngs(videoPath: string): Promise<string[]> {
    const bin = resolveFfmpeg();
    if (!bin) return [];

    const outs: string[] = [];
    const stamps = ["0", "0.35", "0.7"];
    for (let i = 0; i < Math.min(MAX_FRAMES, stamps.length); i++) {
        const out = join(OCR_TEMP, `vid-${Date.now()}-${i}.png`);
        try {
            await execFileAsync(
                bin,
                ["-hide_banner", "-loglevel", "error", "-y", "-ss", stamps[i], "-i", videoPath, "-frames:v", "1", out],
                { windowsHide: true, timeout: 30_000 }
            );
            try {
                accessSync(out, constants.R_OK);
                outs.push(out);
            } catch { /* empty */ }
        } catch {
            // ffmpeg missing or decode failed
            break;
        }
    }
    return outs;
}

async function windowsOcrPath(imagePath: string): Promise<string> {
    if (process.platform !== "win32") return "";
    await ensureWorkerScript();
    try {
        const { stdout } = await execFileAsync(
            "powershell.exe",
            ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", OCR_WORKER_PS1, "-Path", imagePath, "-MaxFrames", String(MAX_FRAMES)],
            { windowsHide: true, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }
        );
        return (stdout || "").trim();
    } catch {
        return "";
    }
}

async function ocrMediaFile(path: string, format: string): Promise<string> {
    const f = format.toLowerCase();

    if (VIDEO_FORMATS.has(f)) {
        const frames = await extractVideoPngs(path);
        if (!frames.length) return "";
        try {
            const parts: string[] = [];
            for (const frame of frames) {
                const text = await windowsOcrPath(frame);
                if (text && !parts.includes(text)) parts.push(text);
            }
            return parts.join(" | ");
        } finally {
            for (const frame of frames) {
                try { await rm(frame, { force: true }); } catch { /* ignore */ }
            }
        }
    }

    // Still / animated image: copy with extension so WinRT picks the right decoder
    const ext = f === "jpg" || f === "jpeg" ? ".jpg"
        : f === "png" ? ".png"
            : f === "gif" ? ".gif"
                : ".webp";
    const tempIn = join(OCR_TEMP, `${Date.now()}-${Math.random().toString(16).slice(2)}${ext}`);
    try {
        await copyFile(path, tempIn);
        return await windowsOcrPath(tempIn);
    } finally {
        try { await rm(tempIn, { force: true }); } catch { /* ignore */ }
    }
}

/** Immediately searchable URL tokens; OCR fills text later for candidates. */
export function upsertUrlIndex(
    key: string,
    fileName: string,
    format: string,
    url?: string
) {
    const urlText = urlSearchText(url || key);
    const existing = ocrIndex.get(key);
    if (existing) {
        if (!existing.urlText && urlText) {
            existing.urlText = urlText;
            void saveOcrIndex();
        }
        return;
    }
    ocrIndex.set(key, { key, fileName, text: "", urlText, format, ocrDone: false });
    void saveOcrIndex();
}

async function pump(onStatus: (s: string) => void) {
    if (busy) return;
    busy = true;
    try {
        while (queue.length) {
            const key = queue.shift()!;
            const meta = pendingMeta.get(key);
            pendingMeta.delete(key);
            if (!meta) continue;

            onStatus(refreshStatus(`queue ${queue.length}`));

            const urlText = meta.urlText || urlSearchText(meta.url || key);
            const existing = ocrIndex.get(key);
            const candidate = isOcrCandidate(key, meta.format, meta.sizeBytes);

            if (!candidate) {
                ocrIndex.set(key, {
                    key,
                    fileName: meta.fileName,
                    text: existing?.text || "",
                    urlText,
                    format: meta.format,
                    ocrDone: true
                });
                await saveOcrIndex();
                continue;
            }

            let text = (!meta.force && existing?.text) ? existing.text : "";
            if (!text) {
                text = await ocrMediaFile(meta.path, meta.format);
            }

            ocrIndex.set(key, {
                key,
                fileName: meta.fileName,
                text,
                urlText,
                format: meta.format,
                ocrDone: true
            });
            await saveOcrIndex();
        }
        onStatus(refreshStatus());
    } finally {
        busy = false;
    }
}

export async function enqueueGifOcr(
    path: string,
    key: string,
    fileName: string,
    format: string,
    onStatus: (s: string) => void,
    opts?: { url?: string; sizeBytes?: number; force?: boolean; }
) {
    const sizeBytes = opts?.sizeBytes ?? 0;
    const urlText = urlSearchText(opts?.url || key);
    const candidate = isOcrCandidate(key, format, sizeBytes);

    // Always keep URL tokens for searchable tenor slugs; skip OCR for junk
    upsertUrlIndex(key, fileName, format, opts?.url);

    const existing = ocrIndex.get(key);
    // Entries without ocrDone (legacy empty index) are re-queued once after update
    if (!opts?.force && existing?.ocrDone) {
        if (!existing.urlText && urlText) {
            existing.urlText = urlText;
            await saveOcrIndex();
        }
        onStatus(refreshStatus());
        return;
    }

    if (!candidate && !opts?.force) {
        ocrIndex.set(key, {
            key,
            fileName,
            text: existing?.text || "",
            urlText: existing?.urlText || urlText,
            format,
            ocrDone: true
        });
        await saveOcrIndex();
        onStatus(refreshStatus());
        return;
    }

    pendingMeta.set(key, {
        path,
        fileName,
        format,
        urlText,
        url: opts?.url,
        sizeBytes,
        force: opts?.force
    });
    if (!queue.includes(key)) queue.push(key);
    void pump(onStatus);
}
