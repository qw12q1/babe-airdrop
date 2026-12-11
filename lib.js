// 空投后端用到的纯逻辑：数量换算、领取记录、限流。
// 这里不依赖任何第三方包，方便单独测试。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 把 "100" 或 "0.5" 这样的十进制字符串，按代币小数位换算成链上最小单位（BigInt）。
// 例如 decimals = 6 时，"100" -> 100000000n。
function toBaseUnits(amountStr, decimals) {
  const s = String(amountStr).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) {
    throw new Error(`AIRDROP_AMOUNT 格式不对：${amountStr}`);
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error(`代币小数位不对：${decimals}`);
  }
  const [whole, frac = ''] = s.split('.');
  if (frac.length > decimals) {
    throw new Error(`AIRDROP_AMOUNT 的小数位比代币多：${amountStr}（代币只有 ${decimals} 位小数）`);
  }
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
  if (units <= 0n) throw new Error('AIRDROP_AMOUNT 必须大于 0');
  return units;
}

// Solana 地址是 base58，32 字节公钥编码后一般是 32 到 44 个字符。
function looksLikeSolanaAddress(address) {
  return typeof address === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
}

// 定长比较，防止通过响应时间猜密钥。
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb) && String(a).length === String(b).length;
}

// 领取记录：保存在一个 JSON 文件里，服务器重启后仍然有效。
// 所有读写都排队执行，同一个地址同时发两次请求也只会成功一次。
class ClaimStore {
  constructor(file) {
    this.file = file;
    this.queue = Promise.resolve();
    this.data = { claims: {} };
    if (fs.existsSync(file)) {
      this.data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!this.data.claims) this.data.claims = {};
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      this._save();
    }
  }

  _save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file); // 先写临时文件再改名，避免写到一半断电把记录弄坏
  }

  // 把操作排进队列，一次只执行一个。
  _locked(fn) {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  // 尝试占用一个地址。返回 { ok: true } 或 { ok: false, reason }。
  reserve(address, maxPerDay, now = Date.now()) {
    return this._locked(() => {
      if (this.data.claims[address]) return { ok: false, reason: 'already_claimed' };
      const dayStart = now - 24 * 60 * 60 * 1000;
      const recent = Object.values(this.data.claims).filter((c) => c.at >= dayStart).length;
      if (maxPerDay > 0 && recent >= maxPerDay) return { ok: false, reason: 'daily_limit' };
      this.data.claims[address] = { status: 'pending', at: now };
      this._save();
      return { ok: true };
    });
  }

  // 转账成功后记下交易哈希。
  complete(address, txHash) {
    return this._locked(() => {
      this.data.claims[address] = { ...this.data.claims[address], status: 'done', txHash };
      this._save();
    });
  }

  // 确定没发出任何交易时（比如对方没有代币账户），释放这个地址，让他以后还能领。
  release(address) {
    return this._locked(() => {
      delete this.data.claims[address];
      this._save();
    });
  }

  // 交易可能已经发出去但结果不确定时，保留记录并标记，需要人工去链上核对，避免重复发币。
  markUnknown(address, error) {
    return this._locked(() => {
      this.data.claims[address] = { ...this.data.claims[address], status: 'needs_review', error: String(error).slice(0, 200) };
      this._save();
    });
  }
}

// 简单的按 IP 限流：每个 IP 在 windowMs 内最多 max 次请求。
function createRateLimiter({ windowMs, max }) {
  const hits = new Map();
  return function rateLimit(req, res, next) {
    const now = Date.now();
    const key = req.ip || 'unknown';
    const entry = hits.get(key);
    if (!entry || now - entry.start > windowMs) {
      hits.set(key, { start: now, count: 1 });
    } else if (++entry.count > max) {
      return res.status(429).json({ success: false, message: '请求太频繁，请稍后再试' });
    }
    if (hits.size > 10000) {
      for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k);
    }
    next();
  };
}

module.exports = { toBaseUnits, looksLikeSolanaAddress, safeEqual, ClaimStore, createRateLimiter };
