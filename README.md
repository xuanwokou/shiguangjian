# 时光笺 · 日程备忘录

时光笺是一款中文单人日历，可按分钟安排日程，查看历史记录、中国大陆节假日和调休，并在日程开始前 24 小时发送邮件提醒。时间统一使用北京时间（UTC+8）。

![时光笺的青绿山水月历横幅](public/landscape.png)

## 快速开始

安装 Python 3.11 或更高版本，下载并解压源码，在项目目录运行以下命令。本机版只使用 Python 标准库。

```sh
python -X utf8 server.py --open
```

Windows 也可以双击 **启动备忘录.cmd**。打开[本机日历](http://127.0.0.1:8765/)即可创建日程。要在电脑关机时继续访问和收取提醒，请单独部署云端版。

## 云端日历

云端版用 Cloudflare Workers 提供网页和接口，D1 存储日程，[Durable Objects 闹钟](https://developers.cloudflare.com/durable-objects/api/alarms/)在后台约每分钟运行一次，电脑关机也能继续工作。打开「提醒设置」可检查上次自动运行时间，在公共设备使用后请在这里退出登录。日程时间和提醒均按北京时间。

### 部署到自己的 Cloudflare 账号

准备 Python 3.11+、Node.js 24 和 Cloudflare 账号。首次部署在项目根目录运行以下命令。已有配置时请跳过复制步骤。

```powershell
python -c "from pathlib import Path; Path('wrangler.jsonc').open('xb').write(Path('wrangler.example.jsonc').read_bytes())"
npm install --no-save --no-package-lock wrangler@4
npx wrangler login
npx wrangler whoami
```

核对登录账号。在 `wrangler.jsonc` 中为 Worker 的 `name` 和 D1 的 `database_name` 选择未使用的名称，保留 `DB`、`ASSETS` 和 `CLOCK` 绑定名。部署脚本会生成访问码和加密密钥，并通过 Wrangler 上传。部署后请打开输出的 Worker 网址，首次登录后检查「提醒设置」中的自动运行时间。

```powershell
python -X utf8 deploy_cloud.py --cli node_modules/wrangler/bin/wrangler.js
python -X utf8 deploy_cloud.py --show-code
```

Windows 也可以双击 **查看云端访问码.cmd**。请将访问码保存在密码管理器中。在云端日历的齿轮菜单填写收件邮箱、发件邮箱和 SMTP 授权码，选择 SSL 465 或 STARTTLS 587，点击「验证并保存」。服务器需接受 Cloudflare 发起的加密连接。验证成功只表示登录成功。首次使用建议建一条 10 分钟后开始的日程，将收件人设为自己，确认收到邮件。

云端与本机使用独立数据库。要在不同设备查看同一份日程，请始终使用同一个云端地址。发件配置使用 Worker 的密钥加密后写入 D1。日程、备注、收件地址不另行加密。请妥善保管 Cloudflare 账号、访问码和本机的 `data/cloud-access.dat` 密钥备份。不要公开 `data/`、`.wrangler/` 或实际的 `wrangler.jsonc`。

### 云端维护

更新时请使用原账号、原 `wrangler.jsonc` 和原 `data/cloud-access.dat` 重新运行部署命令。脚本将向 Worker 提供 ACCESS_CODE 和 APP_KEY 两项 Secret。更换 APP_KEY 会导致已有发件配置无法解密。

云端测试可执行 `node --test --test-isolation=none tests/*.test.mjs`。本地模拟器的端到端测试使用单独的测试库和假密钥，准备好配置文件和 Wrangler 后打开两个终端，分别运行下面两行。不要将测试用密钥部署到线上。

```powershell
npx wrangler dev --local --ip 127.0.0.1 --port 8796 --var ACCESS_CODE:local-testing-only --var APP_KEY:MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTI= --persist-to .wrangler/test-db
python -B -X utf8 tests/cloud-local.py
```

## 本机日历

在 Windows 上双击 **启动备忘录.cmd**，浏览器会打开[本机日历](http://127.0.0.1:8765/)。如果已经启动，直接访问这个地址即可。首次启动会自动创建数据文件。

- 点选日期后按「添加日程」，或用右上角「新建日程」。日期和时间统一采用北京时间（UTC+8），可选到分钟。
- 点日程行即可改时间、标题、备注和收件邮箱，也可以删除。确认删除后，同时取消尚未发送的提醒。
- 日历上的圆点表示这一天有日程。点击年月可快速跳转，选择日期后可用键盘方向键移到其他日期。
- 「近期日程」从近到远列出所有未来日程。「历史日程」按时间倒序保留过去的日程。按 `/` 可搜索标题、备注、邮箱或形如 `2026-12-22` 的日期。
- 「休」标记完整放假区间，「班」标记调休上班日。在「节假日安排」中点「查看全部」，可切换年份、核对调休日及打开原始通知。

## 本机版邮件提醒

1. 向邮箱服务商开通 SMTP 服务，取得授权码或应用专用密码，并查好服务器地址、端口和加密方式。发件账号需要支持 SMTP 用户名与密码认证。
2. 点击右上角齿轮，在「提醒设置」中填写发件邮箱、授权码、服务器、加密方式和端口，点击「验证并保存」。程序会登录一次验证配置，不会发送测试邮件。验证失败时保留旧配置。请直接在本机填写授权码。
3. 「默认收件邮箱」可留空。填好后，新日程默认开启提醒，已有日程保持原来的收件人。也可对单条日程打开「邮件提醒」，填写一个指定的收件邮箱。发件邮箱和收件邮箱可以相同。
4. 邮件包含标题、北京时间和备注。发送前请检查收件地址和备注内容。看到「待配置发件邮箱」时，日程已保存，仍需完成第 2 步才能发信。

**电脑需要开机、联网，并保持服务运行。** 关闭浏览器不影响提醒。关闭服务窗口、按 Ctrl+C、关机或休眠会中断提醒。重新开机后请再次双击启动文件。本程序不会自动设置开机启动。

服务在启动时、保存后及每隔约 20 秒检查到期提醒。开始前 24 小时发送一封。若创建时不足 24 小时，或上次关机错过提醒时间，服务会为还没开始的日程尽快发信。已开始的日程不再发送。发送失败会自动重试，间隔从 1 分钟增加至最多 1 小时，直至发送成功或到达开始时间。

「已发送提醒」表示发件服务器已接受邮件。修改日期、时间或收件地址会重新安排提醒，仅改标题和备注不会重复发送已成功发送的提醒。正在投递或已投递的邮件无法撤回。

## 数据与备份

本机服务只监听 `127.0.0.1`，供单人使用。本机端口没有登录页面，这台电脑上的其他程序和用户也可能访问它。不要将 8765 端口直接转发至公网。

- `data/calendar.sqlite3` 保存日程、收件地址、默认收件邮箱及提醒状态，内容未加密。备份前请先停止服务，再复制此文件。恢复时请先备份当前文件，停止服务后再替换。
- `data/smtp.dat` 保存通过网页设置的发件账号。Windows 上使用当前用户的 DPAPI 加密，换电脑或用户后请重新配置。非 Windows 系统使用仅文件所有者可读写的明文文件。
- 如果项目目录位于 OneDrive 等同步目录，数据文件可能被同步。请勿多台电脑同时编辑同一个数据库。若希望避免同步，请在首次使用前将项目放到非同步文件夹，或用下面的命令指定数据目录。分享项目时请排除 `data`。

## 临时远程访问

需要在其他设备上访问时，可用项目中的 `share.py` 单独启用带访问码的 [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)。若已安装 [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/)，可在备忘录已启动的情况下运行 `python -B -X utf8 share.py`。也可用 `--client` 指定客户端程序的完整路径。

临时网址和访问码每次重新生成。持有两者的人可通过 Cloudflare 查看和修改日程、历史记录、备注和收件地址。发件账号的配置只允许在本机更改。请仅向可信的人提供访问码。电脑休眠、关机、断网或隧道进程退出时，其他设备将无法访问。

双击 **关闭临时访问.cmd** 可关闭临时隧道。关闭不会删除日程，也不会停止本机提醒服务。若设备上已显示过日程，请同时关闭远程浏览器中的日历页面。

## 数据来源

已收录 2018 至 2027 年中国大陆的放假、调休及二十四节气。其他年份仍可查看和编辑日程，不推算未收录的调休安排。数据随网页保存在本机，不会自动更新。

- [节假日数据](public/holidays.json) 的每个年份附有国务院办公厅通知的来源链接，包括 [2026 年通知](https://www.gov.cn/gongbao/2025/issue_12406/material/gwygb202532.pdf#page=18) 和 [2027 年通知](https://chinajob.mohrss.gov.cn/h5/c/2026-11-09/635850.shtml)。另已纳入 [2019 年劳动节调整](https://app.www.gov.cn/govdata/gov/201903/22/436883/article.html) 和 [2020 年延长春节假期](https://app.www.gov.cn/govdata/gov/202001/27/453442/article.html)。
- [农历月首](public/lunar.json)和[节气](public/terms.json)据[香港天文台公历与农历对照表](https://www.hko.gov.hk/tc/gts/time/conversion.htm)整理。超出月首数据范围的农历由浏览器计算。新年度通知发布后，可按相同格式补充这些文件并刷新网页。
- [水彩插图及生成提示词](插图说明.md)。

## 命令行与测试

运行需要 Python 3.11 或更高版本，只使用标准库。以下命令在项目目录中运行。第二行展示自定义端口和独立数据目录的启动方法，两种启动方法选择其一即可。

```powershell
python -X utf8 server.py --open
python -X utf8 server.py --open --port 8877 --data-dir "$env:LOCALAPPDATA\ShiguangJian"
```

也可在启动服务前通过环境变量提供发件设置。有效的环境变量优先于本地配置，网页上不能更改这类设置。配置项为 `SMTP_HOST`、`SMTP_SECURITY`（`ssl` 或 `starttls`）、`SMTP_PORT`（分别默认 465 或 587）、`SMTP_USER`、`SMTP_PASSWORD` 及可选的 `SMTP_FROM`（默认等于发件账号）。不要将授权码写入源码或共享脚本。

后端测试使用临时数据库和模拟 SMTP，不发送真实邮件。日期测试另需 Node.js 24。

```powershell
python -B -m unittest discover -s tests -v
node --test tests/dates.test.mjs
```

## 许可证

项目源码使用 [MIT 许可证](LICENSE)。日历数据和插图的来源见上方「数据来源」。
