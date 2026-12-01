import { analyzeHealthSeries } from "./analysis.js";
import { analyzeSleepRhythm } from "./sleepRhythm.js";
import { analyzeWorkoutSessions } from "./workoutAnalysis.js";
import { buildWeeklyBrief } from "./weeklyBrief.js";
import {
  getAuthStatus,
  getHealthMe,
  getHealthHistory,
  getHealthSeries,
  getLoginStatus,
  getLatestHealth,
  getRelatives,
  getWorkouts,
  hasPassTokenConfiguration,
  markTokenExpired,
  markTokenVerified,
  pollQrLogin,
  exchangePassTokenSession,
  startQrLogin,
} from "./xiaomi.js";

const emptySchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

const targetProperties = {
  target: {
    type: "string",
    enum: ["self", "relative"],
    default: "self",
    description: "查询本人时使用 self（默认）；查询亲友、家人或指定用户时使用 relative。",
  },
  relative_uid: {
    oneOf: [
      { type: "string", pattern: "^(?:0*[1-9][0-9]*)$" },
      { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    ],
    description: "target=relative 时必填，必须是正整数或正数字符串。先调用 health_relatives 获取。",
  },
};

const targetSchema = {
  type: "object",
  properties: {
    ...targetProperties,
  },
  // target=self 时禁止 relative_uid 的校验在 parseTarget 运行时完成，
  // 此处不再用 schema 条件分支（部分客户端会错误求值 not 分支）。
  additionalProperties: false,
};

const daysSchema = {
  type: "object",
  properties: {
    ...targetProperties,
    days: {
      type: "integer",
      minimum: 1,
      maximum: 30,
      default: 7,
      description: "查询天数，默认 7，最多 30。",
    },
  },
  additionalProperties: false,
};

const selfDaysSchema = {
  type: "object",
  properties: {
    days: {
      type: "integer",
      minimum: 1,
      maximum: 30,
      default: 7,
      description: "查询天数，默认 7，最多 30。",
    },
  },
  additionalProperties: false,
};

const timezoneProperty = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  default: "UTC",
  description: "用于识别当日未结束记录的 IANA 时区，例如 Europe/Berlin；不重算接口返回的日期。",
};

const analysisSchema = {
  type: "object",
  properties: {
    ...targetProperties,
    days: {
      type: "integer",
      minimum: 8,
      maximum: 30,
      default: 30,
      description: "分析窗口天数，默认 30，范围 8 到 30。",
    },
    recent_days: {
      type: "integer",
      minimum: 3,
      maximum: 14,
      default: 7,
      description: "近期完整日窗口，默认 7；必须小于 days。",
    },
    timezone: timezoneProperty,
  },
  additionalProperties: false,
};

const sleepRhythmSchema = {
  type: "object",
  properties: {
    ...targetProperties,
    days: {
      type: "integer",
      minimum: 1,
      maximum: 30,
      default: 14,
      description: "分析窗口天数，默认 14，范围 1 到 30。",
    },
    timezone: timezoneProperty,
  },
  additionalProperties: false,
};

const historySchema = {
  type: "object",
  properties: {
    ...targetProperties,
    metric: {
      type: "string",
      enum: ["sleep", "heart_rate", "steps"],
      description: "历史查询的单项指标。",
    },
    start_date: {
      type: "string",
      pattern: "^\\d{4}-\\d{2}-\\d{2}$",
      description: "起始日期（含端点，本地日期），YYYY-MM-DD。",
    },
    end_date: {
      type: "string",
      pattern: "^\\d{4}-\\d{2}-\\d{2}$",
      description: "结束日期（含端点，本地日期），YYYY-MM-DD；未来日期截断到今天。",
    },
    timezone: {
      type: "string",
      minLength: 1,
      maxLength: 64,
      default: "Asia/Shanghai",
      description: "用于判定“今天”的 IANA 时区；默认 Asia/Shanghai，与查询窗口的 CST 假设一致。",
    },
  },
  required: ["metric", "start_date", "end_date"],
  additionalProperties: false,
};

const workoutAnalysisSchema = {
  type: "object",
  properties: {
    days: {
      type: "integer",
      minimum: 8,
      maximum: 30,
      default: 28,
      description: "分析窗口天数，默认 28，范围 8 到 30。",
    },
    recent_days: {
      type: "integer",
      minimum: 3,
      maximum: 14,
      default: 7,
      description: "近期窗口宽度（天），默认 7；必须小于 days。",
    },
    timezone: timezoneProperty,
  },
  additionalProperties: false,
};

const weeklyBriefSchema = {
  type: "object",
  properties: {
    days: {
      type: "integer",
      minimum: 8,
      maximum: 42,
      default: 28,
      description: "基线窗口天数，默认 28，范围 8 到 42。",
    },
    recent_days: {
      type: "integer",
      minimum: 3,
      maximum: 14,
      default: 7,
      description: "近期窗口宽度（天），默认 7；必须小于 days。",
    },
    include_workouts: {
      type: "boolean",
      default: true,
      description: "是否纳入运动 session 分析，默认 true。",
    },
    timezone: timezoneProperty,
  },
  additionalProperties: false,
};

export const TOOLS = [
  {
    name: "health_latest",
    description: "查询本人或指定亲友最新的睡眠、心率和步数摘要。用户说“我、我的、本人”时 target=self；说“亲友、家人、指定用户”时 target=relative 并提供 relative_uid。",
    inputSchema: targetSchema,
  },
  {
    name: "health_analyze",
    description: "基于个人历史基线分析步数、距离、calories、睡眠和每日心率摘要。默认比较最近 7 个完整日与此前数据，先报告部分日、缺失、同步和采样质量；结果仅供非诊断性趋势参考。",
    inputSchema: analysisSchema,
  },
  {
    name: "health_sleep",
    description: "查询本人或指定亲友最近的每日睡眠摘要，每天最多一条。用户说“我、我的、本人”时 target=self；查询亲友时 target=relative 并提供 relative_uid。",
    inputSchema: daysSchema,
  },
  {
    name: "health_heart",
    description: "查询本人或指定亲友最近的每日心率统计，不返回全部采样点。用户说“我、我的、本人”时 target=self；查询亲友时 target=relative 并提供 relative_uid。",
    inputSchema: daysSchema,
  },
  {
    name: "health_steps",
    description: "查询本人或指定亲友最近的每日步数摘要，每天最多一条。用户说“我、我的、本人”时 target=self；查询亲友时 target=relative 并提供 relative_uid。",
    inputSchema: daysSchema,
  },
  {
    name: "health_workouts",
    description: "查询本人最近的运动 session 记录（单次运动摘要：类型、开始/结束时间、时长秒数、距离、calories、平均/最高心率，仅透传上游提供的字段）。仅支持本人，暂不支持亲友；不返回原始高频传感器数据。calories 为 Xiaomi 返回值，不解释为 active calories。",
    inputSchema: selfDaysSchema,
  },
  {
    name: "health_workout_analyze",
    description: "基于个人历史分析本人运动 session：最近窗口的次数、活跃天数、总时长和运动类型，以及与此前同宽日历窗口的比较。默认 28 天、最近 7 天窗口。结果仅供非诊断性参考，不构成训练建议。仅支持本人。",
    inputSchema: workoutAnalysisSchema,
  },
  {
    name: "health_sleep_rhythm",
    description: "基于最近窗口的主睡眠记录分析睡眠规律：入睡/起床的环形中位数、时长中位数与 MAD、相邻日入睡偏移、工作日/周末分组和最近 7 天与基线的偏移。结果仅供非诊断性参考。",
    inputSchema: sleepRhythmSchema,
  },
  {
    name: "health_history",
    description:
      "按自定义日期范围（start_date 到 end_date，含端点，本地日期）查询单项历史：metric 选 sleep、heart_rate 或 steps，突破 30 天限制，最多 366 天。未来日期截断到今天；今天的数据标记 partial_today。返回缺失日期和覆盖率。超过 30 天的查询依赖上游接口实际可用性。",
    inputSchema: historySchema,
  },
  {
    name: "health_weekly_brief",
    description:
      "一次调用返回综合健康周报：睡眠、心率、步数与运动 session 的近期窗口与个人基线比较，附可核实变化（observations）、原始数值（evidence）、数据质量和局限说明。结果仅供非诊断性参考，不做因果推断，不推断疾病，不输出恢复评分。仅支持本人。",
    inputSchema: weeklyBriefSchema,
  },
  {
    name: "health_auth_status",
    description: "查看小米凭证是否存在、用户 ID、状态和最后更新时间；不会返回凭证本体。",
    inputSchema: emptySchema,
  },
  {
    name: "health_me",
    description: "查看当前登录的小米账号状态和 user_id，不会返回任何认证凭证。未登录时提示用 health_login_start 取二维码并轮询 health_login_poll。",
    inputSchema: emptySchema,
  },
  {
    name: "health_relatives",
    description: "列出当前登录账号可查询的亲友。返回 relative_uid 和备注；查询亲友健康数据时将 target 设为 relative 并提供该 relative_uid。",
    inputSchema: emptySchema,
  },
  {
    name: "health_login_status",
    description: "查看当前健康 API 会话状态。未登录时用 health_login_start + health_login_poll 扫码登录；不会返回任何 token 或 cookie。",
    inputSchema: emptySchema,
  },
  {
    name: "health_login_refresh",
    description: "使用已配置的小米账号 Secret 重新换取 miothealth 会话。成功时更新 KV；失败时保留当前缓存会话；不会返回任何 token 或 cookie。",
    inputSchema: emptySchema,
  },
  {
    name: "health_login_start",
    description: "发起小米账号扫码登录并返回二维码地址。这是目前实测唯一可用的登录方式：服务端用 passToken 调 serviceLogin 会被小米以 70016 拒绝，且不会下发验证码。请把二维码展示给用户，用手机“设置 > 小米账号 > 扫一扫”扫描，再轮询 health_login_poll。",
    inputSchema: emptySchema,
  },
  {
    name: "health_login_poll",
    description: "轮询扫码登录结果，直到用户扫码确认。成功时把健康会话写入 KV；二维码约 5 分钟过期，过期需重新调用 health_login_start。",
    inputSchema: emptySchema,
  },
];

export class ToolPublicError extends Error {
  constructor(message) {
    super(message);
    this.name = "ToolPublicError";
  }
}

export class ToolValidationError extends ToolPublicError {
  constructor(message) {
    super(message);
    this.name = "ToolValidationError";
  }
}

const toolByName = new Map(TOOLS.map((tool) => [tool.name, tool]));

function assertToolValidation(condition, message) {
  if (!condition) throw new ToolValidationError(message);
}

function isPositiveRelativeUid(value) {
  return (
    (typeof value === "number" && Number.isSafeInteger(value) && value > 0) ||
    (typeof value === "string" && /^(?:0*[1-9][0-9]*)$/.test(value))
  );
}

function validateToolArguments(name, args) {
  const tool = toolByName.get(name);
  if (!tool) throw new ToolValidationError(`未知工具：${name}`);
  assertToolValidation(
    args && typeof args === "object" && !Array.isArray(args),
    "arguments 必须是 JSON 对象",
  );

  const allowed = new Set(Object.keys(tool.inputSchema.properties || {}));
  const unknown = Object.keys(args).filter((key) => !allowed.has(key));
  assertToolValidation(
    unknown.length === 0,
    `工具 ${name} 不支持参数：${unknown.join(", ")}`,
  );

  if (allowed.has("target")) {
    const target = args.target === undefined ? "self" : args.target;
    assertToolValidation(target === "self" || target === "relative", "target 必须是 self 或 relative");
    if (target === "self") {
      assertToolValidation(
        !Object.hasOwn(args, "relative_uid"),
        "target=self 时不允许提供 relative_uid",
      );
    } else {
      assertToolValidation(
        isPositiveRelativeUid(args.relative_uid),
        "target=relative 时必须提供正整数 relative_uid；请先调用 health_relatives",
      );
    }
  }

  if (name === "health_sleep" || name === "health_heart" || name === "health_steps" || name === "health_workouts") {
    parseDays(args);
  }
  if (name === "health_analyze") parseAnalysisArgs(args);
  if (name === "health_workout_analyze") parseAnalysisArgs(args, 28);
  if (name === "health_sleep_rhythm") parseSleepRhythmArgs(args);
  if (name === "health_history") parseHistoryArgs(args);
  if (name === "health_weekly_brief") parseWeeklyBriefArgs(args);
}

const HISTORY_MAX_DAYS = 366;

function isValidDateString(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 10) === value;
}

function parseHistoryArgs(args) {
  const metric = args.metric;
  assertToolValidation(
    metric === "sleep" || metric === "heart_rate" || metric === "steps",
    "metric 必须是 sleep、heart_rate 或 steps",
  );
  for (const field of ["start_date", "end_date"]) {
    assertToolValidation(
      isValidDateString(args[field]),
      `${field} 必须是有效的 YYYY-MM-DD 日期，例如 2026-01-31`,
    );
  }
  const timezone = args.timezone === undefined ? "Asia/Shanghai" : args.timezone;
  if (typeof timezone !== "string" || timezone.length < 1 || timezone.length > 64) {
    throw new ToolValidationError("timezone 必须是 1 到 64 个字符的 IANA 时区");
  }
  // 未来日期截断到今天，再校验范围，因此“从过去某天到远期未来”合法。
  const today = currentDateInTimezone(timezone);
  if (args.start_date > args.end_date) {
    throw new ToolValidationError("start_date 必须不晚于 end_date");
  }
  if (args.start_date > today) {
    throw new ToolValidationError(`start_date 不能晚于今天（${today}）`);
  }
  const endDate = args.end_date > today ? today : args.end_date;
  const days =
    (Date.parse(`${endDate}T00:00:00Z`) -
      Date.parse(`${args.start_date}T00:00:00Z`)) /
      86_400_000 +
    1;
  assertToolValidation(
    days <= HISTORY_MAX_DAYS,
    `日期范围最多 ${HISTORY_MAX_DAYS} 天（含端点）`,
  );
  return {
    metric,
    startDate: args.start_date,
    endDate,
    today,
  };
}

function parseDays(args) {
  if (args.days === undefined) return 7;
  if (!Number.isInteger(args.days) || args.days < 1 || args.days > 30) {
    throw new ToolValidationError("days 必须是 1 到 30 的整数");
  }
  return args.days;
}

function currentDateInTimezone(timezone, now = Date.now()) {
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    throw new ToolValidationError("timezone 必须是有效的 IANA 时区，例如 Europe/Berlin");
  }
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(now)).map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function parseAnalysisArgs(args, defaultDays = 30) {
  const days = args.days === undefined ? defaultDays : args.days;
  const recentDays = args.recent_days === undefined ? 7 : args.recent_days;
  const timezone = args.timezone === undefined ? "UTC" : args.timezone;
  if (!Number.isInteger(days) || days < 8 || days > 30) {
    throw new ToolValidationError("days 必须是 8 到 30 的整数");
  }
  if (!Number.isInteger(recentDays) || recentDays < 3 || recentDays > 14) {
    throw new ToolValidationError("recent_days 必须是 3 到 14 的整数");
  }
  if (recentDays >= days) {
    throw new ToolValidationError("recent_days 必须小于 days");
  }
  if (typeof timezone !== "string" || timezone.length < 1 || timezone.length > 64) {
    throw new ToolValidationError("timezone 必须是 1 到 64 个字符的 IANA 时区");
  }
  currentDateInTimezone(timezone);
  return { days, recentDays, timezone };
}

function parseWeeklyBriefArgs(args) {
  const days = args.days === undefined ? 28 : args.days;
  const recentDays = args.recent_days === undefined ? 7 : args.recent_days;
  const timezone = args.timezone === undefined ? "UTC" : args.timezone;
  if (!Number.isInteger(days) || days < 8 || days > 42) {
    throw new ToolValidationError("days 必须是 8 到 42 的整数");
  }
  if (!Number.isInteger(recentDays) || recentDays < 3 || recentDays > 14) {
    throw new ToolValidationError("recent_days 必须是 3 到 14 的整数");
  }
  if (recentDays >= days) {
    throw new ToolValidationError("recent_days 必须小于 days");
  }
  if (args.include_workouts !== undefined && typeof args.include_workouts !== "boolean") {
    throw new ToolValidationError("include_workouts 必须是布尔值");
  }
  if (typeof timezone !== "string" || timezone.length < 1 || timezone.length > 64) {
    throw new ToolValidationError("timezone 必须是 1 到 64 个字符的 IANA 时区");
  }
  currentDateInTimezone(timezone);
  return { days, recentDays, timezone, includeWorkouts: args.include_workouts !== false };
}

function parseSleepRhythmArgs(args) {
  const days = args.days === undefined ? 14 : args.days;
  const timezone = args.timezone === undefined ? "UTC" : args.timezone;
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    throw new ToolValidationError("days 必须是 1 到 30 的整数");
  }
  if (typeof timezone !== "string" || timezone.length < 1 || timezone.length > 64) {
    throw new ToolValidationError("timezone 必须是 1 到 64 个字符的 IANA 时区");
  }
  currentDateInTimezone(timezone);
  return { days, timezone };
}

function parseTarget(args) {
  const target = args.target === undefined ? "self" : args.target;
  if (target !== "self" && target !== "relative") {
    throw new ToolValidationError("target 必须是 self 或 relative");
  }
  if (target === "self") {
    if (Object.hasOwn(args, "relative_uid")) {
      throw new ToolValidationError("target=self 时不允许提供 relative_uid");
    }
    return { target };
  }
  const relativeUid = args.relative_uid;
  const validUid = isPositiveRelativeUid(relativeUid);
  if (!validUid) {
    throw new ToolValidationError("target=relative 时必须提供正整数 relative_uid；请先调用 health_relatives");
  }
  // 前导零归一化，与 health_relatives 返回的 canonical 形式一致。
  const normalizedUid = typeof relativeUid === "number"
    ? String(relativeUid)
    : String(relativeUid).replace(/^0+/, "");
  return { target, relative_uid: normalizedUid };
}

async function fetchHealthSeriesBundle(env, days, target, fetchImpl, now) {
  const [steps, sleep, heartRate] = await Promise.all([
    getHealthSeries(env, "steps", days, target, fetchImpl, now),
    getHealthSeries(env, "sleep", days, target, fetchImpl, now),
    getHealthSeries(env, "heart_rate", days, target, fetchImpl, now),
  ]);
  return {
    identity: target.target === "self"
      ? { target: "self", user_id: steps.user_id || null }
      : { target: "relative", relative_uid: steps.relative_uid },
    series: {
      steps: steps.data,
      sleep: sleep.data,
      heart_rate: heartRate.data,
    },
  };
}

async function getHealthAnalysis(env, args, fetchImpl) {
  const target = parseTarget(args);
  const { days, recentDays, timezone } = parseAnalysisArgs(args);
  const now = Date.now();
  const { identity, series } = await fetchHealthSeriesBundle(env, days, target, fetchImpl, now);
  const currentDate = currentDateInTimezone(timezone, now);
  const analysis = analyzeHealthSeries(series, {
    currentDate,
    days,
    recentDays,
    nowSeconds: Math.floor(now / 1000),
  });
  return {
    ...identity,
    period: {
      current_date: currentDate,
      days,
      recent_days: recentDays,
      timezone,
    },
    ...analysis,
    caveats: [
      "当前日步数、距离、calories 和每日心率仅作为部分日展示，不进入完整日基线。",
      "总睡眠时长有效但阶段字段全为 0 时，表示睡眠阶段明细不可用，不表示深睡或浅睡实际为零。",
      "结果基于个人历史摘要，仅供非诊断性趋势参考。",
    ],
  };
}

async function getSleepRhythmAnalysis(env, args, fetchImpl) {
  const target = parseTarget(args);
  const { days, timezone } = parseSleepRhythmArgs(args);
  const now = Date.now();
  const sleep = await getHealthSeries(env, "sleep", days, target, fetchImpl, now);
  const currentDate = currentDateInTimezone(timezone, now);
  const sleepMinutes = sleep.data.map((record) => ({
    date: record.date,
    bedtime: typeof record.bedtime === "number" ? record.bedtime / 60 : undefined,
    wake_up_time: typeof record.wake_up_time === "number" ? record.wake_up_time / 60 : undefined,
    total_duration: record.total_duration,
    is_nap: record.is_nap === true,
  }));
  const identity = target.target === "self"
    ? { target: "self", user_id: sleep.user_id || null }
    : { target: "relative", relative_uid: sleep.relative_uid };
  return {
    ...identity,
    period: {
      current_date: currentDate,
      days,
      timezone,
    },
    ...analyzeSleepRhythm(sleepMinutes, {
      currentDate,
      days,
    }),
    caveats: [
      "入睡和起床时刻取自记录时间戳的钟表时刻，未做时区或夏令时校正；跨时区旅行期间结果不可靠。",
      "结果基于个人历史摘要，仅供非诊断性参考；不推断疾病，不输出恢复评分。",
    ],
  };
}

async function getWorkoutAnalysis(env, args, fetchImpl) {
  const { days, recentDays, timezone } = parseAnalysisArgs(args, 28);
  const now = Date.now();
  const workouts = await getWorkouts(env, days, fetchImpl, now);
  const currentDate = currentDateInTimezone(timezone, now);
  return {
    target: "self",
    user_id: workouts.user_id,
    period: {
      current_date: currentDate,
      days,
      recent_days: recentDays,
      timezone,
    },
    ...analyzeWorkoutSessions(workouts.data, {
      currentDate,
      days,
      recentDays,
      nowSeconds: Math.floor(now / 1000),
    }),
    caveats: [
      "运动 session 是完整事件，当前自然日的 session 也计入最近窗口。",
      "没有运动记录不等于没有运动：设备未同步时不会产生新记录，结合 sync.lag_hours 和 days_since_last_workout 解读。",
      "同一天多条 session 全部计数，不自动合并；记录数不推断运动强度或训练负荷。",
      "比较基于本人历史窗口中位数，仅供非诊断性趋势参考。",
    ],
  };
}

async function getWeeklyBrief(env, args, fetchImpl) {
  const { days, recentDays, timezone, includeWorkouts } = parseWeeklyBriefArgs(args);
  const now = Date.now();
  const { identity, series } = await fetchHealthSeriesBundle(env, days, { target: "self" }, fetchImpl, now);
  let workouts = [];
  if (includeWorkouts) {
    workouts = (await getWorkouts(env, days, fetchImpl, now)).data;
  }
  const currentDate = currentDateInTimezone(timezone, now);
  const brief = buildWeeklyBrief(
    { ...series, workouts },
    {
      currentDate,
      days,
      recentDays,
      includeWorkouts,
      nowSeconds: Math.floor(now / 1000),
    },
  );
  return {
    target: "self",
    user_id: identity.user_id,
    ...brief,
    caveats: [
      "综合周报由各指标的独立分析器汇总，比较基于本人历史窗口中位数，仅供非诊断性参考。",
      "只描述可核实的同期变化，不做因果推断，不推断疾病，不输出恢复评分。",
    ],
  };
}

async function withAuthTracking(env, fetchImpl, operation) {
  try {
    const result = await operation();
    await markTokenVerified(env);
    return result;
  } catch (error) {
    if (error?.authExpired) {
      await markTokenExpired(env, error.message);
      if (hasPassTokenConfiguration(env)) {
        await exchangePassTokenSession(env, fetchImpl);
        return operation();
      }
      throw new ToolPublicError(`小米凭证已过期，请重新扫码登录：${error.message}`);
    }
    throw error;
  }
}

export async function callTool(
  name,
  args,
  env,
  fetchImpl = fetch,
) {
  validateToolArguments(name, args);

  switch (name) {
    case "health_latest":
      return withAuthTracking(env, fetchImpl, () =>
        getLatestHealth(env, parseTarget(args), fetchImpl),
      );
    case "health_analyze":
      return withAuthTracking(env, fetchImpl, () =>
        getHealthAnalysis(env, args, fetchImpl),
      );
    case "health_sleep":
      return withAuthTracking(env, fetchImpl, () =>
        getHealthSeries(env, "sleep", parseDays(args), parseTarget(args), fetchImpl),
      );
    case "health_heart":
      return withAuthTracking(env, fetchImpl, () =>
        getHealthSeries(env, "heart_rate", parseDays(args), parseTarget(args), fetchImpl),
      );
    case "health_steps":
      return withAuthTracking(env, fetchImpl, () =>
        getHealthSeries(env, "steps", parseDays(args), parseTarget(args), fetchImpl),
      );
    case "health_workouts":
      return withAuthTracking(env, fetchImpl, () =>
        getWorkouts(env, parseDays(args), fetchImpl),
      );
    case "health_workout_analyze":
      return withAuthTracking(env, fetchImpl, () =>
        getWorkoutAnalysis(env, args, fetchImpl),
      );
    case "health_sleep_rhythm":
      return withAuthTracking(env, fetchImpl, () =>
        getSleepRhythmAnalysis(env, args, fetchImpl),
      );
    case "health_weekly_brief":
      return withAuthTracking(env, fetchImpl, () =>
        getWeeklyBrief(env, args, fetchImpl),
      );
    case "health_history": {
      const historyArgs = parseHistoryArgs(args);
      const historyTarget = parseTarget(args);
      return withAuthTracking(env, fetchImpl, () =>
        getHealthHistory(env, historyArgs, historyTarget, fetchImpl),
      );
    }
    case "health_auth_status":
      return getAuthStatus(env);
    case "health_me":
      return withAuthTracking(env, fetchImpl, () => getHealthMe(env, fetchImpl));
    case "health_relatives":
      return withAuthTracking(env, fetchImpl, () => getRelatives(env, fetchImpl));
    case "health_login_status":
      return getLoginStatus(env, fetchImpl);
    case "health_login_refresh": {
      const token = await exchangePassTokenSession(env, fetchImpl);
      return {
        logged_in: true,
        method: "pass_token",
        user_id: token.user_id,
        session_valid: true,
      };
    }
    case "health_login_start":
      return startQrLogin(env, fetchImpl);
    case "health_login_poll":
      return pollQrLogin(env, fetchImpl);
    default:
      throw new ToolValidationError(`未知工具：${name}`);
  }
}
