const TOKEN_REFRESH_BEFORE_EXPIRY = 5 * 60;
const OPENAI_VOICE_MAP = {
    shimmer: "zh-CN-XiaoxiaoNeural",
    alloy: "zh-CN-YunyangNeural",
    fable: "zh-CN-YunjianNeural",
    onyx: "zh-CN-XiaoyiNeural",
    nova: "zh-CN-YunxiNeural",
    echo: "zh-CN-liaoning-XiaobeiNeural",
    xiaohan: "zh-CN-XiaohanNeural",
    xiaomeng: "zh-CN-XiaomengNeural",
    xiaomo: "zh-CN-XiaomoNeural",
    xiaoxuan: "zh-CN-XiaoxuanNeural",
    xiaoyan: "zh-CN-XiaoyanNeural",
    xiaozhen: "zh-CN-XiaozhenNeural"
};

let tokenInfo = { endpoint: null, token: null, expiredAt: null };

function jsonError(message, status = 500) {
    return new Response(JSON.stringify({ error: message }), {
        status,
        headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Access-Control-Allow-Origin": "*"
        }
    });
}

function generateUserIdFromDomain(requestUrl) {
    try {
        const domain = new URL(requestUrl).hostname;
        let hash = 0;
        for (let i = 0; i < domain.length; i++) {
            hash = ((hash << 5) - hash) + domain.charCodeAt(i);
            hash = hash & hash;
        }
        return Math.abs(hash).toString(16).padStart(8, "0") +
            Math.abs(hash * 31).toString(16).padStart(8, "0");
    } catch {
        return "0f04d16a175c411e";
    }
}

async function signEndpointUrl(urlStr) {
    const url = urlStr.split("://")[1];
    const encodedUrl = encodeURIComponent(url);
    const uuid = crypto.randomUUID().replace(/-/g, "");
    const date = new Date().toUTCString().replace(/GMT/, "").trim() + " GMT";
    const toSign = ("MSTranslatorAndroidApp" + encodedUrl + date + uuid).toLowerCase();
    const keyStr = "oik6PdDdMnOXemTbwvMn9de/h9lFnfBaCWbGMMZqqoSaQaqUOqjVGm5NqsmjcBI1x+sS9ugjB55HEJWRiFXYFw==";
    const keyBytes = Uint8Array.from(atob(keyStr), c => c.charCodeAt(0));
    const cryptoKey = await crypto.subtle.importKey(
        "raw",
        keyBytes,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const sigBytes = new Uint8Array(
        await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(toSign))
    );
    let bin = "";
    for (let i = 0; i < sigBytes.length; i++) bin += String.fromCharCode(sigBytes[i]);
    return `MSTranslatorAndroidApp::${btoa(bin)}::${date}::${uuid}`;
}

async function getEndpoint(requestUrl) {
    const now = Date.now() / 1000;
    if (tokenInfo.token && tokenInfo.expiredAt && now < tokenInfo.expiredAt - TOKEN_REFRESH_BEFORE_EXPIRY) {
        return tokenInfo.endpoint;
    }

    const endpointUrl = "https://dev.microsofttranslator.com/apps/endpoint?api-version=1.0";
    const clientId = crypto.randomUUID().replace(/-/g, "");
    const userId = generateUserIdFromDomain(requestUrl);
    let lastError = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const res = await fetch(endpointUrl, {
                method: "POST",
                headers: {
                    "Accept-Language": "zh-Hans",
                    "X-ClientVersion": "4.0.530a 5fe1dc6c",
                    "X-UserId": userId,
                    "X-HomeGeographicRegion": "zh-Hans-CN",
                    "X-ClientTraceId": clientId,
                    "X-MT-Signature": await signEndpointUrl(endpointUrl),
                    "User-Agent": "okhttp/4.5.0",
                    "Content-Type": "application/json; charset=utf-8",
                    "Content-Length": "0"
                }
            });
            if (!res.ok) throw new Error(`Endpoint HTTP ${res.status}`);
            const data = await res.json();
            const payloadB64 = data.t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
            const jwt = JSON.parse(atob(payloadB64));
            tokenInfo = { endpoint: data, token: data.t, expiredAt: jwt.exp };
            return data;
        } catch (err) {
            lastError = err;
            if (attempt < 2) await new Promise(r => setTimeout(r, 600));
        }
    }

    if (tokenInfo.token) {
        tokenInfo.expiredAt = 0;
        return tokenInfo.endpoint;
    }
    throw new Error(`获取语音服务令牌失败: ${lastError ? lastError.message : "unknown"}`);
}

function splitTextIntoChunks(text, maxChunkSize = 1800) {
    const chunks = [];
    const breaks = ["。", "！", "？", "；", "…", ".", "!", "?", "\n"];
    let remaining = text;
    while (remaining.length > 0) {
        if (remaining.length <= maxChunkSize) {
            chunks.push(remaining);
            break;
        }
        const slice = remaining.slice(0, maxChunkSize);
        let cut = -1;
        for (let i = slice.length - 1; i >= Math.floor(maxChunkSize * 0.5); i--) {
            if (breaks.includes(slice[i])) {
                cut = i;
                break;
            }
        }
        if (cut > 0) {
            chunks.push(remaining.slice(0, cut + 1));
            remaining = remaining.slice(cut + 1);
        } else {
            chunks.push(slice);
            remaining = remaining.slice(maxChunkSize);
        }
    }
    return chunks;
}

function escapeXml(str) {
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

async function synthesizeDirectly(text, voiceId, speed, requestUrl) {
    const finalVoice = OPENAI_VOICE_MAP[voiceId] || voiceId || "zh-CN-XiaoxiaoNeural";
    const clampedSpeed = Math.min(2.0, Math.max(0.5, Number(speed) || 1.0));
    const rate = Math.round((clampedSpeed - 1) * 100);
    const rateStr = `${rate >= 0 ? "+" : ""}${rate}%`;
    const endpoint = await getEndpoint(requestUrl);
    const ttsUrl = `https://${endpoint.r}.tts.speech.microsoft.com/cognitiveservices/v1`;
    const chunks = splitTextIntoChunks(text, 1800);
    const audioBuffers = [];

    for (const chunk of chunks) {
        const ssml = `<speak xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="http://www.w3.org/2001/mstts" version="1.0" xml:lang="zh-CN"><voice name="${escapeXml(finalVoice)}"><prosody rate="${rateStr}">${escapeXml(chunk)}</prosody></voice></speak>`;
        const res = await fetch(ttsUrl, {
            method: "POST",
            headers: {
                "Authorization": endpoint.t,
                "Content-Type": "application/ssml+xml",
                "User-Agent": "okhttp/4.5.0",
                "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3"
            },
            body: ssml
        });
        if (!res.ok) {
            if (res.status === 401 || res.status === 403) tokenInfo.expiredAt = 0;
            throw new Error(`微软语音接口返回 HTTP ${res.status}`);
        }
        audioBuffers.push(await res.arrayBuffer());
    }

    return new Response(new Blob(audioBuffers, { type: "audio/mpeg" }), {
        headers: {
            "Content-Type": "audio/mpeg",
            "Access-Control-Allow-Origin": "*"
        }
    });
}

export async function onRequestOptions() {
    return new Response(null, {
        status: 204,
        headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization"
        }
    });
}

export async function onRequestPost(context) {
    const { request, env } = context;
    try {
        const body = await request.json();
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text) return jsonError("请输入需要合成的文本内容", 400);

        const voiceId = body.voiceId || "shimmer";
        const speed = body.speed || 1.0;

        try {
            return await synthesizeDirectly(text, voiceId, speed, request.url);
        } catch (directErr) {
            const fallbackUrl = env && env.EDGE_TTS_WORKER_URL;
            if (fallbackUrl) {
                const headers = { "Content-Type": "application/json" };
                if (env.EDGE_TTS_API_KEY) headers["Authorization"] = `Bearer ${env.EDGE_TTS_API_KEY}`;
                const fallbackRes = await fetch(fallbackUrl, {
                    method: "POST",
                    headers,
                    body: JSON.stringify({ input: text, voice: voiceId, speed })
                });
                if (fallbackRes.ok) {
                    return new Response(fallbackRes.body, {
                        headers: {
                            "Content-Type": "audio/mpeg",
                            "Access-Control-Allow-Origin": "*"
                        }
                    });
                }
            }
            return jsonError(`Edge TTS 合成失败：${directErr.message}`, 502);
        }
    } catch (err) {
        return jsonError(`请求处理失败：${err.message}`, 500);
    }
}
