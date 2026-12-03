# Oracle 部署说明

现有 CloudCLI Oracle 部署继续按原服务账号、工作目录和回环端口运行。新建服务时，复制 [PrivateTmp 配置](private-tmp.conf)到实际服务的 drop-in 目录，让 Claude Code 在严格 systemd 隔离下仍能创建自己的 `/tmp` 文件。

若沿用原 `cloudcli` 环境，给 systemd 服务设置实际 HTTPS 地址、已有设备库路径和备份恢复范围：

```ini
[Service]
Environment=HOST=127.0.0.1
Environment=SERVER_PORT=8869
Environment=CLOUDCLI_DEVICE_ORIGIN=https://cloudcli.example.com
Environment=CLOUDCLI_DEVICE_DB=/var/lib/cloudcli/.cloudcli-device/devices.sqlite
Environment=CLOUDCLI_BACKUP_WORKSPACE_ROOT=/srv/cloudcli/workspaces
```

Caddy 将该 HTTPS 站点转发到 `127.0.0.1:8869`。由服务运行用户创建设备数据库目录并完成初次授权。
