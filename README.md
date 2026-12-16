# 懂片帝 · TVBox / 影视仓 接口

把 `dongpian.ai`（懂片帝）的数据转成 TVBox / 影视仓能直接吃的**苹果CMS JSON 接口**。

原项目里的 `internal/plugin/builtin/dongpian/plugin.ts` 是给 MyDouyin 宿主跑的插件，接口带 HMAC-SHA256 签名头，浏览器和电视盒子都没法直接调用。这里用一个**中转服务**把签名、会话、线路解析全部包掉，对外只暴露标准 TVBox JSON 接口。

---

## 一、目录说明

| 文件 | 作用 |
| --- | --- |
| `worker.js` | 全部核心逻辑，标准 Web API 写法，Cloudflare Worker / Node 都能跑 |
| `server.mjs` | 本机运行入口，`node server.mjs` 起一个 HTTP 服务（默认 9978 端口） |
| `start.bat` | Windows 双击启动 + 自动打开自检页面 |
| `tvbox.json` | **配置地址用这个**：接口指向本机中转 `http://192.168.0.108:9978/tvbox/`，同一 Wi-Fi 下直接可用 |
| `tvbox-worker.json` | 接口指向公网 Worker，把 `YOUR-WORKER` 换成自己的域名后可用于外网 |
| `wrangler.toml` | Cloudflare Worker 部署配置 |
| `package.json` | npm 脚本（`npm start` / `npm run deploy`） |

---

## 二、方式一：本机运行（最快，5 分钟能用）

1. 装 Node.js 18 以上（本机已是 v22）。
2. 双击 `start.bat`，或在当前目录执行：
   ```
   node server.mjs
   ```
3. 窗口里会打印地址，例如：
   ```
   本机自测 : http://127.0.0.1:9978/tvbox/
   电视/盒子: http://192.168.0.108:9978/tvbox/
   ```
4. 影视仓 → 设置 → 配置地址，填上面「电视/盒子」那一行。
5. 电脑要一直开着、和电视在同一个 Wi-Fi 下。

> 想换端口：`set PORT=8080 && node server.mjs`

---

## 三、方式二：Cloudflare Worker（推荐，电视不依赖电脑）

1. 安装并登录 wrangler：
   ```
   npm i -g wrangler
   wrangler login
   ```
2. 在本目录执行：
   ```
   wrangler deploy
   ```
   成功后得到 `https://dongpian-tvbox.你的账号.workers.dev`。
3. 打开 `tvbox.json`，把 `https://YOUR-WORKER.workers.dev` 换成上一步的域名。
4. 影视仓配置地址填：
   - 直接填接口：`https://dongpian-tvbox.你的账号.workers.dev/tvbox/`
   - 或把 `tvbox.json` 传到 GitHub，用 `https://raw.githubusercontent.com/用户名/仓库/main/tvbox.json` 当配置地址（可随时改文件更新，电视只要刷新配置）

> 不想用命令行：Cloudflare 控制台 → Workers & Pages → 新建 Worker → 把 `worker.js` 整个内容粘进去 → 保存部署，效果一样。

---

## 四、接口长什么样

服务把请求按苹果CMS（MacCMS）规范解析，兼容 `ac=list / ac=detail / ac=videolist` 和 `wd / t / pg / ids / f` 参数：

| 请求 | 说明 |
| --- | --- |
| `/tvbox/?ac=list` | 分类 + 筛选条件（地区 / 年份 / 排序） |
| `/tvbox/?ac=detail&t=2&pg=1` | 分类列表（1 电影、2 剧集、3 动漫、4 综艺、5 短剧） |
| `/tvbox/?ac=detail&t=1&pg=1&f={"area":"美国"}` | 带筛选的列表 |
| `/tvbox/?ac=detail&wd=甄嬛传` | 搜索 |
| `/tvbox/?ac=detail&ids=<vod_id>` | 详情 + 线路 + 播放地址 |
| `/play?t=<集token>&p=<线路>` | 解析真实直链后 302 跳转（播放器自动跟随） |

实现要点：

- **签名**：`HMAC-SHA256(method\n path+query\n 时间戳\n nonce)`，密钥写在代码里，站点轮换密钥时自动从运行时 JS bundle 重新提取。
- **会话**：自动申请匿名 `ai_movie_session`，部分线路必须有会话才给直链。
- **线路**：详情页会用第一集探测可用线路（默认取权重最高的 3 条），每条线路单独成一组 `vod_play_from`。
- **播放**：点播时才真正解析 `resolve://` 票据，返回 302；解析到图片/广告占位会自动跳过换下一条。
- **限流**：出站请求串行 + 250ms 间隔 + 429 退避重试，结果带 5~10 分钟缓存，避免电视反复刷新被封。

---

## 五、常见问题

**播放黑屏 / 转圈**
换一条线路（影视仓详情页右下角可切线路）。官方线路偶尔会抽风，代码已经会自动跳过图片类占位链接。

**提示 429 / 请求过于频繁**
站点对单 IP 有频率限制。等 1~2 分钟，或把服务部署到 Cloudflare Worker（出口 IP 不固定，体感更好）。

**详情页加载慢**
首次打开要拉剧集列表 + 探测线路，一部 80 集的短剧大约 4~5 秒，之后有缓存会秒开。

**改了代码怎么生效**
本机运行的重启 `node server.mjs`；Worker 版重新 `wrangler deploy`。

**能不能只靠 Gitee / GitHub，不部署 Worker**
不行。数据源要求签名头，静态 JSON 无法伪造；Gitee / GitHub 只能托管**配置 JSON**，真正的接口必须有一个能跑代码的地方（Cloudflare Worker / 自己的服务器 / 本机）。
所以仓库里这份 `tvbox.json` 只是「配置地址」，里面的 `api` 必须指向一个活的中转服务。

---

## 六、免责声明

仅供个人学习与技术研究，用于了解 TVBox 接口协议和签名请求的转发方式。
所有影视内容、封面、播放地址均来自 `dongpian.ai` 原站，本项目不存储、不分发任何内容，也不绕过任何付费/登录机制。
请勿用于商业用途，如原站要求下架请停止使用。
