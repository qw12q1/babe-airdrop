const express = require('express');
const cors = require('cors');
const { Connection, PublicKey, Keypair, Transaction, sendAndConfirmTransaction } = require('@solana/web3.js');
const {
  createTransferCheckedInstruction,
  getAssociatedTokenAddress,
  getAccount,
  getMint,
} = require('@solana/spl-token');
require('dotenv').config();

const { toBaseUnits, looksLikeSolanaAddress, safeEqual, ClaimStore, createRateLimiter } = require('./lib');

// ---------- 读取配置（全部来自环境变量 / .env 文件，代码里不放任何密钥） ----------
function required(name) {
  const v = process.env[name];
  if (!v || v.includes('替换为')) {
    console.error(`缺少配置 ${name}，请在 .env 里填写（参考 .env.example 和 README）`);
    process.exit(1);
  }
  return v;
}

const RPC_URL = required('SOLANA_RPC_URL'); // 默认示例是 devnet 测试网，不会自动切到主网
const TOKEN_ADDRESS = new PublicKey(required('TOKEN_ADDRESS'));
const AIRDROP_AMOUNT = process.env.AIRDROP_AMOUNT || '100'; // 每个地址发多少个 BABE（按“个”填写，不是最小单位）
const CLAIM_API_KEY = process.env.CLAIM_API_KEY || '';
const ALLOW_PUBLIC_CLAIMS = process.env.ALLOW_PUBLIC_CLAIMS === 'true';
const MAX_CLAIMS_PER_DAY = parseInt(process.env.MAX_CLAIMS_PER_DAY || '100', 10);
const CLAIMS_FILE = process.env.CLAIMS_FILE || './data/claims.json';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);

if (!CLAIM_API_KEY && !ALLOW_PUBLIC_CLAIMS) {
  console.error('没有设置 CLAIM_API_KEY。为了防止任何人都能调用接口把钱包领空，服务不会启动。');
  console.error('请在 .env 里设置 CLAIM_API_KEY；确实要开放给公众领取时，才设置 ALLOW_PUBLIC_CLAIMS=true。');
  process.exit(1);
}

let sender;
try {
  sender = Keypair.fromSecretKey(new Uint8Array(JSON.parse(required('SENDER_PRIVATE_KEY'))));
} catch (e) {
  console.error('SENDER_PRIVATE_KEY 格式不对，应该是一串数字组成的数组，例如 [12,34,...]');
  process.exit(1);
}

const connection = new Connection(RPC_URL, 'confirmed');
const store = new ClaimStore(CLAIMS_FILE);

// ---------- 服务 ----------
const app = express();
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY); // 部署在反向代理后面时才需要
app.use(cors({ origin: ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS : false })); // 只允许 .env 里列出的网站调用
app.use(express.json({ limit: '2kb' }));

const rateLimit = createRateLimiter({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10),
  max: parseInt(process.env.RATE_LIMIT_MAX || '5', 10),
});

function checkAuth(req, res, next) {
  if (!CLAIM_API_KEY) return next(); // 只有明确设置 ALLOW_PUBLIC_CLAIMS=true 才会走到这里
  const key = req.get('x-api-key') || '';
  if (!safeEqual(key, CLAIM_API_KEY)) {
    return res.status(401).json({ success: false, message: '没有权限' });
  }
  next();
}

let mintInfoPromise;
function getMintInfo() {
  if (!mintInfoPromise) mintInfoPromise = getMint(connection, TOKEN_ADDRESS).catch((e) => { mintInfoPromise = null; throw e; });
  return mintInfoPromise;
}

app.post('/api/babe-solana-airdrop', rateLimit, checkAuth, async (req, res) => {
  const address = req.body && req.body.address;

  // 1. 检查地址格式
  let recipient;
  try {
    if (!looksLikeSolanaAddress(address)) throw new Error('bad');
    recipient = new PublicKey(address);
    if (!PublicKey.isOnCurve(recipient.toBytes())) throw new Error('bad');
  } catch (e) {
    return res.status(400).json({ success: false, message: '钱包地址不正确' });
  }
  if (recipient.equals(sender.publicKey)) {
    return res.status(400).json({ success: false, message: '钱包地址不正确' });
  }

  // 2. 每个地址只能领一次，每天有总数上限
  const reserved = await store.reserve(recipient.toBase58(), MAX_CLAIMS_PER_DAY);
  if (!reserved.ok) {
    if (reserved.reason === 'already_claimed') {
      return res.status(409).json({ success: false, message: '这个地址已经领过了' });
    }
    return res.status(429).json({ success: false, message: '今天的空投名额已发完，请明天再来' });
  }

  // 3. 准备转账。这一步出错时还没有发出交易，可以放开这个地址
  let tx;
  try {
    const mint = await getMintInfo();
    const amount = toBaseUnits(AIRDROP_AMOUNT, mint.decimals);
    const fromTokenAccount = await getAssociatedTokenAddress(TOKEN_ADDRESS, sender.publicKey);
    const toTokenAccount = await getAssociatedTokenAddress(TOKEN_ADDRESS, recipient);
    try {
      await getAccount(connection, toTokenAccount);
    } catch (e) {
      await store.release(recipient.toBase58());
      return res.status(400).json({ success: false, message: '这个钱包还没有 BABE 代币账户，请先在钱包里添加 BABE 再来领取' });
    }
    tx = new Transaction().add(
      createTransferCheckedInstruction(fromTokenAccount, TOKEN_ADDRESS, toTokenAccount, sender.publicKey, amount, mint.decimals)
    );
  } catch (e) {
    console.error('空投准备失败：', e.message);
    await store.release(recipient.toBase58());
    return res.status(500).json({ success: false, message: '空投暂时失败，请稍后再试' });
  }

  // 4. 发送交易。这里出错时交易可能已经上链，保留记录等人工核对，避免重复发币
  try {
    const signature = await sendAndConfirmTransaction(connection, tx, [sender]);
    await store.complete(recipient.toBase58(), signature);
    res.json({ success: true, txHash: signature });
  } catch (e) {
    console.error('空投发送结果不确定，需要人工核对：', recipient.toBase58(), e.message);
    await store.markUnknown(recipient.toBase58(), e.message);
    res.status(500).json({ success: false, message: '空投结果待确认，请稍后查看钱包，不要重复提交' });
  }
});

app.get('/', (req, res) => {
  res.send('BABE Airdrop Backend Running.');
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`BABE Airdrop API running on port ${port}`));
