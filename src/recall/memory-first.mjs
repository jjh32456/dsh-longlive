// memory-first.mjs — 潜意识召回谓词（memory-first v11）
//
// 依据：PLAN-MEMORY-FIRST.md §1（冻结规则表 11 条）。
// 纯函数：输入最后一条真实用户消息文本，输出统一判决形状
//   { recall:boolean, verdict:'recall'|'skip', rule, rule_no, matched_clause, why }
// 规则实现只做字面匹配（不做语义/概率/打分），逐子句判，「最后一个非 neutral 子句为准」。
// 全函数 try/catch：任何异常都回落成 skip（fail-closed，绝不因为谓词报错而误召回）。
//
// 子句切分：按 ，,。.；;！!？?、…\n：: 切；**代码围栏内的内容不拆句**（整段一个子句），
// 围栏标记只在匹配前剥离。matched_clause 为 1-based 子句序号；default（全 neutral）为 0。

const RULE_NO = Object.freeze({
  abandon: 1,
  negation: 2,
  error: 3,
  correction: 4,
  'new-project': 5,
  cue: 6,
  technical: 7,
  chitchat: 8,
  generic: 9,
  ack: 10,
  default: 11,
});

const CLAUSE_SPLIT_RE = /[，,。.；;！!？?、…\n：:]/;

// 请求动词：只用于 abandon 的「本句无请求动词」闸。
const REQUEST_VERB_RE = /看|查|帮|怎么|为什么|日志|修|处理|先看/;
const ABANDON_RE = /报错就报错|算了|随它|不管了|别管了|不用管了|先不弄/;

// 否定例外（不算否定）：先于直接 skip 判，防 `有没有问题` 被子串 `没有问题` 误杀。
const NEG_EXCEPTION_RE = /是不是|有没有|要不要|能不能|会不会|可不可以|不是.*吗|难道.*吗|特别|分别|区别|个别|类别|级别|性别|告别|辨别|差别/;

const NEG_TARGETS = '回忆|查|管|想|改|修|看|找|弄|做|搞|碰|动|报错|异常|错误|失败|bug|问题';
const NEG_PREFIX_RE = new RegExp(
  `(并|也|都|根本|从来)?\\s*(是)?\\s*(没有|没|不|未|不是)\\s*(什么|啥)?(?:${NEG_TARGETS})`,
);
const NEG_SUBJECT_RE = /(这|那)(个|种|条|段|行|时候)?\s*(不是|没有|没|不|未)\s*(报错|异常|错误|失败|bug|问题)/;
const NEG_ANY_RE = new RegExp(
  `(?:不用|不要|不必|无需|先不)(?:${NEG_TARGETS})`
    + `|(?<!特)(?<!分)(?<!区)(?<!个)(?<!类)(?<!级)(?<!性)(?<!告)(?<!辨)(?<!差)(?<!识)别(?:${NEG_TARGETS})`,
);
const NEG_DIRECT_RE = /^(并|也|都|根本|从来)?(没|没有)(什么|啥)?问题$/;
const NEG_PROBLEM_RE = /没毛病|无问题/;

const ERROR_ZH_RE = /报错|异常|堆栈|失败|崩溃|闪退|卡死|白屏|黑屏|无响应|卡住|死机|崩了|跑不起来|错误|bug/;
const ERROR_EN_RE = /\b[A-Za-z_$][\w$]*Error\b|\berror\b|exception|traceback|stack trace|failed|crash/i;
const CORRECTION_RE = /不对|错了|改一下|修正|修复|修一下|改掉|改正/;
const NEW_PROJECT_RE = /新项目|新工程|新坑|立项|开个新(项目|工程|坑|单|活)|从零做(一个)?|从零(建|搞|开)(一个)?(项目|工程|东西)/;
const CUE_RE = /记得|回忆|之前|上次|在哪|说过|提过|旧账|remember|recall|last time|before|你说的那个|你刚说.*那个|刚才说.*那个|上面说的那个|前面说的那个|那个(项目|文件|报告|事|怎么|如何|问题)/i;
const TECHNICAL_RE = /怎么(优化|解决|写|查|改|修|弄)|为什么|如何|这段代码|代码|bug|修复|实现|性能|问题/;
const CHITCHAT_RE = /天气|吃饭|吃过|颜色|好看|随便聊|好困|太累|累了|心情|睡觉|游戏/;
const GENERIC_RE = /帮我(看|查|改|修|找|分析)|看看|看下|你看(下|看|这个|一下)|查一下|找一下|修复一下|修一下|先看|看日志|处理|非.*不可/;

// 方案 §1 写作「长度≤6 的纯应答词」；这里用**整串锚定**的单应答词表实现，实际口径比
// 「≤6」更窄（不会把「报错了」这类短句误当应答），行为与方案一致、无放宽。
const ACK_RE = /^(好|嗯|收到|ok|okay|继续|行|可以|对|是的|谢谢)[。.!！?？,，~\s]*$/i;

/** 围栏感知切子句：``` 内的换行/标点不切；返回去重后的非空子句数组。 */
function splitClauses(text) {
  const source = String(text ?? '');
  const clauses = [];
  let buffer = '';
  let index = 0;
  const push = () => {
    const stripped = buffer.replace(/```[a-zA-Z0-9_+-]*/g, ' ').replace(/\s+/g, ' ').trim();
    if (stripped !== '') clauses.push(stripped);
    buffer = '';
  };
  while (index < source.length) {
    if (source.startsWith('```', index)) {
      const close = source.indexOf('```', index + 3);
      if (close === -1) {
        buffer += source.slice(index);
        break;
      }
      buffer += source.slice(index, close + 3);
      index = close + 3;
      continue;
    }
    const char = source[index];
    if (CLAUSE_SPLIT_RE.test(char)) {
      push();
      index += 1;
      continue;
    }
    buffer += char;
    index += 1;
  }
  push();
  return clauses;
}

function skip(rule, why, clause = 0) {
  return { recall: false, verdict: 'skip', rule, rule_no: RULE_NO[rule] ?? RULE_NO.default, matched_clause: clause, why };
}

function recall(rule, why, clause) {
  return { recall: true, verdict: 'recall', rule, rule_no: RULE_NO[rule] ?? RULE_NO.default, matched_clause: clause, why };
}

function isNegation(clause) {
  if (NEG_EXCEPTION_RE.test(clause)) return false;
  if (NEG_SUBJECT_RE.test(clause)) return true;
  if (NEG_PREFIX_RE.test(clause)) return true;
  if (NEG_ANY_RE.test(clause)) return true;
  if (NEG_DIRECT_RE.test(clause)) return true;
  if (NEG_PROBLEM_RE.test(clause)) return true;
  return false;
}

/**
 * 单子句判：返回 `{kind:'recall'|'skip'|'neutral', rule, why}`。
 * 顺序即规则表顺序（abandon → negation → error → correction → new-project → cue →
 * technical → chitchat/generic → generic → neutral）。abandon 的「本句无请求动词」由调用方
 * 用整句预判（hasRequestVerb），这里只在允许时命中。
 */
function classifyClause(clause, clauseNo, hasRequestVerb) {
  if (!hasRequestVerb && ABANDON_RE.test(clause)) {
    return { kind: 'skip', rule: 'abandon', why: 'abandon' };
  }
  if (isNegation(clause)) {
    return { kind: 'skip', rule: 'negation', why: 'negation' };
  }
  if (ERROR_ZH_RE.test(clause) || ERROR_EN_RE.test(clause)) {
    return { kind: 'recall', rule: 'error', why: 'error' };
  }
  if (CORRECTION_RE.test(clause)) {
    return { kind: 'recall', rule: 'correction', why: 'correction' };
  }
  if (NEW_PROJECT_RE.test(clause)) {
    return { kind: 'recall', rule: 'new-project', why: 'new-project' };
  }
  if (CUE_RE.test(clause)) {
    return { kind: 'recall', rule: 'cue', why: 'cue' };
  }
  if (TECHNICAL_RE.test(clause)) {
    return { kind: 'recall', rule: 'technical', why: 'technical' };
  }
  const chitchat = CHITCHAT_RE.test(clause);
  const generic = GENERIC_RE.test(clause);
  if (chitchat && generic) {
    // 同一子句内闲话 + 泛请求、且无技术问句（技术问句已在上面召回）→ skip。
    return { kind: 'skip', rule: 'chitchat', why: 'chitchat' };
  }
  if (generic) {
    return { kind: 'recall', rule: 'generic', why: 'generic' };
  }
  if (chitchat) {
    // 跨子句闲话只作 neutral，不撤销别的子句的 recall。
    return { kind: 'neutral', rule: 'chitchat', why: 'chitchat-neutral' };
  }
  if (ACK_RE.test(clause)) return { kind: 'neutral', rule: 'ack', why: 'ack' };
  return { kind: 'neutral', rule: 'default', why: 'neutral' };
}

/**
 * memory-first 谓词主入口（纯函数）。
 * @param {string} text 最后一条真实用户消息文本
 * @returns {{recall:boolean, verdict:'recall'|'skip', rule:string, rule_no:number, matched_clause:number, why:string}}
 */
export function shouldRecall(text) {
  try {
    const source = typeof text === 'string' ? text : '';
    if (source.trim() === '') {
      return { recall: false, verdict: 'skip', rule: 'default', rule_no: RULE_NO.default, matched_clause: 0, why: 'non-user' };
    }
    const clauses = splitClauses(source);
    const hasRequestVerb = REQUEST_VERB_RE.test(source);
    let matched = null;
    for (let index = 0; index < clauses.length; index += 1) {
      const decided = classifyClause(clauses[index], index + 1, hasRequestVerb);
      if (decided.kind !== 'neutral') {
        matched = { ...decided, clause: index + 1 };
      }
    }
    if (matched === null) {
      // 全 neutral → default（rule 11）；纯应答也落这里（ack 只作 neutral 标记）。
      return skip('default', 'default', 0);
    }
    return matched.kind === 'recall'
      ? recall(matched.rule, matched.why, matched.clause)
      : skip(matched.rule, matched.why, matched.clause);
  } catch (error) {
    return {
      recall: false,
      verdict: 'skip',
      rule: 'default',
      rule_no: RULE_NO.default,
      matched_clause: 0,
      why: `error-fallback:${error?.code ?? error?.message ?? 'unknown'}`,
    };
  }
}

export default shouldRecall;
