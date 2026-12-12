# Swarm 中文快速入门

RC4 开发分支支持按 CPU 和 WebGPU 独立估算速度。在本地打包并安装开发版后，调用 `cluster.start(kind, params, { mode: 'elastic', executorAware: true })`。同一设备只登记一次，两类执行器共用带宽估计。完成后查看 `cluster.report().devices` 中的 `executors`。通过 `workerAssets` 注册共享文件，使用 `workerAssetPath(bytes)` 获取按内容计算的访问路径。

Swarm 把同一局域网上的设备组成一个临时计算集群。主机运行 Node.js 协调器，参与设备通过浏览器加入，Web Worker 执行你提供的计算模块。

## 1. 安装 SDK

主机需要 Node.js 22.18 或以上版本。创建一个普通 npm 项目，从 GitHub Release 安装 SDK 文件。

```sh
mkdir swarm-sum
cd swarm-sum
npm init -y
npm install https://github.com/SilvanXiang/Swarm/releases/download/v0.2.0-rc3/computerization-swarm-0.2.0-rc3.tgz
```

本分支对应 RC3 预发行版。下载后也可以用 `npm install /path/to/computerization-swarm-0.2.0-rc3.tgz` 安装。访客通过 WebGPU 参与计算时，需使用设备信任的 HTTPS 地址。

## 2. 运行第一个任务

按[自定义任务教程](workload.md)创建 `cluster.mjs` 和 `sum-worker.mjs`，然后运行：

```sh
node cluster.mjs
```

主机打开终端输出的控制台地址。让第二台设备连到同一个 Wi-Fi，用相机扫描 **Join the cluster** 的二维码，或者打开二维码所对应的邀请链接。两台设备就绪后，在主机控制台选择任务并点击 **Start workload**。页面会显示接受的工作量和归约结果。

参与设备在页面点击 **Leave swarm** 可主动退出。已接受的结果会保留，未完成的租约会分配给仍在线的兼容设备。主机可停止当前运行并立即开始另一个任务。

## 3. 定义自己的任务

1. 把计算拆成独立、有编号、可重复执行的工作单元。
2. 在浏览器模块中接收参数和单元编号，返回二进制结果。
3. 在主机写一个工厂，为每次运行创建归约器。验证收到的字节，再合并结果。
4. 通过 `createCluster()` 注册任务。Swarm 会负责邀请、分派、监测和重试。

如果设备连不上，先确认它们能访问同一子网，检查主机防火墙是否允许监听端口，并确认 Wi-Fi 没有隔离客户端。断线时页面标注上一次收到的进度。保持原标签页打开即可自动重连。协调器正常关闭时，页面保留最后收到的结果。RC3 面向相互信任的局域网设备，主机进程结束后运行的内存状态会丢失。

[英文 README](../README.md) · [API Reference](api.md) · [架构](runtime.md)
