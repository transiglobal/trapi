const BASE_URL = "https://open-api.chanjing.cc";
const AVATAR_MODEL = "chanjing-custom-avatar";
const VOICE_MODEL = "chanjing-custom-voice";
const VIDEO_MODEL = "chanjing-talking-video";
const AVATAR_ACTION = "custom_avatar";
const VOICE_ACTION = "custom_voice";
const VIDEO_ACTION = "talking_video";
const CREATE_AVATAR = "/open/v1/create_customised_person";
const GET_AVATAR = "/open/v1/customised_person";
const CREATE_VOICE = "/open/v1/create_customised_audio";
const GET_VOICE = "/open/v1/customised_audio";
const CREATE_VIDEO = "/open/v1/create_video";
const GET_VIDEO = "/open/v1/video";
const UPLOAD = "/open/v1/common/create_upload_url";
const MAX_SECONDS = 3600;
const MAX_RECEIPT_BEANS = 2147483647;
const RECEIPT_LOOKBACK_SECONDS = 3600;
const MAX_CACHED_RECEIPTS = 250;

const BEANS = { type: "number", unit: "credit", description: { en: "Chanjing bean unit price", zh: "蝉豆单价" } };

export const meta = {
  apiVersion: 1,
  key: "chanjing",
  name: { en: "Chanjing", zh: "蝉镜" },
  icon: "text",
  description: { en: "Chanjing avatar and voice training and talking videos", zh: "蝉镜数字人、音色定制与口播视频生成" },
  version: "1.1.0",
  author: { name: "TRAPI" },
  baseUrl: BASE_URL,
  models: [AVATAR_MODEL, VOICE_MODEL, VIDEO_MODEL],
  fetchMode: "per_task",
  routes: [
    { method: "GET", path: "/chanjing" + UPLOAD, type: "read", source: "upstream", build: "uploadRequest", render: "uploadLink" },
    { method: "POST", path: "/chanjing" + CREATE_AVATAR, type: "submit", decode: "createAvatar", render: "created" },
    { method: "POST", path: "/chanjing" + CREATE_VOICE, type: "submit", decode: "createVoice", render: "created" },
    { method: "POST", path: "/chanjing" + CREATE_VIDEO, type: "submit", decode: "createVideo", render: "created" },
    { method: "GET", path: "/chanjing" + GET_VIDEO, type: "query", taskIdParam: "id", render: "videoStatus" },
  ],
  usageProfiles: [
    {
      models: [AVATAR_MODEL],
      schema: {
        beans: BEANS,
        avatars: { type: "number", unit: "count", description: { en: "Avatar training unit price", zh: "数字人定制单价" } },
      },
    },
    { models: [VOICE_MODEL], schema: { beans: BEANS } },
    {
      models: [VIDEO_MODEL],
      schema: {
        beans: BEANS,
        seconds: { type: "number", unit: "second", description: { en: "Talking video generation unit price", zh: "口播视频生成单价" } },
      },
    },
  ],
};

function requireVendorBase(ctx) {
  if (ctx.baseUrl !== BASE_URL) throw new Error("Chanjing requires its official HTTPS API base URL");
}

function exchangeCredentials(ctx, appId, secretKey) {
  requireVendorBase(ctx);
  if (typeof appId !== "string" || !appId.trim() || typeof secretKey !== "string" || !secretKey.trim()) {
    throw new Error("Chanjing app_id and secret_key are required");
  }
  const { status, body } = utils.fetch({
    url: BASE_URL + "/open/v1/access_token",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app_id: appId, secret_key: secretKey }),
  });
  const token = body?.data?.access_token;
  const expiresAt = body?.data?.expire_in;
  if (
    status !== 200 ||
    body?.code !== 0 ||
    typeof token !== "string" ||
    token.length > 4096 ||
    !/^[\x21-\x7e]+$/.test(token) ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= utils.unixNow() + 30
  ) {
    throw new Error("Chanjing did not issue a valid access token");
  }
  const credential = { appId, secretKey, accessToken: token, receipts: ctx.credential?.receipts ?? {} };
  return { credential, headers: { access_token: token }, expiresAt, accountId: appId };
}

export function login(ctx, input) {
  if (input === null) {
    requireVendorBase(ctx);
    return {
      type: "fields",
      fields: [
        { name: "app_id", label: { en: "App ID", zh: "应用 ID" }, required: true },
        { name: "secret_key", label: { en: "Secret key", zh: "应用密钥" }, type: "password", required: true },
      ],
    };
  }
  const appId = input.fields?.app_id?.trim();
  if (ctx.credential && ctx.credential.appId !== appId) throw new Error("Use the same Chanjing app ID to reconnect this account");
  return { type: "done", ...exchangeCredentials(ctx, appId, input.fields?.secret_key?.trim()) };
}

export function refresh(ctx) {
  if (!ctx.credential?.appId || !ctx.credential?.secretKey) return { relogin: true };
  return exchangeCredentials(ctx, ctx.credential.appId, ctx.credential.secretKey);
}

function ledgerTime(seconds) {
  // Chanjing's ledger takes local timestamps in China Standard Time.
  return new Date((seconds + 8 * 3600) * 1000).toISOString().slice(0, 19).replace("T", " ");
}

export function scheduled(ctx) {
  requireVendorBase(ctx);
  const credential = ctx.credential;
  if (!credential?.accessToken) return { next: 60 };
  const now = utils.unixNow();
  const cutoff = now - RECEIPT_LOOKBACK_SECONDS;
  const receipts = new Map();
  for (let page = 1; page <= 4; page++) {
    const { status, body } = utils.fetch({
      url: BASE_URL + "/open/v1/consume_detail",
      method: "POST",
      headers: { "Content-Type": "application/json", access_token: credential.accessToken },
      body: JSON.stringify({ start_time: ledgerTime(cutoff), end_time: ledgerTime(now), page, page_size: 200 }),
    });
    if (status !== 200 || body?.code !== 0) return { next: 60 };
    const rows = body.data?.list ?? [];
    if (!Array.isArray(rows)) return { next: 60 };
    for (const row of rows) {
      if (!isID(row?.task_id)) continue;
      const receipt = receipts.get(row.task_id) ?? { debit: 0, refund: 0, at: 0, invalid: false };
      const amount = row.bean_amount;
      const timestamp = typeof row.consume_time === "string" ? Date.parse(row.consume_time.replace(" ", "T") + "+08:00") / 1000 : NaN;
      if (!Number.isSafeInteger(amount) || amount < 0 || amount > MAX_RECEIPT_BEANS || !Number.isFinite(timestamp)) {
        receipt.invalid = true;
      } else if (row.record_type === "deduction" || (!row.record_type && row.status === 0)) {
        receipt.debit += amount;
      } else if (row.record_type === "refund") {
        receipt.refund += amount;
      } else if (row.record_type || row.status !== 2) {
        // The legacy ledger marks a fully reimbursed debit with status 2.
        receipt.invalid = true;
      }
      if (Number.isFinite(timestamp)) receipt.at = Math.max(receipt.at, timestamp);
      receipts.set(row.task_id, receipt);
    }
    const lastPage = body.data?.page_info?.total_page;
    const done = Number.isSafeInteger(lastPage) ? page >= lastPage : rows.length < 200;
    if (!done) continue;
    const cached = new Map(Object.entries(credential.receipts ?? {}).filter(([, entry]) => entry.at >= cutoff));
    for (const [id, entry] of receipts) {
      const beans = entry.debit - entry.refund;
      if (entry.invalid || !Number.isSafeInteger(beans) || beans < 0 || beans > MAX_RECEIPT_BEANS) cached.delete(id);
      else cached.set(id, { beans, at: entry.at });
    }
    const recent = [...cached].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_CACHED_RECEIPTS);
    return { next: 60, credential: { ...credential, receipts: Object.fromEntries(recent) } };
  }
  // An incomplete ledger page cannot settle any task in its time window.
  return { next: 60 };
}

export function signRequest(ctx, request) {
  requireVendorBase(ctx);
  if (!request.url.startsWith(BASE_URL + "/open/v1/")) throw new Error("Chanjing request destination is invalid");
  if (!ctx.credential?.appId) throw new Error("Connect a Chanjing account in the channel settings");
  return {};
}

function isID(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function isTaskID(value) {
  return isID(value) && value.startsWith("task_");
}

function isHTTPS(value) {
  return typeof value === "string" && /^https:\/\/[A-Za-z0-9.-]+(?::443)?\/[^\s\\]*$/.test(value);
}

function jsonBody(ctx) {
  if (ctx.body.kind !== "json" || !ctx.body.value || typeof ctx.body.value !== "object" || Array.isArray(ctx.body.value)) {
    throw new Error("A JSON object is required");
  }
  return ctx.body.value;
}

function avatarRequest(input) {
  const name = input?.name;
  if (typeof name !== "string" || !name.trim()) throw new Error("A name is required");
  if (!isID(input.file_id)) throw new Error("A Chanjing training file_id is required");
  const trainType = input.train_type ?? "both";
  if (trainType !== "both" && trainType !== "figure") throw new Error("train_type must be both or figure");
  const language = input.language ?? "cn";
  if (language !== "cn" && language !== "en") throw new Error("language must be cn or en");
  return { name: name.trim(), file_id: input.file_id, train_type: trainType, language };
}

function voiceRequest(input) {
  if (typeof input?.name !== "string" || !input.name.trim()) throw new Error("A name is required");
  if (!isHTTPS(input.url) || !/\.(wav|mp3|m4a)$/i.test(input.url.split(/[?#]/, 1)[0])) throw new Error("An HTTPS WAV, MP3 or M4A reference URL is required");
  if (input.model_type !== undefined && input.model_type !== "cicada2.0") throw new Error("Only the cicada2.0 voice cloning model is supported");
  const language = input.language ?? "cn";
  if (language !== "cn" && language !== "en") throw new Error("language must be cn or en");
  const body = { name: input.name.trim(), url: input.url, model_type: "cicada2.0", language };
  if (input.text !== undefined) {
    if (typeof input.text !== "string" || !input.text.trim() || [...input.text].length > 50 || /^\d+$/.test(input.text.trim())) {
      throw new Error("Voice preview text must be 1 to 50 characters and cannot consist only of digits");
    }
    body.text = input.text.trim();
  }
  return body;
}

function videoRequest(input) {
  const person = input?.person;
  const audio = input?.audio;
  const tts = audio?.tts;
  const personTaskID = input?.person_task_id;
  if (personTaskID === undefined ? !isID(person?.id) : !isID(personTaskID) || person?.id !== undefined) {
    throw new Error("Provide either person.id or person_task_id");
  }
  if (audio?.type !== undefined && audio.type !== "tts") throw new Error("audio.type must be tts");
  if ((typeof input.model === "number" && input.model !== 0) || (input.resolution_rate !== undefined && input.resolution_rate !== 0)) {
    throw new Error("Chanjing talking video supports the standard 1080p model");
  }
  if (!Array.isArray(tts?.text) || tts.text.length !== 1 || typeof tts.text[0] !== "string") {
    throw new Error("audio.tts.text must contain one text string");
  }
  const text = tts.text[0].trim();
  if (!text || text.length >= 4000 || /<\s*\/?\s*[a-z][^>]*>/i.test(text)) {
    throw new Error("audio.tts.text must contain 1 to 3999 plain-text characters");
  }
  const speed = tts.speed ?? 1;
  if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw new Error("audio.tts.speed must be between 0.5 and 2");
  if (personTaskID === undefined || tts.audio_man !== undefined) {
    if (!isID(tts.audio_man)) throw new Error("A Chanjing audio.tts.audio_man ID is required");
  }
  const source = input.source ?? 0;
  const audioSource = input.audio_source ?? 0;
  if (![0, 1].includes(source) || ![0, 1].includes(audioSource) || (personTaskID !== undefined && source !== 0)) {
    throw new Error("Invalid Chanjing person or audio source");
  }
  if (audioSource === 1 && !tts.audio_man) throw new Error("A main-site audio.tts.audio_man ID is required with audio_source 1");
  if (audioSource === 1 && isTaskID(tts.audio_man)) throw new Error("A TRAPI voice task ID requires audio_source 0");
  const language = audio.language ?? "cn";
  if (typeof language !== "string" || !/^[a-z]{2,12}$/.test(language)) throw new Error("Invalid audio.language");
  const width = input.screen_width ?? 1080;
  const height = input.screen_height ?? 1920;
  if (![width, height].every((value) => Number.isInteger(value) && value > 0 && value <= 1920)) {
    throw new Error("Screen dimensions must be integers between 1 and 1920");
  }
  const body = {
    person: { x: 0, y: 0, width, height },
    audio: { type: "tts", language, volume: 100, tts: { text: [text], speed } },
    bg_color: "#EDEDED",
    screen_width: width,
    screen_height: height,
    source,
    audio_source: audioSource,
    model: 0,
  };
  if (personTaskID === undefined) body.person.id = person.id;
  if (tts.audio_man !== undefined) body.audio.tts.audio_man = tts.audio_man;
  if (person?.figure_type !== undefined) {
    if (!isID(person.figure_type)) throw new Error("Invalid person.figure_type");
    body.person.figure_type = person.figure_type;
  }
  if (personTaskID !== undefined) body.person_task_id = personTaskID;
  return body;
}

export function buildSubmitRequest(ctx) {
  requireVendorBase(ctx);
  if (!ctx.credential?.accessToken) throw new Error("Connect or reconnect the Chanjing account to enable task billing");
  const headers = { "Content-Type": "application/json" };
  if (ctx.upstreamModel === AVATAR_MODEL && (!ctx.action || ctx.action === AVATAR_ACTION)) {
    return { url: BASE_URL + CREATE_AVATAR, method: "POST", headers, action: AVATAR_ACTION, body: avatarRequest(ctx.requestBody) };
  }
  if (ctx.upstreamModel === VOICE_MODEL && (!ctx.action || ctx.action === VOICE_ACTION)) {
    return { url: BASE_URL + CREATE_VOICE, method: "POST", headers, action: VOICE_ACTION, body: voiceRequest(ctx.requestBody) };
  }
  if (ctx.upstreamModel !== VIDEO_MODEL || (ctx.action && ctx.action !== VIDEO_ACTION)) throw new Error("Invalid Chanjing task model");
  const body = videoRequest(ctx.requestBody);
  if (body.person_task_id !== undefined) {
    const origin = ctx.originTasks?.find((task) => task.taskId === body.person_task_id);
    if (origin?.action !== AVATAR_ACTION || origin.status !== "SUCCESS" || !isID(origin.upstreamTaskId)) {
      throw new Error("person_task_id must identify a completed Chanjing avatar training task");
    }
    body.person.id = origin.upstreamTaskId;
    body.audio.tts.audio_man ??= origin.data?.data?.audio_man_id;
    if (!isID(body.audio.tts.audio_man)) throw new Error("This avatar needs an existing audio.tts.audio_man ID");
    delete body.person_task_id;
  }
  if (isTaskID(body.audio.tts.audio_man)) {
    const origin = ctx.originTasks?.find((task) => task.taskId === body.audio.tts.audio_man);
    const voice = origin?.action === VOICE_ACTION ? origin.upstreamTaskId : origin?.action === AVATAR_ACTION ? origin.data?.data?.audio_man_id : null;
    if (origin?.status !== "SUCCESS" || !isID(voice)) throw new Error("The voice ID must identify a completed Chanjing voice or avatar training task");
    body.audio.tts.audio_man = voice;
  }
  return { url: BASE_URL + CREATE_VIDEO, method: "POST", headers, action: VIDEO_ACTION, body };
}

export function parseSubmitResponse(ctx, response) {
  const body = response.body;
  if (Number.isSafeInteger(body?.code) && body.code !== 0) {
    const messages = {
      AccessToken验证失败: "access token validation failed",
      APP状态错误: "application is unavailable",
      "缺少 tts 文本": "missing TTS text",
      "screen_width 或者 screen_height 不合法": "invalid screen dimensions",
      字幕宽度不能超过屏幕宽度: "subtitle width exceeds the screen width",
      字幕高度不能超过屏幕高度: "subtitle height exceeds the screen height",
      背景颜色格式不正确: "invalid background color",
      定制数字人不存在: "custom avatar was not found",
      没有找到对应的声ID: "voice ID was not found",
    };
    const reason = Object.keys(messages).find((prefix) => typeof body.msg === "string" && body.msg.includes(prefix));
    throw new Error("Chanjing rejected the task with code " + body.code + (reason ? ": " + messages[reason] : ""));
  }
  if (body?.code !== 0 || !isID(body.data)) throw new Error("Chanjing rejected the task or omitted its task ID");
  return {
    taskId: body.data,
    taskData: { code: 0, data: { id: body.data, status: ctx.action === VIDEO_ACTION ? 10 : 1 } },
    state: { submittedAt: utils.unixNow() },
  };
}

export function buildQueryRequest(ctx) {
  requireVendorBase(ctx);
  const path = ctx.action === AVATAR_ACTION ? GET_AVATAR : ctx.action === VOICE_ACTION ? GET_VOICE : GET_VIDEO;
  return { url: BASE_URL + path + "?id=" + encodeURIComponent(ctx.taskId), method: "GET" };
}

function validDuration(duration) {
  return Number.isFinite(duration) && duration > 0 && duration <= MAX_SECONDS;
}

function chargedBeans(ctx) {
  const receipt = ctx.credential?.receipts?.[ctx.taskId];
  if (
    !Number.isSafeInteger(receipt?.beans) ||
    receipt.beans < 0 ||
    receipt.beans > MAX_RECEIPT_BEANS ||
    !Number.isSafeInteger(receipt.at) ||
    receipt.at < (ctx.state?.submittedAt ?? 0) - 60
  ) {
    return null;
  }
  return receipt.beans;
}

export function parseTaskResult(ctx, body) {
  const data = body?.data;
  if (body?.code !== 0 || data?.id !== ctx.taskId) return { status: "UNKNOWN" };
  const status = data.status;
  const progress = Number.isInteger(data.progress) && data.progress >= 0 && data.progress <= 100 ? data.progress + "%" : undefined;
  const completed = () => (chargedBeans(ctx) === null ? { status: "IN_PROGRESS", progress: "100%" } : { status: "SUCCESS" });
  if (ctx.action === AVATAR_ACTION) {
    if (status === 2) return completed();
    if (status === 1) return { status: "IN_PROGRESS", progress };
    if (status === 4 || status === 5) return { status: "FAILURE", reason: "Chanjing avatar training failed" };
  } else if (ctx.action === VOICE_ACTION) {
    if (status === 2) return completed();
    if (status === 0 || status === 1) return { status: status === 0 ? "QUEUED" : "IN_PROGRESS", progress };
    if (status === 3 || status === 4 || status === 99) return { status: "FAILURE", reason: "Chanjing voice training failed" };
  } else {
    if (status === 30 && isHTTPS(data.video_url) && validDuration(data.duration)) return completed();
    if (status === 10) return { status: data.queue_status === "queued" ? "QUEUED" : "IN_PROGRESS", progress };
    if (Number.isInteger(status) && status >= 40 && status < 60) return { status: "FAILURE", reason: "Chanjing video generation failed" };
  }
  return { status: "UNKNOWN" };
}

const TTS_SECONDS_PER_CHARACTER = { cn: 0.234, en: 0.365, ja: 0.4, ko: 0.574, de: 0.379, fr: 0.345 };

export function extractUsage(ctx) {
  if (ctx.usagePurpose === "billing_ratios") throw new Error("Chanjing tasks require a usage expression for beans");
  if (ctx.action === AVATAR_ACTION) return { avatars: 1, beans: ctx.requestBody.train_type === "figure" ? 80 : 160 };
  if (ctx.action === VOICE_ACTION) return { beans: 80 };
  const { audio } = videoRequest(ctx.requestBody);
  const pace = Object.hasOwn(TTS_SECONDS_PER_CHARACTER, audio.language) ? TTS_SECONDS_PER_CHARACTER[audio.language] : 0.45;
  const seconds = Math.min(MAX_SECONDS, Math.max(1, Math.ceil((audio.tts.text[0].length * pace) / audio.tts.speed)));
  return { beans: seconds, seconds };
}

export function extractUsageOnComplete(ctx, result, body) {
  const beans = chargedBeans(ctx);
  if (result.status !== "SUCCESS" || beans === null) return null;
  const duration = body?.data?.duration;
  return ctx.action === VIDEO_ACTION && validDuration(duration) ? { beans, seconds: duration } : { beans };
}

export function listArtifacts(task) {
  return task.status === "SUCCESS" && task.action === VIDEO_ACTION && isHTTPS(task.data?.data?.video_url) ? [{ key: "video", type: "video" }] : [];
}

export function buildContentRequest(ctx) {
  const url = ctx.data?.data?.video_url;
  if (ctx.artifactKey !== "video" || !isHTTPS(url)) throw new Error("artifact_not_found");
  return { url, method: ctx.clientRequest.method, credentialless: true };
}

export const native = {
  uploadRequest(ctx) {
    const name = ctx.query.name?.[0];
    const service = ctx.query.service?.[0] ?? "customised_person";
    if (service !== "customised_person" && service !== "prompt_audio") throw new Error("Invalid Chanjing training upload service");
    const extension = service === "prompt_audio" ? /\.(wav|mp3|m4a)$/i : /\.(mp4|mov|webm)$/i;
    if (
      typeof name !== "string" ||
      name.length > 255 ||
      /[\\/]/.test(name) ||
      [...name].some((char) => char < " " || char === "\x7f") ||
      !extension.test(name)
    ) {
      throw new Error("A supported training filename is required");
    }
    return { path: UPLOAD + "?service=" + service + "&name=" + encodeURIComponent(name) };
  },
  uploadLink(_ctx, response) {
    const data = response.body?.data;
    if (response.body?.code !== 0 || !isID(data?.file_id) || !isHTTPS(data.sign_url) || typeof data.mime_type !== "string") {
      return { __status: 502, __body: { code: 502, msg: "Chanjing did not return an upload link" } };
    }
    return {
      code: 0,
      data: { file_id: data.file_id, sign_url: data.sign_url, mime_type: data.mime_type, full_path: isHTTPS(data.full_path) ? data.full_path : undefined },
    };
  },
  createAvatar(ctx) {
    return { kind: "submit", model: AVATAR_MODEL, action: AVATAR_ACTION, requestBody: avatarRequest(jsonBody(ctx)) };
  },
  createVoice(ctx) {
    return { kind: "submit", model: VOICE_MODEL, action: VOICE_ACTION, requestBody: voiceRequest(jsonBody(ctx)) };
  },
  createVideo(ctx) {
    const requestBody = videoRequest(jsonBody(ctx));
    const intent = { kind: "submit", model: VIDEO_MODEL, action: VIDEO_ACTION, requestBody };
    const refs = [requestBody.person_task_id, requestBody.audio.tts.audio_man].filter(isTaskID);
    if (refs.length > 0) intent.originTaskIds = [...new Set(refs)];
    return intent;
  },
  created(_ctx, task) {
    return { code: 0, data: task.task_id };
  },
  videoStatus(ctx, task) {
    const upstreamStatus = task.data?.data?.status;
    if (!Number.isInteger(upstreamStatus) || upstreamStatus < 10) throw new Error("artifact_not_found");
    const status = task.status === "SUCCESS" ? 30 : task.status === "FAILURE" ? 50 : 10;
    const data = { id: task.task_id, status, progress: Number.parseInt(task.progress, 10) || 0, msg: task.fail_reason };
    if (status === 30) {
      data.duration = task.data?.data?.duration;
      data.video_url = ctx.artifacts.video?.url;
    }
    return { code: 0, data };
  },
};
