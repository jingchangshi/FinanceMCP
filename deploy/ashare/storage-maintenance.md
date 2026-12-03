# FinanceMCP 定期存储维护

现有用户级 `finance-ashare-backup.timer` 每周触发 `backup-rotation.sh`。服务使用仓库中的脚本；周备份成功后调用 `cleanup-storage.py`，无需另建定时器。手工使用 `--backup-only` 时不清理。备份、部署及备份清理使用同一个运维锁；锁忙时不并发执行。无需重启容器。

## 预览与执行

```sh
python3 deploy/ashare/cleanup-storage.py
python3 deploy/ashare/cleanup-storage.py --apply
```

`--scope fixtures|backups` 可分开运行，`--list-fixtures` 逐目录打印预览。默认只读；`--apply` 才允许删除。用账户所有者的普通用户运行，不使用 `sudo`。

- **测试临时文件**：在 `/tmp` 下，仅匹配当前测试源码明确注册的 `mkdtempSync(join(tmpdir(), …))` 前缀及随机尾缀。只处理当前用户拥有的目录，以及整棵树至少 **24 小时**未修改的项；跳过可见的进程目录及打开文件、挂载点、目录符号链接。任意命名的手工审计目录、开发工作树和其他项目目录不纳入清理。正在跑未关闭文件句柄的长任务时也不要手动清理。
- **发布备份**：按文件名 UTC 时间戳成组保留最近 **3 套**完整回滚包（5 个 SQLite 副本、配置归档和回滚收据）。周备份另留最近 **2 套**已验证的完整周备份；当前只有一套时全部保留。按份而非按数据库标题轮换，避免把数据库从其回滚包中移除。SQLite 旁路写文件、符号链接指向、单独检查点、无法归类或不完整的批次不动。`--keep-releases`、`--keep-weekly` 可增减保留数；周保留数默认兼容 `ASHARE_BACKUP_KEEP`。
- **删除前核验**：保留批次逐库只读 `quick_check`；发布包另核对收据中的市场库 SHA-256 和回滚镜像 ID。保留包验证失败、候选被打开、所列文件更改时拒绝删除备份。已执行的临时目录清理不回滚。该脚本不删除 Docker 镜像、卷、生产数据库、报告缓存、研究导出或其他项目数据。

回滚配置可能含敏感信息。不要把它们移到公开共享区域或放进仓库。若需要跨磁盘恢复能力，应另外把完整备份复制到适当的加密介质；本机轮换不会防止整盘故障。

验证：`node --test test/ashare-backup-rotation.test.mjs`，使用独立临时数据库，不访问生产库。
