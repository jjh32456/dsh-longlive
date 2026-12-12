/**
 * topic-judge — 2.3.2 话题判定的**纯字面**判据。
 *
 * 设计约束（写死，不许改）：
 *   - **不许引入语义/向量判断**：不调 embedding、不做相似度模型、不猜「意思差不多」。
 *     所有判据只能是字面：归一化后的相等、子串包含、bigram 包含比例。
 *   - 「判不了」必须说判不了：任一入参为空、或没有可比较的 bigram 时返回 unknown，
 *     **不许猜成 continue / same**。
 *   - 确定性：同输入同输出；不读文件、不读环境变量、不读时钟、不用随机数。
 *
 * 背景（2.3.2 红队实测）：`st.lastQueryText` 里存的是 buildQueryText 拼接串
 * （含【首条消息】/【最近第 N 条】/【工作目录】包装段），直接用它和本轮 queryText
 * 做「精确相等」只能判拼接串，判不了用户原句。本文件先提供纯函数，接线由 index.js
 * 的写入域负责（本文件不接线、不改任何既有文件）。
 *
 * 导出消费状态（审计口径，别当死代码删）：
 *   - `userSentenceOf`：2.3.2 已接线，index.js 每轮算出并存 st.lastUserSentence。
 *   - `isSameQuestion` / `topicRelation`：**为话题切换改造预留的接口，2.3.2 未消费**。
 *     消费点（2.3.3 门层 / 话题锁）尚未落地；这里只冻结判据与返回口径，不是遗漏，
 *     也不许为了「看起来接线了」而硬塞调用——改门层时再从这里引用。
 */

const FULL_WIDTH_START = 0xff01;
const FULL_WIDTH_END = 0xff5e;
const FULL_WIDTH_SPACE = 0x3000;
const DEFAULT_MIN_CHARS = 6;
const DEFAULT_SWITCH_CONTAINMENT = 0.25;

/** 全角 ASCII 区（U+FF01–U+FF5E）转半角；表意空格 U+3000 转普通空格。 */
function toHalfWidth(text) {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code >= FULL_WIDTH_START && code <= FULL_WIDTH_END) {
      out += String.fromCharCode(code - 0xfee0);
    } else if (code === FULL_WIDTH_SPACE) {
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out;
}

/** 按 Unicode code point 数长度，避免把中文/代理对按 UTF-16 单元数错。 */
function charLength(text) {
  return Array.from(text).length;
}

function bigrams(text) {
  const chars = Array.from(text);
  const out = new Set();
  for (let i = 0; i + 1 < chars.length; i += 1) {
    out.add(chars[i] + chars[i + 1]);
  }
  return out;
}

/**
 * 1. 归一化：全角转半角、小写化、去所有空白、去结尾标点。
 *    中文保持原字符（只做上述机械变换）。
 *    注意顺序：必须先全角转半角再 toLowerCase，否则全角大写字母（如 Ａ U+FF21）
 *    会先变成全角小写 ａ（U+FF41），再减 0xFEE0 就变成 '@'。
 *
 * @param {unknown} text
 * @returns {string} 归一化结果；非字符串/空串 → ''
 */
export function normalizeQuery(text) {
  if (typeof text !== 'string') return '';
  let value = toHalfWidth(text).toLowerCase();
  value = value.replace(/\s+/g, ''); // 去空白（含刚转出来的普通空格）
  value = value.replace(/\p{P}+$/u, ''); // 只去结尾标点，不动句子中间的标点
  return value;
}

/**
 * 2. 同一句重复问？——只认字面。
 *    - 归一化后完全相等 → true；
 *    - 或一方完整包含另一方，且短的那一方 ≥ minChars 个字符 → true；
 *    - 其余（含语义相近但字面不同）→ false。
 *
 * @param {unknown} a
 * @param {unknown} b
 * @param {{minChars?: number}} [options]
 * @returns {boolean}
 */
export function isSameQuestion(a, b, { minChars = DEFAULT_MIN_CHARS } = {}) {
  const left = normalizeQuery(a);
  const right = normalizeQuery(b);
  if (left === '' || right === '') return false;
  if (left === right) return true;

  const min = Number.isFinite(Number(minChars))
    ? Math.max(1, Math.floor(Number(minChars)))
    : DEFAULT_MIN_CHARS;
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  if (charLength(shorter) < min) return false;
  return longer.includes(shorter);
}

/**
 * bigram 包含比例（不是 Dice）：当前句的 bigram 有多大比例已经出现在上一句里。
 * 分母只算 current，口径与 recall-core.mjs 的 containment() 一致。
 * 任一串凑不出 bigram（长度 < 2）→ null，表示判不了。
 */
function containmentRatio(current, last) {
  const a = bigrams(current);
  if (a.size === 0) return null;
  const b = bigrams(last);
  if (b.size === 0) return null;
  let intersection = 0;
  for (const gram of a) {
    if (b.has(gram)) intersection += 1;
  }
  return Math.round((intersection / a.size) * 1000) / 1000;
}

/**
 * 3. 话题是否延续？——字面 bigram 包含比例，低于阈值算换话题。
 *
 *   relation 的取值只有四种：
 *     'same'     ：归一化后相等，或 isSameQuestion（一方完整包含另一方且短句 ≥ 6）；
 *     'continue' ：不是同一句，但 overlap ≥ switchContainment；
 *     'switch'   ：overlap < switchContainment；
 *     'unknown'  ：任一入参归一化后为空，或凑不出 bigram（判不了就别猜）。
 *
 * @param {{current?: unknown, last?: unknown, switchContainment?: number}} [input]
 * @returns {{relation: 'same'|'continue'|'switch'|'unknown', overlap: number}}
 */
export function topicRelation({
  current,
  last,
  switchContainment = DEFAULT_SWITCH_CONTAINMENT,
} = {}) {
  const now = normalizeQuery(current);
  const before = normalizeQuery(last);
  if (now === '' || before === '') return { relation: 'unknown', overlap: 0 };
  if (now === before) return { relation: 'same', overlap: 1 };

  const overlap = containmentRatio(now, before);
  if (overlap === null) return { relation: 'unknown', overlap: 0 };

  if (isSameQuestion(now, before)) return { relation: 'same', overlap };

  const threshold = Number.isFinite(Number(switchContainment))
    ? Math.min(Math.max(Number(switchContainment), 0), 1)
    : DEFAULT_SWITCH_CONTAINMENT;
  return { relation: overlap >= threshold ? 'continue' : 'switch', overlap };
}

/**
 * buildQueryText 的包装段标记；只识别这三个**可验证**的格式，
 * 不做任何语义推断。
 */
const SEGMENT_MARKER = /【(首条消息|最近第\s*\d+\s*条|工作目录)】/g;

/**
 * 4. 从拼接查询串里取回「用户原句」。
 *
 *    只做可验证的格式剥离：
 *      - 识别【首条消息】/【最近第 N 条】/【工作目录】三个包装段；
 *      - 取**最后一条**【最近第 N 条】的正文（最近一轮的用户原句）；
 *      - 没有最近条时取【首条消息】的正文；
 *      - 剥不出来（没有包装段/正文为空）→ 返回 ''，**绝不返回整串冒充原句**。
 *
 *    已知边界：用户自己正文里若出现同字面的包装标记，格式上与其无法区分；
 *    这里按最早出现的标记切段（宁可少剥，不猜语义）。
 *
 * @param {unknown} builtQueryText
 * @returns {string}
 */
export function userSentenceOf(builtQueryText) {
  if (typeof builtQueryText !== 'string' || builtQueryText === '') return '';
  const text = builtQueryText.replace(/\r\n?/g, '\n');

  const matches = [...text.matchAll(SEGMENT_MARKER)];
  if (matches.length === 0) return '';

  const segments = [];
  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    const start = match.index + match[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    segments.push({ kind: match[1], body: text.slice(start, end).trim() });
  }

  const recent = segments.filter((segment) => segment.kind.startsWith('最近第'));
  if (recent.length > 0) return recent[recent.length - 1].body;

  const first = segments.find((segment) => segment.kind === '首条消息');
  return first ? first.body : '';
}
