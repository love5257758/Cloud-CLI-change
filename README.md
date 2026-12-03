# CloudCLI Custom

这是基于 **CloudCLI 1.37.9** 的个人定制更新仓库。上游为 **CloudCLI UI (https://github.com/siteboon/claudecodeui)**，上游版本和许可见 [1.37.9 发布记录](https://github.com/siteboon/claudecodeui/releases/tag/v1.37.9)及 [LICENSE](LICENSE)。

仓库包含定制对话显示、关闭 CloudCLI 自动导入 Codex 账号和会话、鉴权修复、备份恢复插件与登录后加载修复、设备授权及简体中文。原来提供的对话界面定制以构建产物归档，设备授权、中文及插件提供可读的实现。账号、API 密钥、模型配置、对话历史和设备数据库由实际部署保管。

## 安装到另一台机器

适用于 Windows、macOS 或 Linux 上通过 npm 安装的 **CloudCLI 服务端**。各系统自行安装 Node.js 和本机的 CloudCLI 依赖。使用 Node.js 24，实际运行 CloudCLI 的用户执行更新。已运行的服务应先退出。

```sh
npm install -g @cloudcli-ai/cloudcli@1.37.9
npm root -g
```

克隆本仓库并进入目录。将下方 `<CloudCLI npm 包目录>` 换成上一步输出拼接 `/@cloudcli-ai/cloudcli` 后的绝对路径。路径有空格时保留引号。

```sh
node update.mjs --app "<CloudCLI npm 包目录>" --check
node update.mjs --app "<CloudCLI npm 包目录>"
```

预检会验证原版指纹。补丁程序会保存被替换的文件，并把备份插件装到当前账号的 `.claude-code-ui/plugins/cloudcli-backup`。按脚本打印的插件目录安装当前系统的插件依赖：

```sh
npm ci --prefix "<插件目录>"
```

补丁按原版 1.37.9 固定，版本或原始文件不匹配会停止。更新脚本针对原版 npm 安装，已定制的旧安装应使用独立的干净 npm 目录重建，或按升级专用包维护。桌面应用外壳可连接已经更新的服务端。

## 配置 HTTPS 和设备授权

使用现有反向代理为 CloudCLI 提供 HTTPS，并转发到回环端口 `8869`。在代理已配置的情况下，运行：

```sh
node start.mjs --app "<CloudCLI npm 包目录>" --origin https://cloudcli.example.com
```

在另一终端用同一个系统用户生成首枚设备码：

```sh
node start.mjs --app "<CloudCLI npm 包目录>" --origin https://cloudcli.example.com --issue-code
```

将域名换成浏览器实际访问的 HTTPS 地址，保持两个命令一致。首次配对后登录 CloudCLI，随后可通过「设置 → 设备」发码和停用设备。设备码有效期为 15 分钟，原有账号会话周期保持原先的 CloudCLI 设计。Oracle 的 systemd 环境可参照 [部署说明](deploy/oracle/README.md)。

## 配置备份恢复

在「备份恢复」页填入自己的备份服务地址、备份密钥和加密密码。已有归档需要原先的加密密码。跨系统恢复时以页面显示的项目路径映射为准。macOS/Linux 默认允许恢复到 `~/cloudcli-workspaces` 下，可在启动命令加 `--workspace "<允许的绝对目录>"`。Oracle 的旧工作区可明确设为 `/srv/cloudcli/workspaces`。建议先恢复一个小项目进行核对。

编译产物和插件更新适用于这次归档的版本。以后更换上游版本时，应重新适配并验证补丁。
