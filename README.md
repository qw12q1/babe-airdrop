# BABE 空投后端

给推广者发放 BABE 代币奖励的小服务。

## 这次改了什么

- **防止钱包被领空**：调用接口必须带密码（`CLAIM_API_KEY`）；每个地址只能领一次，记录保存在文件里，重启也不会丢；每个 IP 有请求次数限制；24 小时内有总发放上限。
- **数量正确**：每次发多少由 `AIRDROP_AMOUNT` 决定，默认 100 个，程序会读取代币的小数位自动换算，不会再发成 0.01 个或 10 个。
- **地址检查**：不是合法 Solana 钱包地址的请求会被直接拒绝。
- **不泄露内部错误**：出错时只给用户简单提示，详细原因只写在服务器日志里。
- **私钥只放环境变量**：代码里没有任何私钥，`.env` 已加入 `.gitignore`，不会被上传。

## 怎么配置

1. 安装 Node.js 18 或更新版本。
2. 在这个文件夹里运行 `npm install`。
3. 复制 `.env.example` 为 `.env`，按里面的说明填写：
   - `SOLANA_RPC_URL`：默认是 devnet 测试网。现在发的是测试币；要换主网请先确认好再改。
   - `TOKEN_ADDRESS`：BABE 代币的合约（mint）地址。
   - `SENDER_PRIVATE_KEY`：发币钱包的私钥数组。**只放在 `.env` 里，绝不要提交到 GitHub，也不要发给任何人。** 建议用一个只放少量 BABE 的专用钱包。
   - `AIRDROP_AMOUNT`：每个地址发多少个 BABE，默认 100。
   - `CLAIM_API_KEY`：一串很长的随机字符，调用接口时放在请求头 `x-api-key` 里。没有设置时服务不会启动。
   - `MAX_CLAIMS_PER_DAY`：24 小时最多发几次，默认 100。
   - `ALLOWED_ORIGINS`：允许哪些网站调用接口，多个用英文逗号隔开。
4. 运行 `npm start` 启动，`npm test` 跑检查（检查不需要连网）。

## 怎么发奖励

网站上写的是“发帖后领 100 BABE”，发帖这件事程序没法自动核实，所以推荐由你核对过帖子后再调用接口发放：

```
curl -X POST http://你的服务器:3000/api/babe-solana-airdrop \
  -H "Content-Type: application/json" \
  -H "x-api-key: 你的CLAIM_API_KEY" \
  -d '{"address":"对方的钱包地址"}'
```

对方钱包需要先添加 BABE 代币账户，否则会提示先添加。

## 领取记录

保存在 `data/claims.json`。状态说明：

- `done`：已发放，带交易哈希。
- `needs_review`：交易可能发出去了但没收到确认，请到区块浏览器核对，确认没发出再手动删除这一条，否则这个地址不能再领。
