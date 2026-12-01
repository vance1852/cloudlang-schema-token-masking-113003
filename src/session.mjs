// 生成端事件流摄取。
//
// 支持两种来源：
//   1. records.json 风格：{ tokenBytes, budget, events:[{kind:'offers'|'selected'}, ...] }
//   2. wire.json 风格：TCP 分片（十六进制），拼接后为换行分隔的 NDJSON 事件信封
//      {"channel":"events","session":"...","record":{...}}
// 分片边界没有消息含义，本模块负责重组并归一为统一事件序列。

import { EventEmitter } from 'node:events';

// 归一单个信封里的记录事件。
function normalizeRecord(record) {
  if (record.kind === 'offers') {
    return { kind: 'offers', ids: [...record.ids], device: record.device ?? 'generator' };
  }
  if (record.kind === 'selected') {
    return { kind: 'selected', id: record.id, device: record.device ?? 'generator' };
  }
  if (record.kind === 'stop' || record.kind === 'stopped') {
    return { kind: 'stop', id: record.id ?? 'STOP', device: record.device ?? 'generator' };
  }
  // 流片事件别名。
  if (record.kind === 'stream') {
    return { kind: 'selected', id: record.id, device: record.device ?? 'generator' };
  }
  return { ...record };
}

// 把若干十六进制 TCP 分片重组为 NDJSON 信封列表。
export function decodeWireSessions(sessions) {
  return sessions.map(chunks => {
    const text = Buffer.concat(chunks.map(c => Buffer.from(c, 'hex'))).toString('utf8');
    return text
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line));
  });
}

// 从 records.json 风格资料提取事件与词片表。
export function eventsFromRecords(records) {
  return {
    vocab: records.tokenBytes,
    budget: records.budget ?? Infinity,
    events: records.events.map(normalizeRecord),
  };
}

// 从 NDJSON 信封流提取事件（跨连接按到达顺序拼接）。
export function eventsFromEnvelopes(envelopes) {
  const events = [];
  for (const env of envelopes) {
    if (env.channel !== 'events') continue;
    events.push(normalizeRecord(env.record));
  }
  return events;
}

export class EventSession extends EventEmitter {
  constructor(executor, { vocab, events, budget } = {}) {
    super();
    this.executor = executor;
    this.vocab = vocab ?? {};
    this.events = events ?? [];
    this.budget = budget;
    if (vocab) executor.replaceVocab(vocab);
  }

  // 逐事件驱动执行器；offers 计算掩码，selected/stop 推进。
  // 返回完整轨迹，包括每一步每个候选的拒绝类别。
  async run() {
    const trace = [];
    let pendingOffers = null;
    for (const ev of this.events) {
      if (ev.kind === 'offers') {
        const mask = this.executor.offer(ev.ids);
        pendingOffers = mask;
        trace.push({ kind: 'offers', ids: ev.ids, mask: summarizeMask(mask) });
        this.emit('offers', mask);
      } else if (ev.kind === 'selected') {
        const allowed = pendingOffers?.allowed ?? [];
        if (!allowed.includes(ev.id)) {
          const rejected = pendingOffers?.rejected.find(r => r.id === ev.id);
          trace.push({
            kind: 'selected-rejected',
            id: ev.id,
            rejection: rejected ?? { category: 'termination', code: 'not-offered', message: '该词片不在允许集合中' },
          });
          this.emit('rejected-select', ev.id, rejected);
          continue;
        }
        const progress = this.executor.select(ev.id);
        trace.push({ kind: 'selected', id: ev.id, progress });
        this.emit('selected', ev.id, progress);
      } else if (ev.kind === 'stop') {
        try {
          const result = this.executor.stop(ev.id);
          trace.push({ kind: 'stopped', result });
          this.emit('stopped', result);
        } catch (err) {
          trace.push({ kind: 'stop-rejected', error: serializeError(err) });
          this.emit('stop-error', err);
        }
      }
    }
    if (!this.executor.finished) {
      trace.push({ kind: 'incomplete', result: this.executor.result() });
    }
    return trace;
  }
}

function summarizeMask(mask) {
  return {
    allowed: mask.allowed,
    rejected: mask.rejected.map(r => ({ id: r.id, category: r.category, code: r.code, message: r.message })),
    canStop: mask.canStop,
    mustStop: mask.mustStop,
  };
}

export function serializeError(err) {
  return {
    name: err.name,
    category: err.category,
    code: err.code,
    message: err.message,
    ...(err.details ? { details: err.details } : {}),
  };
}
