// 运行：node test.js   （不需要安装任何依赖，也不会连 Solana）
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { toBaseUnits, looksLikeSolanaAddress, safeEqual, ClaimStore, createRateLimiter } = require('./lib');

(async () => {
  // 数量换算：100 个 BABE
  assert.strictEqual(toBaseUnits('100', 6), 100000000n);
  assert.strictEqual(toBaseUnits('100', 9), 100000000000n);
  assert.strictEqual(toBaseUnits('0.5', 2), 50n);
  assert.strictEqual(toBaseUnits('100', 0), 100n);
  assert.throws(() => toBaseUnits('0.001', 2));
  assert.throws(() => toBaseUnits('-1', 6));
  assert.throws(() => toBaseUnits('0', 6));
  assert.throws(() => toBaseUnits('abc', 6));

  // 地址格式
  assert.ok(looksLikeSolanaAddress('CUpJnhJbfAUrfH5mgRTehC49x9TDz6wmvG3kHeQgXBup'));
  assert.ok(!looksLikeSolanaAddress('0x1234'));
  assert.ok(!looksLikeSolanaAddress({ a: 1 }));
  assert.ok(!looksLikeSolanaAddress('O0Il' + 'a'.repeat(30)));

  assert.ok(safeEqual('abc', 'abc'));
  assert.ok(!safeEqual('abc', 'abd'));
  assert.ok(!safeEqual('', 'abc'));

  // 领取记录：同一地址并发请求只成功一次，重启后仍然记得
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'babe-'));
  const file = path.join(dir, 'claims.json');
  let store = new ClaimStore(file);
  const results = await Promise.all(Array.from({ length: 20 }, () => store.reserve('addrA', 100)));
  assert.strictEqual(results.filter((r) => r.ok).length, 1);
  await store.complete('addrA', 'sig1');
  store = new ClaimStore(file);
  assert.deepStrictEqual(await store.reserve('addrA', 100), { ok: false, reason: 'already_claimed' });

  // 放开后可以重新领
  assert.ok((await store.reserve('addrB', 100)).ok);
  await store.release('addrB');
  assert.ok((await store.reserve('addrB', 100)).ok);

  // 结果不确定的保留，不能再领
  await store.markUnknown('addrB', 'timeout');
  assert.strictEqual((await store.reserve('addrB', 100)).reason, 'already_claimed');

  // 每日上限
  const store2 = new ClaimStore(path.join(dir, 'c2.json'));
  for (let i = 0; i < 3; i++) assert.ok((await store2.reserve('x' + i, 3)).ok);
  assert.strictEqual((await store2.reserve('x9', 3)).reason, 'daily_limit');

  // 限流
  const rl = createRateLimiter({ windowMs: 60000, max: 2 });
  let passed = 0, blocked = 0;
  const res = { status() { blocked++; return { json() {} }; } };
  for (let i = 0; i < 5; i++) rl({ ip: '1.2.3.4' }, res, () => passed++);
  assert.strictEqual(passed, 2);
  assert.strictEqual(blocked, 3);

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('全部测试通过');
})().catch((e) => { console.error(e); process.exit(1); });
