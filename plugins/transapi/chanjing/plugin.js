const BASE_URL = "https://open-api.chanjing.cc";
const AVATAR_MODEL = "chanjing-custom-avatar";
const VIDEO_MODEL = "chanjing-talking-video";
const AVATAR_ACTION = "custom_avatar";
const VIDEO_ACTION = "talking_video";
const CREATE_AVATAR = "/open/v1/create_customised_person";
const GET_AVATAR = "/open/v1/customised_person";
const CREATE_VIDEO = "/open/v1/create_video";
const GET_VIDEO = "/open/v1/video";
const UPLOAD = "/open/v1/common/create_upload_url";
const MAX_SECONDS = 3600;

export const meta = {
  apiVersion: 1,
  key: "chanjing",
  name: { en: "Chanjing", zh: "蝉镜" },
  icon: "text",
  description: { en: "Chanjing avatar training and talking video generation", zh: "蝉镜数字人定制与口播视频生成" },
  version: "1.0.2",
  author: { name: "TRAPI" },
  baseUrl: BASE_URL,
  models: [AVATAR_MODEL, VIDEO_MODEL],
  fetchMode: "per_task",
  routes: [
    { method: "GET", path: "/chanjing" + UPLOAD, type: "read", source: "upstream", build: "uploadRequest", render: "uploadLink" },
    { method: "POST", path: "/chanjing" + CREATE_AVATAR, type: "submit", decode: "createAvatar", render: "created" },
    { method: "GET", path: "/chanjing" + GET_AVATAR, type: "query", taskIdParam: "id", render: "avatarStatus" },
    { method: "POST", path: "/chanjing" + CREATE_VIDEO, type: "submit", decode: "createVideo", render: "created" },
    { method: "GET", path: "/chanjing" + GET_VIDEO, type: "query", taskIdParam: "id", render: "videoStatus" },
  ],
  usageProfiles: [
    {
      models: [AVATAR_MODEL],
      schema: { avatars: { type: "number", unit: "count", description: { en: "Avatar training unit price", zh: "数字人定制单价" } } },
    },
    {
      models: [VIDEO_MODEL],
      schema: {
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
    !/^[\x21-\x7e]+$/.test(token) ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= utils.unixNow() + 30
  ) {
    throw new Error("Chanjing did not issue a valid access token");
  }
  return { credential: { appId, secretKey }, headers: { access_token: token }, expiresAt, accountId: appId };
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

export function signRequest(ctx, request) {
  requireVendorBase(ctx);
  if (!request.url.startsWith(BASE_URL + "/open/v1/")) throw new Error("Chanjing request destination is invalid");
  if (!ctx.credential?.appId) throw new Error("Connect a Chanjing account in the channel settings");
  return {};
}

function isID(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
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
  if (!ctx.credential?.appId) throw new Error("Connect a Chanjing account in the channel settings");
  const headers = { "Content-Type": "application/json" };
  if (ctx.upstreamModel === AVATAR_MODEL && (!ctx.action || ctx.action === AVATAR_ACTION)) {
    return { url: BASE_URL + CREATE_AVATAR, method: "POST", headers, action: AVATAR_ACTION, body: avatarRequest(ctx.requestBody) };
  }
  if (ctx.upstreamModel !== VIDEO_MODEL || (ctx.action && ctx.action !== VIDEO_ACTION)) throw new Error("Invalid Chanjing task model");
  const body = videoRequest(ctx.requestBody);
  if (body.person_task_id !== undefined) {
    const origin = ctx.originTasks?.[0];
    if (origin?.taskId !== body.person_task_id || origin.action !== AVATAR_ACTION || origin.status !== "SUCCESS" || !isID(origin.upstreamTaskId)) {
      throw new Error("person_task_id must identify a completed Chanjing avatar training task");
    }
    body.person.id = origin.upstreamTaskId;
    body.audio.tts.audio_man ??= origin.data?.data?.audio_man_id;
    if (!isID(body.audio.tts.audio_man)) throw new Error("This avatar needs an existing audio.tts.audio_man ID");
    delete body.person_task_id;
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
  return { taskId: body.data, taskData: { code: 0, data: { id: body.data, status: ctx.action === AVATAR_ACTION ? 1 : 10 } } };
}

export function buildQueryRequest(ctx) {
  requireVendorBase(ctx);
  const path = ctx.action === AVATAR_ACTION ? GET_AVATAR : GET_VIDEO;
  return { url: BASE_URL + path + "?id=" + encodeURIComponent(ctx.taskId), method: "GET" };
}

function validDuration(duration) {
  return Number.isFinite(duration) && duration > 0 && duration <= MAX_SECONDS;
}

export function parseTaskResult(ctx, body) {
  const data = body?.data;
  if (body?.code !== 0 || data?.id !== ctx.taskId) return { status: "UNKNOWN" };
  const status = data.status;
  const progress = Number.isInteger(data.progress) && data.progress >= 0 && data.progress <= 100 ? data.progress + "%" : undefined;
  if (ctx.action === AVATAR_ACTION) {
    if (status === 2) return { status: "SUCCESS" };
    if (status === 1) return { status: "IN_PROGRESS", progress };
    if (status === 4 || status === 5) return { status: "FAILURE", reason: "Chanjing avatar training failed" };
  } else {
    if (status === 30 && isHTTPS(data.video_url) && validDuration(data.duration)) return { status: "SUCCESS" };
    if (status === 10) return { status: data.queue_status === "queued" ? "QUEUED" : "IN_PROGRESS", progress };
    if (Number.isInteger(status) && status >= 40 && status < 60) return { status: "FAILURE", reason: "Chanjing video generation failed" };
  }
  return { status: "UNKNOWN" };
}

const TTS_SECONDS_PER_CHARACTER = { cn: 0.234, en: 0.365, ja: 0.4, ko: 0.574, de: 0.379, fr: 0.345 };

export function extractUsage(ctx) {
  if (ctx.action === AVATAR_ACTION) return ctx.usagePurpose === "billing_ratios" ? null : { avatars: 1 };
  if (ctx.usagePurpose === "billing_ratios") throw new Error("Chanjing talking video requires a task usage expression for seconds");
  const { audio } = videoRequest(ctx.requestBody);
  const pace = Object.hasOwn(TTS_SECONDS_PER_CHARACTER, audio.language) ? TTS_SECONDS_PER_CHARACTER[audio.language] : 0.45;
  const seconds = Math.ceil((audio.tts.text[0].length * pace) / audio.tts.speed);
  return { seconds: Math.min(MAX_SECONDS, Math.max(1, seconds)) };
}

export function extractUsageOnComplete(ctx, result, body) {
  const duration = body?.data?.duration;
  if (ctx.action === VIDEO_ACTION && result.status === "SUCCESS" && body?.code === 0 && validDuration(duration)) return { seconds: duration };
  return null;
}

const ARTIFACTS = {
  video: { field: "video_url", type: "video" },
  preview: { field: "preview_url", type: "video" },
  cover: { field: "pic_url", type: "image" },
};

export function listArtifacts(task) {
  if (task.status !== "SUCCESS") return [];
  const data = task.data?.data;
  const keys = task.action === AVATAR_ACTION ? ["preview", "cover"] : ["video"];
  return keys.filter((key) => isHTTPS(data?.[ARTIFACTS[key].field])).map((key) => ({ key, type: ARTIFACTS[key].type }));
}

export function buildContentRequest(ctx) {
  const key = ctx.artifactKey;
  if (!Object.hasOwn(ARTIFACTS, key)) throw new Error("artifact_not_found");
  const url = ctx.data?.data?.[ARTIFACTS[key].field];
  if (!isHTTPS(url)) throw new Error("artifact_not_found");
  return { url, method: ctx.clientRequest.method, credentialless: true };
}

export const native = {
  uploadRequest(ctx) {
    const name = ctx.query.name?.[0];
    if (
      typeof name !== "string" ||
      name.length > 255 ||
      /[\\/]/.test(name) ||
      [...name].some((char) => char < " " || char === "\x7f") ||
      !/\.(mp4|mov|webm)$/i.test(name)
    ) {
      throw new Error("A filename ending in .mp4, .mov or .webm is required");
    }
    return { path: UPLOAD + "?service=customised_person&name=" + encodeURIComponent(name) };
  },
  uploadLink(_ctx, response) {
    const data = response.body?.data;
    if (response.body?.code !== 0 || !isID(data?.file_id) || !isHTTPS(data.sign_url) || typeof data.mime_type !== "string") {
      return { __status: 502, __body: { code: 502, msg: "Chanjing did not return an upload link" } };
    }
    return { code: 0, data: { file_id: data.file_id, sign_url: data.sign_url, mime_type: data.mime_type } };
  },
  createAvatar(ctx) {
    return { kind: "submit", model: AVATAR_MODEL, action: AVATAR_ACTION, requestBody: avatarRequest(jsonBody(ctx)) };
  },
  createVideo(ctx) {
    const requestBody = videoRequest(jsonBody(ctx));
    const intent = { kind: "submit", model: VIDEO_MODEL, action: VIDEO_ACTION, requestBody };
    if (requestBody.person_task_id !== undefined) intent.originTaskIds = [requestBody.person_task_id];
    return intent;
  },
  created(_ctx, task) {
    return { code: 0, data: task.task_id };
  },
  avatarStatus(ctx, task) {
    const source = task.data?.data ?? {};
    if (source.status >= 10) throw new Error("artifact_not_found");
    const status = task.status === "SUCCESS" ? 2 : task.status === "FAILURE" ? 4 : 1;
    const data = { id: task.task_id, status, progress: Number.parseInt(task.progress, 10) || 0, err_reason: task.fail_reason };
    if (status === 2) {
      data.person_task_id = task.task_id;
      data.audio_man_id = source.audio_man_id;
      data.preview_url = ctx.artifacts.preview?.url;
      data.pic_url = ctx.artifacts.cover?.url;
    }
    return { code: 0, data };
  },
  videoStatus(ctx, task) {
    if (task.data?.data?.status < 10) throw new Error("artifact_not_found");
    const status = task.status === "SUCCESS" ? 30 : task.status === "FAILURE" ? 50 : 10;
    const data = { id: task.task_id, status, progress: Number.parseInt(task.progress, 10) || 0, msg: task.fail_reason };
    if (status === 30) {
      data.duration = task.data?.data?.duration;
      data.video_url = ctx.artifacts.video?.url;
    }
    return { code: 0, data };
  },
};
